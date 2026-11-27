'use strict';

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');

const METADATA_PATH = process.env.B1_METADATA_PATH || path.join(__dirname, 'metadata.json');
const RESULT_DIR = process.env.B1_RESULT_DIR || path.join(__dirname, 'result');
const RESULT_FILE = path.join(RESULT_DIR, 'machine2_results.txt');
const CERT_DIR = process.env.B1_TLS_DIR || path.join(__dirname, 'certs');
const TLS_CA_PATH = process.env.B1_TLS_CA_PATH || path.join(CERT_DIR, 'machine1-cert.pem');
const EXCHANGE_INTERVAL_MS = Number(process.env.B1_EXCHANGE_INTERVAL_MS) || 20;
const EXCHANGE_INTERVAL_NS = BigInt(Math.round(EXCHANGE_INTERVAL_MS * 1000000));
const REQUEST_TIMEOUT_MS = Number(process.env.B1_REQUEST_TIMEOUT_MS) || 10000;
const HTTPS_MAX_SOCKETS = Number(process.env.B1_HTTPS_MAX_SOCKETS) || 32;
const EXPECTED_PAYLOAD_BYTES = 128;
const SYNC_WORD = 0xaa01;
const ID_CODE = Number(process.env.C37118_ID_CODE) || 1;
const BIND_CLIENT_IP = String(process.env.B1_BIND_CLIENT_IP || 'true').toLowerCase() !== 'false';

let sequence = 0;
let stopped = false;
let sendTimer;
let nextSendAtNs;
let lastErrorLogMs = 0;

function readMetadata() {
    return JSON.parse(fs.readFileSync(METADATA_PATH, 'utf8'));
}

function crc16CcittFalse(buffer) {
    let crc = 0xffff;
    for (let i = 0; i < buffer.length; i += 1) {
        crc ^= buffer[i] << 8;
        for (let bit = 0; bit < 8; bit += 1) {
            crc = (crc & 0x8000) !== 0
                ? ((crc << 1) ^ 0x1021) & 0xffff
                : (crc << 1) & 0xffff;
        }
    }
    return crc;
}

function scaledInt32(value, scale) {
    return Math.round(value * scale);
}

function writeMeasurementPayload(frame, frameSequence) {
    const elapsedSeconds = frameSequence * (EXCHANGE_INTERVAL_MS / 1000);
    const voltagePu = 1.01 + 0.015 * Math.sin(elapsedSeconds / 8);
    const angleDeg = -3.4 + 1.5 * Math.sin(elapsedSeconds / 11);
    const frequencyHz = 50 + 0.03 * Math.sin(elapsedSeconds / 6);
    const rocofHzPerSecond = 0.005 * Math.cos(elapsedSeconds / 6);

    frame.writeUInt8(1, 14);
    frame.writeUInt8(1, 15);
    frame.writeUInt32BE(frameSequence % 0x100000000, 16);
    frame.writeInt32BE(scaledInt32(voltagePu, 1000), 20);
    frame.writeInt32BE(scaledInt32(angleDeg, 1000), 24);
    frame.writeInt32BE(scaledInt32(frequencyHz, 1000), 28);
    frame.writeInt32BE(scaledInt32(rocofHzPerSecond, 1000), 32);
    frame.writeUInt16BE(0, 36);
}

function buildC37118Payload(frameSequence) {
    const frame = crypto.randomBytes(EXPECTED_PAYLOAD_BYTES);
    const nowMs = Date.now();
    const soc = Math.floor(nowMs / 1000) >>> 0;
    const millis = nowMs % 1000;
    const fracsec = Math.floor((millis * 0x00ffffff) / 1000) >>> 0;

    frame.writeUInt16BE(SYNC_WORD, 0);
    frame.writeUInt16BE(EXPECTED_PAYLOAD_BYTES, 2);
    frame.writeUInt16BE(ID_CODE, 4);
    frame.writeUInt32BE(soc, 6);
    frame.writeUInt32BE(fracsec, 10);
    writeMeasurementPayload(frame, frameSequence);

    const checksum = crc16CcittFalse(frame.subarray(0, frame.length - 2));
    frame.writeUInt16BE(checksum, frame.length - 2);

    return frame;
}

function elapsedMs(startNs, endNs) {
    return Number(endNs - startNs) / 1e6;
}

function roundMs(value) {
    return Math.round(value * 1000000) / 1000000;
}

function appendMetric(filePath, metric, value) {
    if (Number.isFinite(value) === false) {
        return;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${metric} ${value}\n`);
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
    sendOnePayload();
    nextSendAtNs += EXCHANGE_INTERVAL_NS;
    scheduleNextSend();
}

const metadata = readMetadata();
const machine1 = metadata.DataActor1;
const machine2 = metadata.DataActor2;

if (fs.existsSync(TLS_CA_PATH) === false) {
    throw new Error(`Missing TLS CA certificate: ${TLS_CA_PATH}. Start baseline/B1/main1.js once first, or copy machine1-cert.pem to this path.`);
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

function sendOnePayload() {
    if (stopped === true) {
        return;
    }

    const currentSequence = sequence;
    sequence += 1;

    const payload = buildC37118Payload(currentSequence);
    const transactionStartNs = process.hrtime.bigint();
    const requestBody = JSON.stringify({
        type: 'C37.118_PAYLOAD',
        sequence: currentSequence,
        payloadBytes: payload.length,
        payloadBase64: payload.toString('base64'),
        sentAt: new Date().toISOString()
    });

    const request = https.request({
        hostname: machine1.IP,
        port: machine1.Port,
        method: 'POST',
        path: '/payload',
        agent,
        ca: caCertificate,
        rejectUnauthorized: true,
        localAddress: BIND_CLIENT_IP === true ? machine2.IP : undefined,
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-length': Buffer.byteLength(requestBody)
        }
    }, (response) => {
        response.resume();
    });

    request.on('finish', () => {
        const transactionEndNs = process.hrtime.bigint();
        appendMetric(
            RESULT_FILE,
            'machine2_transaction_create_and_send_ms',
            roundMs(elapsedMs(transactionStartNs, transactionEndNs))
        );
    });

    request.on('timeout', () => {
        request.destroy(new Error(`request timed out after ${REQUEST_TIMEOUT_MS} ms`));
    });

    request.on('error', (error) => {
        logErrorOncePerSecond(`[machine2] request failed: ${error.message}`);
    });

    request.end(requestBody);
}

console.log(`[machine2] sending 128-byte C37.118 payloads to https://${machine1.IP}:${machine1.Port}/payload`);
console.log(`[machine2] writing results to ${RESULT_FILE}`);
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
