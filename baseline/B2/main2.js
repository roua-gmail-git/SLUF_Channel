'use strict';

const fs = require('fs');
const https = require('https');
const path = require('path');
const {
    applyAcceptedUpdate,
    buildC37118Payload,
    configFromMetadata,
    createInitialState,
    createStateUpdate,
    elapsedMs,
    loadKeys,
    roundMs,
    verifyAck
} = require('./state_channel');

const METADATA_PATH = process.env.B2_METADATA_PATH || path.join(__dirname, 'metadata.json');
const RESULT_DIR = process.env.B2_RESULT_DIR || path.join(__dirname, 'result');
const RESULT_FILE = path.join(RESULT_DIR, 'machine2_results.txt');
const CERT_DIR = process.env.B2_TLS_DIR || path.join(__dirname, 'certs');
const TLS_CA_PATH = process.env.B2_TLS_CA_PATH || path.join(CERT_DIR, 'machine1-cert.pem');
const KEYS_DIR = process.env.B2_KEYS_DIR || path.join(__dirname, 'keys');
const EXCHANGE_INTERVAL_MS = Number(process.env.B2_EXCHANGE_INTERVAL_MS) || 20;
const EXCHANGE_INTERVAL_NS = BigInt(Math.round(EXCHANGE_INTERVAL_MS * 1000000));
const REQUEST_TIMEOUT_MS = Number(process.env.B2_REQUEST_TIMEOUT_MS) || 10000;
const HTTPS_MAX_SOCKETS = Number(process.env.B2_HTTPS_MAX_SOCKETS) || 32;
const BIND_CLIENT_IP = String(process.env.B2_BIND_CLIENT_IP || 'true').toLowerCase() !== 'false';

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
    sendOneStateUpdate();
    nextSendAtNs += EXCHANGE_INTERVAL_NS;
    scheduleNextSend();
}

const metadata = readMetadata();
const machine1 = metadata.DataActor1;
const machine2 = metadata.DataActor2;
const config = configFromMetadata(metadata);
const keys = loadKeys(KEYS_DIR);
const state = createInitialState();

if (fs.existsSync(TLS_CA_PATH) === false) {
    throw new Error(`Missing TLS CA certificate: ${TLS_CA_PATH}. Start baseline/B2/main1.js once first, or copy machine1-cert.pem to this path.`);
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

function sendOneStateUpdate() {
    if (stopped === true) {
        return;
    }

    const currentSequence = sequence;
    sequence += 1;
    const payload = buildC37118Payload(currentSequence, { intervalMs: EXCHANGE_INTERVAL_MS });

    const transactionReadyStartNs = process.hrtime.bigint();
    const previousStateHash = state.latestStateHash;
    const update = createStateUpdate(config, keys, currentSequence, payload, previousStateHash);
    applyAcceptedUpdate(state, update);
    const requestBody = JSON.stringify({
        type: 'B2_STATE_CHANNEL_UPDATE',
        update
    });
    const transactionBytes = Buffer.byteLength(requestBody);
    const transactionReadyEndNs = process.hrtime.bigint();
    appendMetric(RESULT_FILE, 'transaction_sent_bytes', transactionBytes);

    const request = https.request({
        hostname: machine1.IP,
        port: machine1.Port,
        method: 'POST',
        path: '/state-update',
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
                appendMetric(RESULT_FILE, 'ack_validation_ms', ackValidationDurationMs);
                appendMetric(
                    RESULT_FILE,
                    'machine2_transaction_ready_ms',
                    roundMs(elapsedMs(transactionReadyStartNs, transactionReadyEndNs))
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

console.log(`[machine2] sending B2 signed state-channel updates to https://${machine1.IP}:${machine1.Port}/state-update`);
console.log(`[machine2] payload source: generated 128-byte C37.118-style frame per exchange`);
console.log(`[machine2] writing timing results to ${RESULT_FILE}`);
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
