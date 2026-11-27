'use strict';

const fs = require('fs');
const https = require('https');
const path = require('path');
const {
    applyAcceptedUpdate,
    buildC37118ProofPayload,
    configFromMetadata,
    createInitialState,
    createStateUpdate,
    elapsedMs,
    loadKeys,
    loadZkContext,
    parseC37118ProofPayload,
    proofInputForParsedFrame,
    roundMs,
    sha256Hex,
    stableStringify,
    verifyAck
} = require('./state_channel');

const { performance } = require('perf_hooks');

const METADATA_PATH = process.env.B4_METADATA_PATH || path.join(__dirname, 'metadata.json');
const RESULT_DIR = process.env.B4_RESULT_DIR || path.join(__dirname, 'result');
const RESULT_FILE = path.join(RESULT_DIR, 'machine2_results.txt');
const CERT_DIR = process.env.B4_TLS_DIR || path.join(__dirname, 'certs');
const TLS_CA_PATH = process.env.B4_TLS_CA_PATH || path.join(CERT_DIR, 'machine1-cert.pem');
const KEYS_DIR = process.env.B4_KEYS_DIR || path.join(__dirname, 'keys');
const EXCHANGE_INTERVAL_MS = Number(process.env.B4_EXCHANGE_INTERVAL_MS) || 20;
const EXCHANGE_INTERVAL_NS = BigInt(Math.round(EXCHANGE_INTERVAL_MS * 1000000));
const REQUEST_TIMEOUT_MS = Number(process.env.B4_REQUEST_TIMEOUT_MS) || 60000;
const HTTPS_MAX_SOCKETS = Number(process.env.B4_HTTPS_MAX_SOCKETS) || 32;
const WASM_MEMORY_SIZE_PAGES = Number(process.env.B4_WASM_MEMORY_SIZE_PAGES) || 4096;
const BIND_CLIENT_IP = String(process.env.B4_BIND_CLIENT_IP || 'true').toLowerCase() !== 'false';
const LOG_PROGRESS = String(process.env.B4_LOG_PROGRESS || 'false').toLowerCase() === 'true';

let sequence = 0;
let stopped = false;
let sendTimer;
let nextSendAtNs;
let lastErrorLogMs = 0;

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

function safeParseJson(value) {
    try {
        return JSON.parse(value);
    } catch (_error) {
        return undefined;
    }
}

function logErrorOncePerSecond(message) {
    const nowMs = Date.now();
    if (nowMs - lastErrorLogMs >= 1000) {
        console.error(message);
        lastErrorLogMs = nowMs;
    }
}

function logProgress(message) {
    if (LOG_PROGRESS === true) {
        console.log(message);
    }
}

function scheduleNextSend() {
    if (stopped === true) {
        return;
    }
    const delayNs = nextSendAtNs - process.hrtime.bigint();
    const delayMs = delayNs > 0n ? Number(delayNs) / 1e6 : 0;
    sendTimer = setTimeout(runSendLoop, delayMs);
}

function runSendLoop() {
    if (stopped === true) {
        return;
    }
    Promise.resolve(sendOneProofUpdate())
        .catch((error) => {
            logErrorOncePerSecond(`[machine2] proof send loop failed: ${error.message}`);
        })
        .finally(() => {
            nextSendAtNs += EXCHANGE_INTERVAL_NS;
            scheduleNextSend();
        });
}

const metadata = readMetadata();
const machine1 = metadata.DataActor1;
const machine2 = metadata.DataActor2;
const config = configFromMetadata(metadata);
const keys = loadKeys(KEYS_DIR);
const state = createInitialState();
const zkContext = loadZkContext({ role: 'prover' });

if (fs.existsSync(TLS_CA_PATH) === false) {
    throw new Error(`Missing TLS CA certificate: ${TLS_CA_PATH}. Start baseline/B4/main1.js once first, or copy machine1-cert.pem to this path.`);
}

fs.mkdirSync(RESULT_DIR, { recursive: true });

const caCertificate = fs.readFileSync(TLS_CA_PATH);
const agent = new https.Agent({
    keepAlive: true,
    maxSockets: HTTPS_MAX_SOCKETS,
    maxFreeSockets: HTTPS_MAX_SOCKETS,
    ca: caCertificate,
    rejectUnauthorized: true
});

