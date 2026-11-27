'use strict';

const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const WorkerTaskPool = require('./worker_task_pool');
const {
    BATCH_STATES,
    applyAcceptedUpdate,
    batchRecordHash,
    createAcknowledgmentBatchRecord,
    createInitialState,
    createLedgerRecord,
    createTransactionBatchRecord,
    elapsedMs,
    findFirstHashMismatch,
    ledgerRecordHash,
    loadKeys,
    locateMerkleMismatch,
    merkleRoot,
    roundMs,
    sha256Hex,
    updateLedgerHash,
    verifyTransactionSignature
} = require('./state_channel');

const METADATA_PATH = process.env.B3_METADATA_PATH || path.join(__dirname, 'metadata.json');
const RESULT_DIR = process.env.B3_RESULT_DIR || path.join(__dirname, 'result');
const RESULT_FILE = path.join(RESULT_DIR, 'machine1_results.txt');
const LEDGER_FILE = path.join(RESULT_DIR, 'machine1_ledger.txt');
const CERT_DIR = process.env.B3_TLS_DIR || path.join(__dirname, 'certs');
const TLS_KEY_PATH = process.env.B3_TLS_KEY_PATH || path.join(CERT_DIR, 'machine1-key.pem');
const TLS_CERT_PATH = process.env.B3_TLS_CERT_PATH || path.join(CERT_DIR, 'machine1-cert.pem');
const KEYS_DIR = process.env.B3_KEYS_DIR || path.join(__dirname, 'keys');
const MAX_BODY_BYTES = Number(process.env.B3_MAX_BODY_BYTES) || 8 * 1024 * 1024;
const INCOMING_TX_WORKERS = Number(process.env.B3_INCOMING_TX_WORKERS || process.env.INCOMING_TX_WORKERS) || 2;
const ACK_WORKERS = Number(process.env.B3_ACK_WORKERS || process.env.ACK_WORKERS) || 2;

let throughputTimer;
let validatedTransactionsThisSecond = 0;
let nextSequenceToProcess = 0;
let processingQueue = false;
let nextAckSequenceToSend = 0;
const pendingUpdates = new Map();
const pendingAckResults = new Map();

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

