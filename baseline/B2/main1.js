'use strict';

const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const WorkerTaskPool = require('./worker_task_pool');
const {
    applyAcceptedUpdate,
    configFromMetadata,
    createInitialState,
} = require('./state_channel');

const METADATA_PATH = process.env.B2_METADATA_PATH || path.join(__dirname, 'metadata.json');
const RESULT_DIR = process.env.B2_RESULT_DIR || path.join(__dirname, 'result');
const RESULT_FILE = path.join(RESULT_DIR, 'machine1_results.txt');
const CERT_DIR = process.env.B2_TLS_DIR || path.join(__dirname, 'certs');
const TLS_KEY_PATH = process.env.B2_TLS_KEY_PATH || path.join(CERT_DIR, 'machine1-key.pem');
const TLS_CERT_PATH = process.env.B2_TLS_CERT_PATH || path.join(CERT_DIR, 'machine1-cert.pem');
const KEYS_DIR = process.env.B2_KEYS_DIR || path.join(__dirname, 'keys');
const MAX_BODY_BYTES = Number(process.env.B2_MAX_BODY_BYTES) || 1024 * 1024;
const INCOMING_TX_WORKERS = Number(process.env.B2_INCOMING_TX_WORKERS || process.env.INCOMING_TX_WORKERS) || 2;
const ACK_WORKERS = Number(process.env.B2_ACK_WORKERS || process.env.ACK_WORKERS) || 2;

let throughputTimer;
let validatedTransactionsThisSecond = 0;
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
    appendMetric(RESULT_FILE, 'machine1_validated_transactions_per_second', validatedTransactionsThisSecond);
    validatedTransactionsThisSecond = 0;
}

function countValidatedTransaction() {
    validatedTransactionsThisSecond += 1;
    if (throughputTimer == undefined) {
        throughputTimer = setInterval(recordThroughput, 1000);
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
const config = configFromMetadata(metadata);
const state = createInitialState();
const workerData = {
    metadata,
    keysDir: KEYS_DIR
};
const validationPool = new WorkerTaskPool(
    path.join(__dirname, 'incoming_tx_worker.js'),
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

function stateReasons(update) {
    const reasons = [];
    if (Number(update.sequence_number) <= state.lastSequence) {
        reasons.push('sequence number is not higher');
    }
    if (update.previous_state_hash !== state.latestStateHash) {
        reasons.push('previous_state_hash mismatch');
    }
    return reasons;
}

function reasonList(validation, update) {
    const reasons = validation.reason === '' ? [] : String(validation.reason).split('; ');
    reasons.push(...stateReasons(update));
    return reasons;
}

function sendAckResponse(item, accepted, reason, validationDurationMs) {
    ackPool.run({
        update: item.update,
        accepted,
        reason
    }).then((ackResult) => {
        const machine1Timings = {
            transactionValidationDurationMs: validationDurationMs,
            ackCreationDurationMs: ackResult.durationMs
        };
        item.res.on('finish', () => {
            if (accepted === true) {
                appendMetric(RESULT_FILE, 'machine1_state_validation_ms', machine1Timings.transactionValidationDurationMs);
                appendMetric(RESULT_FILE, 'machine1_state_ack_creation_ms', machine1Timings.ackCreationDurationMs);
            }
        });
        sendJson(item.res, accepted ? 200 : 409, {
            type: 'B2_STATE_CHANNEL_ACK',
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
    processingQueue = true;

    while (pendingUpdates.has(nextSequenceToProcess) === true) {
        const item = pendingUpdates.get(nextSequenceToProcess);
        if (item.validation == undefined) {
            break;
        }

        pendingUpdates.delete(nextSequenceToProcess);
        nextSequenceToProcess += 1;

        const reasons = reasonList(item.validation, item.update);
        const accepted = item.validation.valid === true && reasons.length === 0;
        const reason = accepted === true ? '' : reasons.join('; ');

        if (accepted === true) {
            applyAcceptedUpdate(state, item.update);
            countValidatedTransaction();
        }

        sendAckResponse(item, accepted, reason, item.validation.durationMs);
    }

    processingQueue = false;
}

function enqueueStateUpdate(update, res) {
    const sequence = Number(update.sequence_number);
    if (Number.isInteger(sequence) === false || sequence < 0) {
        sendJson(res, 400, { type: 'ERROR', error: 'invalid sequence_number' });
        return;
    }
    if (sequence < nextSequenceToProcess || pendingUpdates.has(sequence) === true) {
        sendJson(res, 409, { type: 'ERROR', error: 'duplicate or already processed sequence_number' });
        return;
    }

    const item = {
        update,
        res,
        validation: undefined
    };
    pendingUpdates.set(sequence, item);

    validationPool.run({ update }).then((validation) => {
        item.validation = validation;
        processOrderedQueue();
    }).catch((error) => {
        item.validation = {
            valid: false,
            reason: error.message,
            durationMs: null
        };
        processOrderedQueue();
    });

    processOrderedQueue();
}

function handleStateUpdateRequest(req, res) {
    readRequestBody(req, (bodyBuffer) => {
        let envelope;
        let update;

        try {
            envelope = JSON.parse(bodyBuffer.toString('utf8'));
            update = envelope.update;
            if (envelope.type !== 'B2_STATE_CHANNEL_UPDATE' || update == undefined) {
                throw new Error('missing B2_STATE_CHANNEL_UPDATE envelope');
            }
        } catch (error) {
            console.error(`[machine1] parse failed: ${error.message}`);
            sendJson(res, 400, { type: 'ERROR', error: error.message });
            return;
        }

        enqueueStateUpdate(update, res);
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
    if (req.method !== 'POST' || requestUrl.pathname !== '/state-update') {
        sendJson(res, 404, { type: 'ERROR', error: 'not found' });
        return;
    }
    handleStateUpdateRequest(req, res);
});

server.keepAliveTimeout = Number(process.env.B2_KEEP_ALIVE_TIMEOUT_MS) || 60000;
server.headersTimeout = Number(process.env.B2_HEADERS_TIMEOUT_MS) || 65000;

server.listen(machine1.Port, machine1.IP, () => {
    console.log(`[machine1] B2 state-channel HTTPS server listening on https://${machine1.IP}:${machine1.Port}`);
    console.log(`[machine1] writing timing results to ${RESULT_FILE}`);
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
