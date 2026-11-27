'use strict';

const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const WorkerTaskPool = require('./worker_task_pool');
const ProcessTaskPool = require('./process_task_pool');
const {
    applyAcceptedUpdate,
    createInitialState,
    loadZkContext
} = require('./state_channel');

const METADATA_PATH = process.env.B4_METADATA_PATH || path.join(__dirname, 'metadata.json');
const RESULT_DIR = process.env.B4_RESULT_DIR || path.join(__dirname, 'result');
const RESULT_FILE = path.join(RESULT_DIR, 'machine1_results.txt');
const CERT_DIR = process.env.B4_TLS_DIR || path.join(__dirname, 'certs');
const TLS_KEY_PATH = process.env.B4_TLS_KEY_PATH || path.join(CERT_DIR, 'machine1-key.pem');
const TLS_CERT_PATH = process.env.B4_TLS_CERT_PATH || path.join(CERT_DIR, 'machine1-cert.pem');
const KEYS_DIR = process.env.B4_KEYS_DIR || path.join(__dirname, 'keys');
const MAX_BODY_BYTES = Number(process.env.B4_MAX_BODY_BYTES) || 1024 * 1024;
const INCOMING_TX_WORKERS = Number(process.env.B4_INCOMING_TX_WORKERS || process.env.INCOMING_TX_WORKERS) || 2;
const ACK_WORKERS = Number(process.env.B4_ACK_WORKERS || process.env.ACK_WORKERS) || 2;
const LOG_PROGRESS = String(process.env.B4_LOG_PROGRESS || 'false').toLowerCase() === 'true';

let throughputTimer;
let verifiedTransactionsThisSecond = 0;
let nextSequenceToProcess = 0;
let processingQueue = false;
const pendingUpdates = new Map();

function readMetadata() {
    return JSON.parse(fs.readFileSync(METADATA_PATH, 'utf8'));
}

