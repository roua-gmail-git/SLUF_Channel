'use strict';

const fs = require('fs');
const https = require('https');
const path = require('path');
const {
    BATCH_STATES,
    applyAcceptedUpdate,
    batchRecordHash,
    buildC37118Payload,
    configFromMetadata,
    createAcknowledgmentBatchRecord,
    createInitialState,
    createLedgerRecord,
    createStateUpdate,
    createTransactionBatchRecord,
    elapsedMs,
    ledgerRecordHash,
    loadKeys,
    merkleRoot,
    roundMs,
    sha256Hex,
    updateLedgerHash,
    verifyAck
} = require('./state_channel');

const METADATA_PATH = process.env.B3_METADATA_PATH || path.join(__dirname, 'metadata.json');
const RESULT_DIR = process.env.B3_RESULT_DIR || path.join(__dirname, 'result');
const RESULT_FILE = path.join(RESULT_DIR, 'machine2_results.txt');
const LEDGER_FILE = path.join(RESULT_DIR, 'machine2_ledger.txt');
const CERT_DIR = process.env.B3_TLS_DIR || path.join(__dirname, 'certs');
const TLS_CA_PATH = process.env.B3_TLS_CA_PATH || path.join(CERT_DIR, 'machine1-cert.pem');
const KEYS_DIR = process.env.B3_KEYS_DIR || path.join(__dirname, 'keys');
const BIND_CLIENT_IP = String(process.env.B3_BIND_CLIENT_IP || 'true').toLowerCase() !== 'false';

function numberEnv(name, fallback) {
    if (process.env[name] == undefined) {
        return fallback;
    }
    const value = Number(process.env[name]);
    return Number.isFinite(value) ? value : fallback;
}

const EXCHANGE_INTERVAL_MS = numberEnv('B3_EXCHANGE_INTERVAL_MS', 20);
const REQUEST_TIMEOUT_MS = numberEnv('B3_REQUEST_TIMEOUT_MS', 10000);
const BATCH_INTERVAL_MS = numberEnv('BATCH_INTERVAL_MS', 60000);
const FAULTS_ENABLED = String(process.env.FAULTS_ENABLED || 'true').toLowerCase() !== 'false';
const FAULTS_PER_BATCH = numberEnv('FAULTS_PER_BATCH', 4);
let faultRandomState = numberEnv('FAULT_RANDOM_SEED', 12345) >>> 0;
const EXCHANGE_INTERVAL_NS = BigInt(Math.round(EXCHANGE_INTERVAL_MS * 1000000));
const HTTPS_MAX_SOCKETS = numberEnv('B3_HTTPS_MAX_SOCKETS', 32);

let sequence = 0;
let stopped = false;
let sendTimer;
let batchTimer;
let nextSendAtNs;
let batchId = 0;
let openBatchFirstSequence = 0;
let previousFinalizedRoot = sha256Hex('');
let latestAcknowledgedSequence = -1;
let lastErrorLogMs = 0;

function readMetadata() {
    return JSON.parse(fs.readFileSync(METADATA_PATH, 'utf8'));
}