function appendLedgerLine(filePath, record, ledgerHashValue) {
    appendTextLine(filePath, [
        record.sequence_number,
        ledgerRecordHash(record),
        ledgerHashValue
    ].join(' '));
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

function readJsonRequest(req, res, onDone) {
    readRequestBody(req, (bodyBuffer) => {
        try {
            onDone(JSON.parse(bodyBuffer.toString('utf8')), bodyBuffer);
        } catch (error) {
            sendJson(res, 400, { type: 'ERROR', error: error.message });
        }
    });
}

const metadata = readMetadata();
const machine1 = metadata.DataActor1;
const state = createInitialState();
const keys = loadKeys(KEYS_DIR);
const ledgerRecords = [];
const ledgerRecordHashes = [];
const ledgerPrefixHashes = [];
let currentLedgerHash = sha256Hex('');
let machine1FinalizedRoot = sha256Hex('');
const storedTransactions = new Map();
const storedAcknowledgments = new Map();
const batchRecords = [];
const batchContexts = new Map();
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

function storeBatchTransactionAndAck(update, ack) {
    const sequence = Number(update.sequence_number);
    storedTransactions.set(sequence, update);
    storedAcknowledgments.set(sequence, ack);
    batchRecords.push(createTransactionBatchRecord(update));
    batchRecords.push(createAcknowledgmentBatchRecord(update, ack));
}

function batchRecordsForRange(firstSequenceNumber, lastSequenceNumber) {
    const records = [];
    let transactionCount = 0;
    let acknowledgmentCount = 0;
    for (let sequence = firstSequenceNumber; sequence <= lastSequenceNumber; sequence += 1) {
        const transaction = storedTransactions.get(sequence);
        const acknowledgment = storedAcknowledgments.get(sequence);
        if (transaction != undefined) {
            records.push(createTransactionBatchRecord(transaction));
            transactionCount += 1;
        }
        if (acknowledgment != undefined) {
            records.push(createAcknowledgmentBatchRecord(transaction || { sequence_number: sequence }, acknowledgment));
            acknowledgmentCount += 1;
        }
    }
    return {
        records,
        transactionCount,
        acknowledgmentCount,
        totalRecordCount: records.length,
        recordHashes: records.map((record) => batchRecordHash(record)),
        root: merkleRoot(records.map((record) => batchRecordHash(record)))
    };
}

function merkleRangeRoot(recordHashes, startIndex, endIndex) {
    return merkleRoot(recordHashes.slice(startIndex, endIndex));
}

function locateMerkleMismatchIndexes(localHashes, remoteHashes) {
    const local = Array.isArray(localHashes) ? localHashes : [];
    const remote = Array.isArray(remoteHashes) ? remoteHashes : [];
    const count = Math.min(local.length, remote.length);
    const mismatches = [];

    function search(startIndex, endIndex) {
        if (startIndex >= endIndex) {
            return;
        }
        if (merkleRangeRoot(local, startIndex, endIndex) === merkleRangeRoot(remote, startIndex, endIndex)) {
            return;
        }
        if (endIndex - startIndex <= 1) {
            mismatches.push(startIndex);
            return;
        }
        const middleIndex = startIndex + Math.floor((endIndex - startIndex) / 2);
        search(startIndex, middleIndex);
        search(middleIndex, endIndex);
    }

    search(0, count);
    for (let index = count; index < Math.max(local.length, remote.length); index += 1) {
        mismatches.push(index);
    }
    return mismatches;
}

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

function flushAckResponses() {
    while (pendingAckResults.has(nextAckSequenceToSend) === true) {
        const sequence = nextAckSequenceToSend;
        const entry = pendingAckResults.get(sequence);
        pendingAckResults.delete(sequence);
        nextAckSequenceToSend += 1;

        if (entry.error != undefined) {
            sendJson(entry.item.res, 500, { type: 'ERROR', error: entry.error });
            continue;
        }

        if (entry.accepted === true) {
            const ledgerRecord = createLedgerRecord(
                entry.item.update,
                entry.ack,
                entry.accepted,
                entry.reason,
                entry.item.validation.payloadSha256
            );
            ledgerRecords.push(ledgerRecord);
            ledgerRecordHashes.push(ledgerRecordHash(ledgerRecord));
            currentLedgerHash = updateLedgerHash(currentLedgerHash, ledgerRecord);
            ledgerPrefixHashes.push(currentLedgerHash);
            appendLedgerLine(LEDGER_FILE, ledgerRecord, currentLedgerHash);
            storeBatchTransactionAndAck(entry.item.update, entry.ack);
        }

        const machine1Timings = {
            transactionValidationDurationMs: entry.validationDurationMs,
            ackCreationDurationMs: entry.ackCreationDurationMs
        };

        entry.item.res.on('finish', () => {
            if (entry.accepted === true) {
                appendMetric(RESULT_FILE, 'machine1_state_validation_ms', machine1Timings.transactionValidationDurationMs);
                appendMetric(RESULT_FILE, 'machine1_state_ack_creation_ms', machine1Timings.ackCreationDurationMs);
            }
        });

        sendJson(entry.item.res, entry.accepted ? 200 : 409, {
            type: 'B3_OPTIMISTIC_ACK',
            ack: entry.ack,
            reason: entry.reason,
            machine1Timings,
            ledger: {
                recordCount: ledgerRecords.length,
                hash: currentLedgerHash
            }
        });
    }
}

function queueAckResponse(sequence, entry) {
    pendingAckResults.set(sequence, entry);
    flushAckResponses();
}

function sendAckResponse(item, accepted, reason, validationDurationMs) {
    const sequence = Number(item.update.sequence_number);
    ackPool.run({
        update: item.update,
        accepted,
        reason
    }).then((ackResult) => {
        queueAckResponse(sequence, {
            item,
            accepted,
            reason,
            ack: ackResult.ack,
            validationDurationMs,
            ackCreationDurationMs: ackResult.durationMs
        });
    }).catch((error) => {
        console.error(`[machine1] ACK worker failed: ${error.message}`);
        queueAckResponse(sequence, {
            item,
            error: error.message
        });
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
    readJsonRequest(req, res, (envelope) => {
        const update = envelope.update;
        if (envelope.type !== 'B3_OPTIMISTIC_UPDATE' || update == undefined) {
            sendJson(res, 400, { type: 'ERROR', error: 'missing B3_OPTIMISTIC_UPDATE envelope' });
            return;
        }

        enqueueStateUpdate(update, res);
    });

    req.on('error', (error) => {
        console.error(`[machine1] request failed: ${error.message}`);
    });
}

function ledgerHashAtCount(count) {
    if (count <= 0) {
        return sha256Hex('');
    }
    if (count > ledgerPrefixHashes.length) {
        return undefined;
    }
    return ledgerPrefixHashes[count - 1];
}

function requestedLedgerCount(req) {
    const requestUrl = new URL(req.url, 'https://localhost');
    const requested = Number(requestUrl.searchParams.get('count'));
    if (Number.isInteger(requested) !== true || requested < 0) {
        return ledgerRecords.length;
    }
    return Math.min(requested, ledgerRecords.length);
}

function handleLedgerHashRequest(req, res) {
    const recordCount = requestedLedgerCount(req);
    sendJson(res, 200, {
        type: 'B3_LEDGER_HASH',
        recordCount,
        totalRecordCount: ledgerRecords.length,
        ledgerHash: ledgerHashAtCount(recordCount),
        latestSequence: recordCount === 0
            ? -1
            : Number(ledgerRecords[recordCount - 1].sequence_number),
        generatedAt: new Date().toISOString()
    });
}

function requesterHashesFromEnvelope(envelope) {
    if (Array.isArray(envelope.requesterRecordHashes) === true) {
        return envelope.requesterRecordHashes.map((value) => String(value));
    }
    if (Array.isArray(envelope.requesterLedgerRecords) === true) {
        return envelope.requesterLedgerRecords.map((record) => ledgerRecordHash(record));
    }
    return [];
}

function resolveDisputeIndex(envelope, checkpointCount) {
    const requesterHashes = requesterHashesFromEnvelope(envelope);
    if (requesterHashes.length > 0) {
        return findFirstHashMismatch(
            ledgerRecordHashes.slice(0, checkpointCount),
            requesterHashes.slice(0, checkpointCount)
        );
    }

    return -1;
}

function handleLedgerDisputeRequest(req, res) {
    readJsonRequest(req, res, (envelope) => {
        const resolutionStartNs = process.hrtime.bigint();
        if (envelope.type !== 'B3_LEDGER_DISPUTE') {
            sendJson(res, 400, { type: 'ERROR', error: 'missing B3_LEDGER_DISPUTE envelope' });
            return;
        }

        const requesterRecordCount = Number(envelope.requesterRecordCount);
        const checkpointCount = Number.isInteger(requesterRecordCount) && requesterRecordCount >= 0
            ? Math.min(requesterRecordCount, ledgerRecords.length)
            : ledgerRecords.length;
        const localHash = ledgerHashAtCount(checkpointCount);
        const remoteHash = envelope.requesterLedgerHash || '';
        const mismatchIndex = resolveDisputeIndex(envelope, checkpointCount);
        const resolved = mismatchIndex >= 0;
        const canonicalRecord = resolved === true ? ledgerRecords[mismatchIndex] : undefined;
        const resolutionEndNs = process.hrtime.bigint();
        const disputeResolutionDurationMs = roundMs(elapsedMs(resolutionStartNs, resolutionEndNs));

        const resolution = resolved === true ? 'machine1_record_selected' : 'no_mismatch';
        appendMetric(RESULT_FILE, 'machine1_dispute_resolution_ms', disputeResolutionDurationMs);

        sendJson(res, 200, {
            type: 'B3_LEDGER_DISPUTE_RESOLUTION',
            checkpointId: envelope.checkpointId,
            mismatchDetected: mismatchIndex >= 0,
            firstMismatchIndex: mismatchIndex,
            machine1LedgerHash: localHash,
            requesterLedgerHash: remoteHash,
            machine1RecordCount: checkpointCount,
            machine1TotalRecordCount: ledgerRecords.length,
            requesterRecordCount: Number.isInteger(requesterRecordCount) ? requesterRecordCount : undefined,
            resolution,
            machine1DisputeResolutionDurationMs: disputeResolutionDurationMs,
            canonicalRecordIndex: resolved === true ? mismatchIndex : undefined,
            canonicalRecord,
            canonicalRecordHash: resolved === true ? ledgerRecordHashes[mismatchIndex] : undefined,
            canonicalPrefixHashBefore: resolved === true ? ledgerHashAtCount(mismatchIndex) : undefined,
            canonicalPrefixHashAfter: resolved === true ? ledgerHashAtCount(mismatchIndex + 1) : undefined
        });
    });
}

function writeBatchDisputeTime(context) {
    appendMetric(RESULT_FILE, 'machine1_dispute_resolution_ms', context.disputeResolutionMs);
}

function writeBatchDisputeSize(context) {
    if (context.batchSizeMetricsWritten === true) {
        return;
    }
    context.batchSizeMetricsWritten = true;
    appendMetric(
        RESULT_FILE,
        'machine1_dispute_batch_transaction_count',
        Number(context.batch?.transactionCount)
    );
    appendMetric(
        RESULT_FILE,
        'machine1_dispute_batch_ack_count',
        Number(context.batch?.acknowledgmentCount)
    );
}

function handleBatchProposalRequest(req, res) {
    readJsonRequest(req, res, (envelope) => {
        if (envelope.type !== 'B3_BATCH_PROPOSAL' || envelope.batch == undefined) {
            sendJson(res, 400, { type: 'ERROR', error: 'missing B3_BATCH_PROPOSAL envelope' });
            return;
        }

        const batch = envelope.batch;
        const batchId = Number(batch.batchId);
        const firstSequenceNumber = Number(batch.firstSequenceNumber);
        const lastSequenceNumber = Number(batch.lastSequenceNumber);
        const remoteRecordHashes = Array.isArray(envelope.recordHashes)
            ? envelope.recordHashes.map((value) => String(value))
            : [];

        const localBatch = batchRecordsForRange(firstSequenceNumber, lastSequenceNumber);
        const rootsMatch = localBatch.root === batch.claimedBatchRoot;

        if (rootsMatch === true) {
            machine1FinalizedRoot = localBatch.root;
            sendJson(res, 200, {
                type: 'B3_BATCH_RESULT',
                batchId,
                state: BATCH_STATES.FINALIZED,
                machine1CorrectRoot: localBatch.root,
                previousFinalizedRoot: machine1FinalizedRoot
            });
            return;
        }

        const mismatchLocateStartNs = process.hrtime.bigint();
        const detectedRecordIndexes = locateMerkleMismatchIndexes(localBatch.recordHashes, remoteRecordHashes);
        const detectedRecordIndex = detectedRecordIndexes[0] ?? locateMerkleMismatch(localBatch.recordHashes, remoteRecordHashes);
        const mismatchLocateDurationMs = elapsedMs(mismatchLocateStartNs, process.hrtime.bigint());
        const detectedRecord = localBatch.records[detectedRecordIndex];

        const context = {
            state: BATCH_STATES.LOCATING_MISMATCH,
            batch,
            faultType: envelope.faultType || '',
            localRecords: localBatch.records,
            localRecordHashes: localBatch.recordHashes,
            remoteRecordHashes,
            machine1Root: localBatch.root,
            detectedRecordIndex,
            detectedRecordIndexes,
            mismatchLocateDurationMs,
            disputeResolutionMs: null,
            batchSizeMetricsWritten: false
        };
        batchContexts.set(batchId, context);
        writeBatchDisputeSize(context);

        sendJson(res, 409, {
            type: 'B3_BATCH_CHALLENGE',
            batchId,
            state: BATCH_STATES.CHALLENGED,
            detectedRecordIndex,
            detectedRecordIndexes,
            detectedSequenceNumber: detectedRecord?.sequenceNumber,
            detectedSequenceNumbers: detectedRecordIndexes.map((index) => localBatch.records[index]?.sequenceNumber),
            machine1CorrectRoot: localBatch.root,
            machine2ClaimedFaultyRoot: batch.claimedBatchRoot
        });
    });
}

function handleBatchRecordCopyRequest(req, res) {
    readJsonRequest(req, res, (envelope) => {
        if (envelope.type !== 'B3_BATCH_RECORD_COPY') {
            sendJson(res, 400, { type: 'ERROR', error: 'missing B3_BATCH_RECORD_COPY envelope' });
            return;
        }

        const batchId = Number(envelope.batchId);
        const context = batchContexts.get(batchId);
        if (context == undefined) {
            sendJson(res, 404, { type: 'ERROR', error: 'unknown batchId' });
            return;
        }

        context.state = BATCH_STATES.VERIFYING_EVIDENCE;
        const evidenceAndRepairStartNs = process.hrtime.bigint();
        const evidenceRecords = Array.isArray(envelope.records)
            ? envelope.records
            : [{
                recordIndex: Number(envelope.detectedRecordIndex),
                record: envelope.record
            }];
        const repairs = [];
        const unresolved = [];

        evidenceRecords.forEach((evidence) => {
            const recordIndex = Number(evidence.recordIndex);
            const machine1Record = context.localRecords[recordIndex];
            const machine2Record = evidence.record;
            const machine1Valid = machine1Record?.recordType === 'TRANSACTION' &&
                verifyTransactionSignature(machine1Record.transaction, keys);
            const machine2Valid = machine2Record?.recordType === 'TRANSACTION' &&
                verifyTransactionSignature(machine2Record.transaction, keys);

            if (machine1Valid === true && machine2Valid === false) {
                repairs.push({
                    canonicalRecordIndex: recordIndex,
                    canonicalRecord: machine1Record
                });
                return;
            }

            unresolved.push({
                recordIndex,
                reason: machine1Valid === false && machine2Valid === false
                    ? 'neither transaction copy has a valid Machine 2 signature'
                    : 'both transaction copies are valid but differ; possible equivocation detected'
            });
        });

        if (repairs.length > 0 && unresolved.length === 0) {
            context.state = BATCH_STATES.REPAIRING;
            const firstRepair = repairs[0];
            const repairResponse = {
                type: 'B3_BATCH_REPAIR',
                batchId,
                state: BATCH_STATES.REPAIRING,
                repairs,
                canonicalRecordIndex: firstRepair.canonicalRecordIndex,
                canonicalRecord: firstRepair.canonicalRecord,
                machine1CorrectRoot: context.machine1Root,
                reason: 'Machine 1 transaction content still matches Machine 2 original signature'
            };
            const evidenceAndRepairDurationMs = elapsedMs(evidenceAndRepairStartNs, process.hrtime.bigint());
            context.machine1DisputeWorkMs = context.mismatchLocateDurationMs + evidenceAndRepairDurationMs;
            sendJson(res, 200, repairResponse);
            return;
        }

        context.state = BATCH_STATES.UNRESOLVED;
        const unresolvedResponse = {
            type: 'B3_BATCH_REPAIR',
            batchId,
            state: BATCH_STATES.UNRESOLVED,
            unresolved,
            reason: unresolved[0]?.reason || 'no repairable mismatching records'
        };
        const evidenceAndRepairDurationMs = elapsedMs(evidenceAndRepairStartNs, process.hrtime.bigint());
        context.machine1DisputeWorkMs = context.mismatchLocateDurationMs + evidenceAndRepairDurationMs;
        context.disputeResolutionMs = roundMs(context.machine1DisputeWorkMs);
        writeBatchDisputeTime(context);
        sendJson(res, 409, unresolvedResponse);
    });
}

function handleBatchFinalizationRequest(req, res) {
    readJsonRequest(req, res, (envelope) => {
        if (envelope.type !== 'B3_BATCH_FINALIZATION') {
            sendJson(res, 400, { type: 'ERROR', error: 'missing B3_BATCH_FINALIZATION envelope' });
            return;
        }

        const batchId = Number(envelope.batchId);
        const context = batchContexts.get(batchId);
        if (context == undefined) {
            sendJson(res, 404, { type: 'ERROR', error: 'unknown batchId' });
            return;
        }

        const finalizationCheckStartNs = process.hrtime.bigint();
        const repairedRoot = String(envelope.machine2RepairedRoot || '');
        const resolutionSuccessful = repairedRoot === context.machine1Root &&
            envelope.resolutionSuccessful === true;
        context.state = resolutionSuccessful === true ? BATCH_STATES.FINALIZED : BATCH_STATES.UNRESOLVED;
        if (resolutionSuccessful === true) {
            machine1FinalizedRoot = context.machine1Root;
        }
        const finalizationResponse = {
            type: 'B3_BATCH_FINALIZED',
            batchId,
            state: context.state,
            machine1CorrectRoot: context.machine1Root,
            machine2RepairedRoot: repairedRoot,
            resolutionSuccessful
        };
        const finalizationCheckDurationMs = elapsedMs(finalizationCheckStartNs, process.hrtime.bigint());
        context.disputeResolutionMs = roundMs(
            Number(context.machine1DisputeWorkMs || context.mismatchLocateDurationMs || 0) +
            finalizationCheckDurationMs
        );
        writeBatchDisputeTime(context);
        sendJson(res, resolutionSuccessful === true ? 200 : 409, finalizationResponse);
    });
}

const server = https.createServer({
    key: fs.readFileSync(TLS_KEY_PATH),
    cert: fs.readFileSync(TLS_CERT_PATH)
}, (req, res) => {
    const requestUrl = new URL(req.url, 'https://localhost');
    if (req.method === 'POST' && requestUrl.pathname === '/state-update') {
        handleStateUpdateRequest(req, res);
        return;
    }
    if (req.method === 'GET' && requestUrl.pathname === '/ledger-hash') {
        handleLedgerHashRequest(req, res);
        return;
    }
    if (req.method === 'POST' && requestUrl.pathname === '/ledger-dispute') {
        handleLedgerDisputeRequest(req, res);
        return;
    }
    if (req.method === 'POST' && requestUrl.pathname === '/batch-proposal') {
        handleBatchProposalRequest(req, res);
        return;
    }
    if (req.method === 'POST' && requestUrl.pathname === '/batch-record-copy') {
        handleBatchRecordCopyRequest(req, res);
        return;
    }
    if (req.method === 'POST' && requestUrl.pathname === '/batch-finalization') {
        handleBatchFinalizationRequest(req, res);
        return;
    }
    sendJson(res, 404, { type: 'ERROR', error: 'not found' });
});

const configKeepAliveMs = Number(process.env.B3_KEEP_ALIVE_TIMEOUT_MS);
server.keepAliveTimeout = Number.isFinite(configKeepAliveMs) ? configKeepAliveMs : 60000;
server.headersTimeout = Number(process.env.B3_HEADERS_TIMEOUT_MS) || 65000;

server.listen(machine1.Port, machine1.IP);

server.on('error', (error) => {
    console.error(`[machine1] server failed on ${machine1.IP}:${machine1.Port}: ${error.message}`);
    process.exit(1);
});

function shutdown(signal) {
    void signal;
    clearInterval(throughputTimer);
    validationPool.close();
    ackPool.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