function appendMetric(filePath, metric, value) {
    if (Number.isFinite(value) === false) {
        return;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${metric} ${value}\n`);
}

function recordThroughput() {
    appendMetric(RESULT_FILE, 'machine1_validated_and_verified_transactions_per_second', verifiedTransactionsThisSecond);
    verifiedTransactionsThisSecond = 0;
}

function countVerifiedTransaction() {
    verifiedTransactionsThisSecond += 1;
    if (throughputTimer == undefined) {
        throughputTimer = setInterval(recordThroughput, 1000);
    }
}

function logProgress(message) {
    if (LOG_PROGRESS === true) {
        console.log(message);
    }
}

function unique(values) {
    return [...new Set(values.filter((value) => value != undefined && String(value).trim() !== ''))];
}

function ensureServerCertificate(machine1) {
    if (fs.existsSync(TLS_KEY_PATH) === true && fs.existsSync(TLS_CERT_PATH) === true) {
        return;
    }
    fs.mkdirSync(CERT_DIR, { recursive: true });
    const ipNames = unique([machine1.IP, '127.0.0.1', '::1']).filter((value) => net.isIP(value) !== 0);
    const dnsNames = unique([
        net.isIP(machine1.IP) === 0 ? machine1.IP : undefined,
        machine1.ID,
        'localhost'
    ]);
    const altNameLines = [];
    ipNames.forEach((ip, index) => altNameLines.push(`IP.${index + 1} = ${ip}`));
    dnsNames.forEach((dns, index) => altNameLines.push(`DNS.${index + 1} = ${dns}`));
    const opensslConfigPath = path.join(CERT_DIR, 'machine1-openssl.cnf');
    fs.writeFileSync(opensslConfigPath, [
        '[req]',
        'prompt = no',
        'distinguished_name = req_distinguished_name',
        'x509_extensions = v3_req',
        '',
        '[req_distinguished_name]',
        `CN = ${machine1.ID || 'machine1'}`,
        '',
        '[v3_req]',
        'keyUsage = critical, digitalSignature, keyEncipherment',
        'extendedKeyUsage = serverAuth',
        'subjectAltName = @alt_names',
        '',
        '[alt_names]',
        ...altNameLines,
        ''
    ].join('\n'));
    execFileSync('openssl', [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-sha256',
        '-days',
        '3650',
        '-keyout',
        TLS_KEY_PATH,
        '-out',
        TLS_CERT_PATH,
        '-config',
        opensslConfigPath,
        '-extensions',
        'v3_req'
    ], { stdio: 'ignore' });
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'connection': 'keep-alive'
    });
    res.end(body);
}

function readRequestBody(req, onDone) {
    const chunks = [];
    let bodyBytes = 0;
    req.on('data', (chunk) => {
        bodyBytes += chunk.length;
        if (bodyBytes > MAX_BODY_BYTES) {
            req.destroy(new Error(`request body is larger than ${MAX_BODY_BYTES} bytes`));
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', () => onDone(Buffer.concat(chunks)));
}

const metadata = readMetadata();
const machine1 = metadata.DataActor1;
const zkContext = loadZkContext({ role: 'verifier' });
const state = createInitialState();
const workerData = {
    metadata,
    keysDir: KEYS_DIR
};
const validationPool = new ProcessTaskPool(
    path.join(__dirname, 'proof_validation_worker.js'),
    workerData,
    INCOMING_TX_WORKERS
);
const ackPool = new WorkerTaskPool(
    path.join(__dirname, 'ack_worker.js'),
    workerData,
    ACK_WORKERS
);

ensureServerCertificate(machine1);
fs.mkdirSync(RESULT_DIR, { recursive: true });

function stateSnapshot() {
    return {
        latestStateHash: state.latestStateHash,
        lastSequence: state.lastSequence,
        previousPhysicalFrame: state.previousPhysicalFrame
    };
}

function sendAckResponse(item, accepted, reason, validation) {
    ackPool.run({
        update: item.update,
        accepted,
        reason
    }).then((ackResult) => {
        const machine1Timings = {
            digitalValidationDurationMs: validation.digitalDurationMs,
            proofVerificationDurationMs: validation.proofVerificationDurationMs,
            ackCreationDurationMs: ackResult.durationMs
        };

        item.res.on('finish', () => {
            if (accepted === true) {
                appendMetric(RESULT_FILE, 'machine1_digital_validation_ms', machine1Timings.digitalValidationDurationMs);
                appendMetric(RESULT_FILE, 'machine1_proof_verification_ms', machine1Timings.proofVerificationDurationMs);
                appendMetric(RESULT_FILE, 'machine1_ack_creation_ms', machine1Timings.ackCreationDurationMs);
            }
        });

        sendJson(item.res, accepted ? 200 : 409, {
            type: 'B4_PROOF_ACK',
            ack: ackResult.ack,
            reason,
            machine1Timings
        });
    }).catch((error) => {
        console.error(`[machine1] ACK worker failed: ${error.message}`);
        sendJson(item.res, 500, { type: 'ERROR', error: error.message });
    });
}

function processOrderedQueue() {
    if (processingQueue === true) {
        return;
    }

    const item = pendingUpdates.get(nextSequenceToProcess);
    if (item == undefined) {
        return;
    }

    processingQueue = true;
    validationPool.run({
        update: item.update,
        state: stateSnapshot()
    }).then((validation) => {
        const accepted = validation.valid === true;
        const reason = accepted === true ? '' : validation.reason;

        if (accepted === true) {
            applyAcceptedUpdate(state, item.update, validation.parsed);
            countVerifiedTransaction();
            logProgress(`[machine1] sequence ${nextSequenceToProcess}: accepted`);
        } else {
            console.error(`[machine1] sequence ${nextSequenceToProcess}: rejected: ${reason}`);
        }

        pendingUpdates.delete(nextSequenceToProcess);
        nextSequenceToProcess += 1;
        processingQueue = false;
        sendAckResponse(item, accepted, reason, validation);
        processOrderedQueue();
    }).catch((error) => {
        console.error(`[machine1] proof validation worker failed: ${error.message}`);
        pendingUpdates.delete(nextSequenceToProcess);
        nextSequenceToProcess += 1;
        processingQueue = false;
        sendJson(item.res, 500, { type: 'ERROR', error: error.message });
        processOrderedQueue();
    });
}

function enqueueProofUpdate(update, res) {
    const sequence = Number(update.sequence_number);
    if (Number.isInteger(sequence) === false || sequence < 0) {
        sendJson(res, 400, { type: 'ERROR', error: 'invalid sequence_number' });
        return;
    }
    if (sequence < nextSequenceToProcess || pendingUpdates.has(sequence) === true) {
        sendJson(res, 409, { type: 'ERROR', error: 'duplicate or already processed sequence_number' });
        return;
    }

    pendingUpdates.set(sequence, { update, res });
    processOrderedQueue();
}

function handleProofUpdateRequest(req, res) {
    readRequestBody(req, (bodyBuffer) => {
        let envelope;
        let update;
        try {
            envelope = JSON.parse(bodyBuffer.toString('utf8'));
            update = envelope.update;
            if (envelope.type !== 'B4_PROOF_UPDATE' || update == undefined) {
                throw new Error('missing B4_PROOF_UPDATE envelope');
            }
        } catch (error) {
            console.error(`[machine1] parse failed: ${error.message}`);
            sendJson(res, 400, { type: 'ERROR', error: error.message });
            return;
        }

        enqueueProofUpdate(update, res);
    });

    req.on('error', (error) => {
        console.error(`[machine1] request failed: ${error.message}`);
    });
}

const server = https.createServer({
    key: fs.readFileSync(TLS_KEY_PATH),
    cert: fs.readFileSync(TLS_CERT_PATH)
}, (req, res) => {
    const requestUrl = new URL(req.url, 'https://localhost');
    if (req.method !== 'POST' || requestUrl.pathname !== '/proof-update') {
        sendJson(res, 404, { type: 'ERROR', error: 'not found' });
        return;
    }
    handleProofUpdateRequest(req, res);
});

server.keepAliveTimeout = Number(process.env.B4_KEEP_ALIVE_TIMEOUT_MS) || 60000;
server.headersTimeout = Number(process.env.B4_HEADERS_TIMEOUT_MS) || 65000;

server.listen(machine1.Port, machine1.IP, () => {
    console.log(`[machine1] B4 proof HTTPS server listening on https://${machine1.IP}:${machine1.Port}`);
    console.log(`[machine1] writing timing results to ${RESULT_FILE}`);
    console.log(`[machine1] verifying proofs with ${zkContext.verificationKeyPath}`);
    console.log(`[machine1] incoming proof-validation workers: ${INCOMING_TX_WORKERS}`);
    console.log(`[machine1] ACK workers: ${ACK_WORKERS}`);
});

server.on('error', (error) => {
    console.error(`[machine1] server failed on ${machine1.IP}:${machine1.Port}: ${error.message}`);
    process.exit(1);
});

function shutdown(signal) {
    console.log(`[machine1] received ${signal}, stopping`);
    clearInterval(throughputTimer);
    validationPool.close();
    ackPool.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