function appendTextLine(filePath, line) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${line}\n`);
}

function appendMetric(filePath, metric, value) {
    if (Number.isFinite(value) === false) {
        return;
    }
    appendTextLine(filePath, `${metric} ${value}`);
}

function deepClone(value) {
    return JSON.parse(JSON.stringify(value));
}

function nextFaultRandom() {
    faultRandomState = (Math.imul(1664525, faultRandomState) + 1013904223) >>> 0;
    return faultRandomState / 0x100000000;
}

function ledgerTextLine(record, ledgerHashValue) {
    return [
        record.sequence_number,
        ledgerRecordHash(record),
        ledgerHashValue
    ].join(' ');
}

function appendLedgerLine(filePath, record, ledgerHashValue) {
    appendTextLine(filePath, ledgerTextLine(record, ledgerHashValue));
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
const ledgerRecords = [];
const ledgerRecordHashes = [];
const ledgerPrefixHashes = [];
let currentLedgerHash = sha256Hex('');
const storedTransactions = new Map();
const storedAcknowledgments = new Map();

if (fs.existsSync(TLS_CA_PATH) === false) {
    throw new Error(`Missing TLS CA certificate: ${TLS_CA_PATH}. Start baseline/B3/main1.js once first, or copy machine1-cert.pem to this path.`);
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

function requestJson(options, body) {
    return new Promise((resolve, reject) => {
        const payload = body == undefined ? undefined : JSON.stringify(body);
        const request = https.request(Object.assign({
            hostname: machine1.IP,
            port: machine1.Port,
            agent,
            ca: caCertificate,
            rejectUnauthorized: true,
            localAddress: BIND_CLIENT_IP === true ? machine2.IP : undefined,
            timeout: REQUEST_TIMEOUT_MS,
            headers: payload == undefined ? undefined : {
                'content-type': 'application/json; charset=utf-8',
                'content-length': Buffer.byteLength(payload)
            }
        }, options), (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => {
                resolve({
                    statusCode: response.statusCode,
                    body: Buffer.concat(chunks).toString('utf8')
                });
            });
        });
        request.on('timeout', () => {
            request.destroy(new Error(`request timed out after ${REQUEST_TIMEOUT_MS} ms`));
        });
        request.on('error', reject);
        request.end(payload);
    });
}

function batchRecordsForRange(firstSequenceNumber, lastSequenceNumber) {
    const records = [];
    let transactionCount = 0;
    let acknowledgmentCount = 0;
    for (let currentSequence = firstSequenceNumber; currentSequence <= lastSequenceNumber; currentSequence += 1) {
        const transaction = storedTransactions.get(currentSequence);
        const acknowledgment = storedAcknowledgments.get(currentSequence);
        if (transaction != undefined) {
            records.push(createTransactionBatchRecord(deepClone(transaction)));
            transactionCount += 1;
        }
        if (acknowledgment != undefined) {
            records.push(createAcknowledgmentBatchRecord(
                transaction || { sequence_number: currentSequence },
                deepClone(acknowledgment)
            ));
            acknowledgmentCount += 1;
        }
    }
    return {
        records,
        transactionCount,
        acknowledgmentCount,
        totalRecordCount: records.length
    };
}

function batchRoot(records) {
    return merkleRoot(records.map((record) => batchRecordHash(record)));
}

function injectBatchFault(records) {
    if (FAULTS_ENABLED !== true || FAULTS_PER_BATCH <= 0) {
        return { faultType: 'none', faultCount: 0, faultRecordIndexes: [] };
    }

    const availableRecordIndexes = records
        .map((record, index) => record.recordType === 'TRANSACTION' ? index : -1)
        .filter((index) => index >= 0);
    if (availableRecordIndexes.length === 0) {
        return { faultType: 'none', faultCount: 0, faultRecordIndexes: [] };
    }

    const faultCount = Math.min(Math.trunc(FAULTS_PER_BATCH), availableRecordIndexes.length);
    const faultRecordIndexes = [];
    for (let count = 0; count < faultCount; count += 1) {
        const selectedOffset = Math.floor(nextFaultRandom() * availableRecordIndexes.length);
        const selectedRecordIndex = availableRecordIndexes.splice(selectedOffset, 1)[0];
        const originalRecord = records[selectedRecordIndex];
        const damagedTransaction = deepClone(originalRecord.transaction);
        damagedTransaction.timestamp = Number(damagedTransaction.timestamp) + count + 1;
        const damagedRecord = createTransactionBatchRecord(damagedTransaction);
        records[selectedRecordIndex] = damagedRecord;
        storedTransactions.set(Number(damagedTransaction.sequence_number), damagedTransaction);
        faultRecordIndexes.push(selectedRecordIndex);
    }

    return {
        faultType: 'timestamp',
        faultCount,
        faultRecordIndexes
    };
}

function replaceLocalBatchRecord(record) {
    if (record?.recordType === 'TRANSACTION') {
        storedTransactions.set(Number(record.sequenceNumber), record.transaction);
    }
    if (record?.recordType === 'ACKNOWLEDGMENT') {
        storedAcknowledgments.set(Number(record.sequenceNumber), record.acknowledgment);
    }
}

async function handleBatchChallenge(batchContext, challenge) {
    batchContext.state = BATCH_STATES.CHALLENGED;
    const detectedRecordIndexes = Array.isArray(challenge.detectedRecordIndexes)
        ? challenge.detectedRecordIndexes.map((value) => Number(value)).filter((value) => Number.isInteger(value))
        : [Number(challenge.detectedRecordIndex)].filter((value) => Number.isInteger(value));
    const records = detectedRecordIndexes
        .map((recordIndex) => ({
            recordIndex,
            record: batchContext.records[recordIndex]
        }))
        .filter((entry) => entry.record != undefined);
    if (records.length === 0) {
        return;
    }

    const copyResponse = await requestJson({
        method: 'POST',
        path: '/batch-record-copy'
    }, {
        type: 'B3_BATCH_RECORD_COPY',
        batchId: batchContext.batch.batchId,
        detectedRecordIndex: records[0].recordIndex,
        detectedRecordIndexes,
        record: records[0].record,
        records
    });
    const repair = safeParseJson(copyResponse.body);
    if (repair?.state !== BATCH_STATES.REPAIRING) {
        return;
    }

    batchContext.state = BATCH_STATES.REPAIRING;
    const repairs = Array.isArray(repair.repairs)
        ? repair.repairs
        : [{
            canonicalRecordIndex: repair.canonicalRecordIndex,
            canonicalRecord: repair.canonicalRecord
        }];
    repairs.forEach((repairRecord) => {
        const canonicalRecordIndex = Number(repairRecord.canonicalRecordIndex);
        if (Number.isInteger(canonicalRecordIndex) !== true || repairRecord.canonicalRecord == undefined) {
            return;
        }
        batchContext.records[canonicalRecordIndex] = repairRecord.canonicalRecord;
        replaceLocalBatchRecord(repairRecord.canonicalRecord);
    });
    const repairedRoot = batchRoot(batchContext.records);

    const finalResponse = await requestJson({
        method: 'POST',
        path: '/batch-finalization'
    }, {
        type: 'B3_BATCH_FINALIZATION',
        batchId: batchContext.batch.batchId,
        machine2RepairedRoot: repairedRoot,
        resolutionSuccessful: repairedRoot === repair.machine1CorrectRoot
    });
    const finalization = safeParseJson(finalResponse.body);
    if (finalization?.state === BATCH_STATES.FINALIZED) {
        batchContext.state = BATCH_STATES.FINALIZED;
        previousFinalizedRoot = repairedRoot;
    }
    void finalResponse;
}

async function closeCurrentBatch() {
    if (stopped === true || latestAcknowledgedSequence < openBatchFirstSequence) {
        return;
    }

    batchId += 1;
    const firstSequenceNumber = openBatchFirstSequence;
    const lastSequenceNumber = latestAcknowledgedSequence;
    openBatchFirstSequence = latestAcknowledgedSequence + 1;
    const batchData = batchRecordsForRange(firstSequenceNumber, lastSequenceNumber);
    if (batchData.totalRecordCount === 0) {
        return;
    }

    const fault = injectBatchFault(batchData.records);
    const claimedBatchRoot = batchRoot(batchData.records);
    const batch = {
        batchId,
        state: BATCH_STATES.PENDING,
        firstSequenceNumber,
        lastSequenceNumber,
        transactionCount: batchData.transactionCount,
        acknowledgmentCount: batchData.acknowledgmentCount,
        totalRecordCount: batchData.totalRecordCount,
        previousFinalizedRoot,
        claimedBatchRoot,
        batchCloseTimestamp: new Date().toISOString()
    };

    const proposalResponse = await requestJson({
        method: 'POST',
        path: '/batch-proposal'
    }, {
        type: 'B3_BATCH_PROPOSAL',
        batch,
        faultType: fault.faultType,
        faultCount: fault.faultCount,
        faultRecordIndexes: fault.faultRecordIndexes,
        recordHashes: batchData.records.map((record) => batchRecordHash(record))
    });
    const proposalResult = safeParseJson(proposalResponse.body);
    if (proposalResult?.state === BATCH_STATES.FINALIZED) {
        previousFinalizedRoot = proposalResult.machine1CorrectRoot || claimedBatchRoot;
        return;
    }
    if (proposalResult?.state === BATCH_STATES.CHALLENGED) {
        await handleBatchChallenge({
            batch,
            state: BATCH_STATES.CHALLENGED,
            records: batchData.records
        }, proposalResult);
    }
}

function sendOneStateUpdate() {
    if (stopped === true) {
        return;
    }

    const currentSequence = sequence;
    sequence += 1;
    const payload = buildC37118Payload(currentSequence, { intervalMs: EXCHANGE_INTERVAL_MS });
    const payloadSha256 = sha256Hex(payload);

    const transactionReadyStartNs = process.hrtime.bigint();
    const previousStateHash = state.latestStateHash;
    const update = createStateUpdate(config, keys, currentSequence, payload, previousStateHash);
    applyAcceptedUpdate(state, update);
    const requestBody = JSON.stringify({
        type: 'B3_OPTIMISTIC_UPDATE',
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
            let ledgerRecord;
            if (accepted === true) {
                storedTransactions.set(Number(update.sequence_number), update);
                storedAcknowledgments.set(Number(update.sequence_number), ack);
                latestAcknowledgedSequence = Math.max(latestAcknowledgedSequence, Number(update.sequence_number));
                ledgerRecord = createLedgerRecord(update, ack, accepted, ackReason, payloadSha256);
                ledgerRecords.push(ledgerRecord);
                ledgerRecordHashes.push(ledgerRecordHash(ledgerRecord));
                currentLedgerHash = updateLedgerHash(currentLedgerHash, ledgerRecord);
                ledgerPrefixHashes.push(currentLedgerHash);
                appendLedgerLine(LEDGER_FILE, ledgerRecord, currentLedgerHash);
            }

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

nextSendAtNs = process.hrtime.bigint();
runSendLoop();
batchTimer = setInterval(() => {
    closeCurrentBatch().catch((error) => {
        logErrorOncePerSecond(`[machine2] batch close failed: ${error.message}`);
    });
}, BATCH_INTERVAL_MS);

function shutdown(signal) {
    void signal;
    stopped = true;
    clearTimeout(sendTimer);
    clearInterval(batchTimer);
    agent.destroy();
    process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
