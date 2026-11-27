'use strict';

const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const WorkerTaskPool = require('./worker_task_pool');

const METADATA_PATH = process.env.B1_METADATA_PATH || path.join(__dirname, 'metadata.json');
const RESULT_DIR = process.env.B1_RESULT_DIR || path.join(__dirname, 'result');
const RESULT_FILE = path.join(RESULT_DIR, 'machine1_results.txt');
const CERT_DIR = process.env.B1_TLS_DIR || path.join(__dirname, 'certs');
const TLS_KEY_PATH = process.env.B1_TLS_KEY_PATH || path.join(CERT_DIR, 'machine1-key.pem');
const TLS_CERT_PATH = process.env.B1_TLS_CERT_PATH || path.join(CERT_DIR, 'machine1-cert.pem');
const MAX_BODY_BYTES = Number(process.env.B1_MAX_BODY_BYTES) || 1024 * 1024;
const EXPECTED_PAYLOAD_BYTES = 128;
const INCOMING_TX_WORKERS = Number(process.env.B1_INCOMING_TX_WORKERS || process.env.INCOMING_TX_WORKERS) || 2;

let throughputTimer;
let receivedTransactionsThisSecond = 0;

function readMetadata() {
    return JSON.parse(fs.readFileSync(METADATA_PATH, 'utf8'));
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
    ipNames.forEach((ip, index) => {
        altNameLines.push(`IP.${index + 1} = ${ip}`);
    });
    dnsNames.forEach((dns, index) => {
        altNameLines.push(`DNS.${index + 1} = ${dns}`);
    });

    const opensslConfigPath = path.join(CERT_DIR, 'machine1-openssl.cnf');
    const opensslConfig = [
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
    ].join('\n');

    fs.writeFileSync(opensslConfigPath, opensslConfig);

    try {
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
    } catch (error) {
        throw new Error(`Could not create TLS certificate with openssl: ${error.message}`);
    }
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

function validateC37118Payload(payload) {
    if (Buffer.isBuffer(payload) === false || payload.length !== EXPECTED_PAYLOAD_BYTES) {
        return false;
    }
    const expectedSize = payload.readUInt16BE(2);
    if (expectedSize !== EXPECTED_PAYLOAD_BYTES) {
        return false;
    }
    const expectedChecksum = payload.readUInt16BE(payload.length - 2);
    const actualChecksum = crc16CcittFalse(payload.subarray(0, payload.length - 2));
    return expectedChecksum === actualChecksum;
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

function recordThroughput() {
    appendMetric(RESULT_FILE, 'machine1_transactions_per_second', receivedTransactionsThisSecond);
    receivedTransactionsThisSecond = 0;
}

function countReceivedTransaction() {
    receivedTransactionsThisSecond += 1;
    if (throughputTimer == undefined) {
        throughputTimer = setInterval(recordThroughput, 1000);
    }
}

function sendJsonBody(res, statusCode, body) {
    res.writeHead(statusCode, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'connection': 'keep-alive'
    });
    res.end(body);
}

function sendJson(res, statusCode, payload) {
    sendJsonBody(res, statusCode, JSON.stringify(payload));
}

function handlePayloadRequest(req, res) {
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

    req.on('end', () => {
        countReceivedTransaction();
        const ackCreateStartNs = process.hrtime.bigint();
        payloadPool.run({
            body: Buffer.concat(chunks).toString('utf8')
        }).then((workerResult) => {
            const ackCreateFromReceiveDurationMs = roundMs(elapsedMs(ackCreateStartNs, process.hrtime.bigint()));
            res.on('finish', () => {
                if (workerResult.statusCode === 200) {
                    appendMetric(RESULT_FILE, 'machine1_ack_create_from_receive_ms', ackCreateFromReceiveDurationMs);
                }
            });
            sendJsonBody(res, workerResult.statusCode, workerResult.body);
        }).catch((error) => {
            console.error(`[machine1] payload worker failed: ${error.message}`);
            sendJson(res, 500, { type: 'ERROR', error: error.message });
        });
    });

    req.on('error', (error) => {
        console.error(`[machine1] request failed: ${error.message}`);
    });
}

const metadata = readMetadata();
const machine1 = metadata.DataActor1;
const payloadPool = new WorkerTaskPool(path.join(__dirname, 'payload_worker.js'), {}, INCOMING_TX_WORKERS);
ensureServerCertificate(machine1);
fs.mkdirSync(RESULT_DIR, { recursive: true });

const server = https.createServer({
    key: fs.readFileSync(TLS_KEY_PATH),
    cert: fs.readFileSync(TLS_CERT_PATH)
}, (req, res) => {
    const requestUrl = new URL(req.url, 'https://localhost');
    if (req.method !== 'POST' || requestUrl.pathname !== '/payload') {
        sendJson(res, 404, { type: 'ERROR', error: 'not found' });
        return;
    }
    handlePayloadRequest(req, res);
});

server.keepAliveTimeout = Number(process.env.B1_KEEP_ALIVE_TIMEOUT_MS) || 60000;
server.headersTimeout = Number(process.env.B1_HEADERS_TIMEOUT_MS) || 65000;

server.listen(machine1.Port, machine1.IP, () => {
    console.log(`[machine1] HTTPS ACK server listening on https://${machine1.IP}:${machine1.Port}`);
    console.log(`[machine1] writing results to ${RESULT_FILE}`);
    console.log(`[machine1] incoming transaction workers: ${INCOMING_TX_WORKERS}`);
});

server.on('error', (error) => {
    console.error(`[machine1] server failed on ${machine1.IP}:${machine1.Port}: ${error.message}`);
    process.exit(1);
});

function shutdown(signal) {
    console.log(`[machine1] received ${signal}, stopping`);
    clearInterval(throughputTimer);
    payloadPool.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