async function sendOneProofUpdate() {
    if (stopped === true) {
        return;
    }

    const currentSequence = sequence;
    sequence += 1;

    // --- PROVER: generate zk proof first (timed separately) ---
    const proofGenStartPerf = performance.now();
    logProgress(`[machine2] sequence ${currentSequence}: proof generation started`);
    const payload = buildC37118ProofPayload(currentSequence, { intervalMs: EXCHANGE_INTERVAL_MS });
    const payloadSha256 = sha256Hex(payload);
    const parsed = parseC37118ProofPayload(payload);
    const input = proofInputForParsedFrame(parsed, state, config);
    let proof;
    let publicSignals;
    try {
        const generated = await zkContext.snarkjs.groth16.fullProve(
            input,
            zkContext.wasmPath,
            zkContext.zkeyPath,
            undefined,
            { memorySize: WASM_MEMORY_SIZE_PAGES }
        );
        proof = generated.proof;
        publicSignals = generated.publicSignals;
    } catch (error) {
        logErrorOncePerSecond(`[machine2] proof generation failed: ${error.message}`);
        return;
    }
    const proofGenerationMs = roundMs(performance.now() - proofGenStartPerf);
    logProgress(`[machine2] sequence ${currentSequence}: proof generation finished in ${proofGenerationMs} ms`);
    // -----------------------------------------------------------

    const transactionReadyStartNs = process.hrtime.bigint();
    const update = createStateUpdate(config, keys, currentSequence, payload, state.latestStateHash, {
        proof,
        publicSignals
    });
    const requestBody = JSON.stringify({
        type: 'B4_PROOF_UPDATE',
        update
    });
    applyAcceptedUpdate(state, update, parsed);
    const transactionBytes = Buffer.byteLength(requestBody);
    const transactionReadyEndNs = process.hrtime.bigint();
    appendMetric(RESULT_FILE, 'transaction_sent_bytes', transactionBytes);

    const request = https.request({
        hostname: machine1.IP,
        port: machine1.Port,
        method: 'POST',
        path: '/proof-update',
        agent,
        ca: caCertificate,
        rejectUnauthorized: true,
        localAddress: BIND_CLIENT_IP === true ? machine2.IP : undefined,
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-length': transactionBytes
        }
    }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
            const responseBody = Buffer.concat(chunks).toString('utf8');
            const envelope = safeParseJson(responseBody);
            const ack = envelope?.ack;
            const ackReason = envelope?.reason || '';

            const ackValidationStartNs = process.hrtime.bigint();
            const ackVerification = ack == undefined
                ? { valid: false, reason: 'missing ACK envelope' }
                : verifyAck(config, keys, update, ack, ackReason);
            const ackValidationDurationMs = roundMs(elapsedMs(ackValidationStartNs, process.hrtime.bigint()));

            const accepted = ack?.accepted === true && ackVerification.valid === true && response.statusCode === 200;

            if (accepted === true) {
                logProgress(`[machine2] sequence ${currentSequence}: accepted`);
                appendMetric(RESULT_FILE, 'ack_validation_ms', ackValidationDurationMs);
                appendMetric(
                    RESULT_FILE,
                    'machine2_transaction_ready_ms',
                    roundMs(elapsedMs(transactionReadyStartNs, transactionReadyEndNs))
                );
                appendMetric(
                    RESULT_FILE,
                    'machine2_proof_generation_ms',
                    proofGenerationMs
                );
            } else {
                console.error(
                    `[machine2] sequence ${currentSequence}: rejected/status=${response.statusCode}; ` +
                    `reason=${ackReason || envelope?.error || 'none'}; ackCheck=${ackVerification.reason || 'ok'}`
                );
            }
        });
    });

    request.on('timeout', () => {
        request.destroy(new Error(`request timed out after ${REQUEST_TIMEOUT_MS} ms`));
    });

    request.on('error', (error) => {
        logErrorOncePerSecond(`[machine2] request failed: ${error.message}`);
    });

    request.end(requestBody);
}

console.log(`[machine2] sending B4 proof-based updates to https://${machine1.IP}:${machine1.Port}/proof-update`);
console.log(`[machine2] payload source: generated 128-byte C37.118-style PMU frame per exchange`);
console.log(`[machine2] writing timing results to ${RESULT_FILE}`);
console.log(`[machine2] generating proofs with ${zkContext.wasmPath}`);
nextSendAtNs = process.hrtime.bigint();
runSendLoop();

function shutdown(signal) {
    stopped = true;
    clearTimeout(sendTimer);
    agent.destroy();
    console.log(`[machine2] received ${signal}, stopping`);
    process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
