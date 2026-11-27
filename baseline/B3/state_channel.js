'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const secp256k1 = require('../signature/secp256k1');

const GENESIS_STATE_HASH = '0'.repeat(64);
const DEFAULT_SESSION_ID = 'SLUF_BASELINE_SESSION';
const PMU_SYNC_WORD = 0xaa01;
const EXPECTED_PAYLOAD_BYTES = 128;
const BATCH_STATES = Object.freeze({
    OPEN: 'OPEN',
    PENDING: 'PENDING',
    CHALLENGED: 'CHALLENGED',
    LOCATING_MISMATCH: 'LOCATING_MISMATCH',
    VERIFYING_EVIDENCE: 'VERIFYING_EVIDENCE',
    REPAIRING: 'REPAIRING',
    FINALIZED: 'FINALIZED',
    UNRESOLVED: 'UNRESOLVED'
});

function stableStringify(value) {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => stableStringify(item)).join(',')}]`;
    }
    return `{${Object.keys(value).sort().map((key) => {
        return `${JSON.stringify(key)}:${stableStringify(value[key])}`;
    }).join(',')}}`;
}

function sha256Hex(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function withoutSignature(object) {
    const copy = Object.assign({}, object);
    delete copy.signature;
    return copy;
}

function signObject(privateKey, value) {
    return secp256k1.sign(Buffer.from(stableStringify(value)), privateKey).toString('base64');
}

function verifyObject(publicKey, value, signature) {
    try {
        return secp256k1.verify(Buffer.from(stableStringify(value)), Buffer.from(signature, 'base64'), publicKey);
    } catch (_error) {
        return false;
    }
}

function readPrivateKey(filePath) {
    return crypto.createPrivateKey(fs.readFileSync(filePath, 'utf8'));
}

function readPublicKey(filePath) {
    return crypto.createPublicKey(fs.readFileSync(filePath, 'utf8'));
}

function loadKeys(keysDir) {
    return {
        senderPrivateKey: readPrivateKey(path.join(keysDir, 'private2.pem')),
        senderPublicKey: readPublicKey(path.join(keysDir, 'public2.pem')),
        receiverPrivateKey: readPrivateKey(path.join(keysDir, 'private1.pem')),
        receiverPublicKey: readPublicKey(path.join(keysDir, 'public1.pem'))
    };
}

function configFromMetadata(metadata) {
    return {
        sessionId: process.env.B3_SESSION_ID || DEFAULT_SESSION_ID,
        senderId: metadata.DataActor2.ID,
        receiverId: metadata.DataActor1.ID,
        timestampFreshnessMs: Number(process.env.B3_TIMESTAMP_FRESHNESS_MS) || 86400000,
        maxFutureSkewMs: Number(process.env.B3_MAX_FUTURE_SKEW_MS) || 1000
    };
}

function crc16CcittFalse(buffer) {
    let crc = 0xffff;
    for (let index = 0; index < buffer.length; index += 1) {
        crc ^= buffer[index] << 8;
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

function writeMeasurementPayload(frame, sequence, intervalMs) {
    const elapsedSeconds = sequence * (intervalMs / 1000);
    const voltagePu = 1.01 + 0.015 * Math.sin(elapsedSeconds / 8);
    const angleDeg = -3.4 + 1.5 * Math.sin(elapsedSeconds / 11);
    const frequencyHz = 50 + 0.03 * Math.sin(elapsedSeconds / 6);
    const rocofHzPerSecond = 0.005 * Math.cos(elapsedSeconds / 6);

    frame.writeUInt8(1, 14);
    frame.writeUInt8(1, 15);
    frame.writeUInt32BE(sequence % 0x100000000, 16);
    frame.writeInt32BE(scaledInt32(voltagePu, 1000), 20);
    frame.writeInt32BE(scaledInt32(angleDeg, 1000), 24);
    frame.writeInt32BE(scaledInt32(frequencyHz, 1000), 28);
    frame.writeInt32BE(scaledInt32(rocofHzPerSecond, 1000), 32);
    frame.writeUInt16BE(0, 36);
}

function buildC37118Payload(sequence, options = {}) {
    const payloadBytes = Number(options.payloadBytes) || EXPECTED_PAYLOAD_BYTES;
    const intervalMs = Number(options.intervalMs) || 20;
    if (payloadBytes < 40 || payloadBytes > 0xffff) {
        throw new Error('C37.118 payload size must be between 40 and 65535 bytes');
    }

    const frame = crypto.randomBytes(payloadBytes);
    const nowMs = Date.now();
    const soc = Math.floor(nowMs / 1000) >>> 0;
    const millis = nowMs % 1000;
    const fracsec = Math.floor((millis * 0x00ffffff) / 1000) >>> 0;

    frame.writeUInt16BE(PMU_SYNC_WORD, 0);
    frame.writeUInt16BE(payloadBytes, 2);
    frame.writeUInt16BE(Number(process.env.C37118_ID_CODE) || 1, 4);
    frame.writeUInt32BE(soc, 6);
    frame.writeUInt32BE(fracsec, 10);
    writeMeasurementPayload(frame, sequence, intervalMs);
    frame.writeUInt16BE(crc16CcittFalse(frame.subarray(0, frame.length - 2)), frame.length - 2);
    return frame;
}

function validateC37118Payload(payload) {
    if (Buffer.isBuffer(payload) !== true || payload.length !== EXPECTED_PAYLOAD_BYTES) {
        return { valid: false, reason: 'payload is not 128 bytes' };
    }
    if (payload.readUInt16BE(0) !== PMU_SYNC_WORD) {
        return { valid: false, reason: 'C37.118 sync word mismatch' };
    }
    if (payload.readUInt16BE(2) !== payload.length) {
        return { valid: false, reason: 'C37.118 frame size mismatch' };
    }
    const expectedChecksum = payload.readUInt16BE(payload.length - 2);
    const actualChecksum = crc16CcittFalse(payload.subarray(0, payload.length - 2));
    if (expectedChecksum !== actualChecksum) {
        return { valid: false, reason: 'C37.118 checksum mismatch' };
    }
    return { valid: true, reason: '' };
}

function computeNewStateHash(updateWithoutSignature) {
    return sha256Hex([
        updateWithoutSignature.session_id,
        updateWithoutSignature.sender_id,
        updateWithoutSignature.receiver_id,
        String(updateWithoutSignature.sequence_number),
        String(updateWithoutSignature.timestamp),
        updateWithoutSignature.previous_state_hash,
        sha256Hex(updateWithoutSignature.payload)
    ].join('|'));
}

function createStateUpdate(config, keys, sequence, payload, previousStateHash) {
    const unsigned = {
        session_id: config.sessionId,
        sender_id: config.senderId,
        receiver_id: config.receiverId,
        sequence_number: sequence,
        timestamp: Date.now(),
        payload: payload.toString('base64'),
        previous_state_hash: previousStateHash,
        new_state_hash: ''
    };
    unsigned.new_state_hash = computeNewStateHash(unsigned);
    return Object.assign({}, unsigned, {
        signature: signObject(keys.senderPrivateKey, unsigned)
    });
}

function createInitialState() {
    return {
        latestStateHash: GENESIS_STATE_HASH,
        lastSequence: -1
    };
}

function validateStateUpdateStateless(update, config, keys) {
    const unsigned = withoutSignature(update);
    const reasons = [];
    const now = Date.now();
    const payload = Buffer.from(String(update.payload || ''), 'base64');
    const payloadValidation = validateC37118Payload(payload);

    if (update.session_id !== config.sessionId) {
        reasons.push('session_id mismatch');
    }
    if (update.sender_id !== config.senderId || update.receiver_id !== config.receiverId) {
        reasons.push('unregistered peer identifier');
    }
    if (verifyObject(keys.senderPublicKey, unsigned, update.signature) !== true) {
        reasons.push('signature verification failed');
    }
    if (now - Number(update.timestamp) > Number(config.timestampFreshnessMs)) {
        reasons.push('timestamp is stale');
    }
    if (Number(update.timestamp) - now > Number(config.maxFutureSkewMs)) {
        reasons.push('timestamp is too far in future');
    }
    if (computeNewStateHash(unsigned) !== update.new_state_hash) {
        reasons.push('new_state_hash does not bind fields');
    }
    if (payloadValidation.valid !== true) {
        reasons.push(payloadValidation.reason);
    }

    return {
        valid: reasons.length === 0,
        reason: reasons.join('; '),
        payload,
        payloadSha256: sha256Hex(payload)
    };
}

function validateStateUpdate(update, state, config, keys) {
    const stateless = validateStateUpdateStateless(update, config, keys);
    const reasons = stateless.reason === '' ? [] : stateless.reason.split('; ');

    if (Number(update.sequence_number) <= state.lastSequence) {
        reasons.push('sequence number is not higher');
    }
    if (update.previous_state_hash !== state.latestStateHash) {
        reasons.push('previous_state_hash mismatch');
    }

    return {
        valid: reasons.length === 0,
        reason: reasons.join('; '),
        payload: stateless.payload,
        payloadSha256: stateless.payloadSha256
    };
}

function applyAcceptedUpdate(state, update) {
    state.latestStateHash = update.new_state_hash;
    state.lastSequence = Number(update.sequence_number);
}

function storageRecord(update, accepted, reason) {
    return {
        session_id: update.session_id,
        sequence_number: update.sequence_number,
        previous_state_hash: update.previous_state_hash,
        new_state_hash: update.new_state_hash,
        accepted,
        reason
    };
}

function storageRecordBytes(update, accepted, reason) {
    return Buffer.byteLength(stableStringify(storageRecord(update, accepted, reason)));
}

function createLedgerRecord(update, ack, accepted, reason, payloadSha256) {
    return {
        mode: 'B3_OPTIMISTIC',
        session_id: update.session_id,
        sequence_number: Number(update.sequence_number),
        sender_id: update.sender_id,
        receiver_id: update.receiver_id,
        accepted,
        reason: reason || '',
        payload_sha256: payloadSha256,
        transaction_hash: sha256Hex(stableStringify(update)),
        ack_hash: sha256Hex(stableStringify(ack)),
        previous_state_hash: update.previous_state_hash,
        new_state_hash: update.new_state_hash
    };
}

function canonicalScalar(value) {
    if (value === undefined) {
        return 'undefined';
    }
    if (value === null) {
        return 'null';
    }
    if (typeof value === 'boolean') {
        return value === true ? 'true' : 'false';
    }
    return JSON.stringify(String(value));
}

function canonicalFields(object, fieldNames) {
    return fieldNames.map((fieldName) => {
        return `${fieldName}=${canonicalScalar(object?.[fieldName])}`;
    }).join('|');
}

function canonicalTransaction(update) {
    return canonicalFields(update, [
        'session_id',
        'sender_id',
        'receiver_id',
        'sequence_number',
        'timestamp',
        'payload',
        'previous_state_hash',
        'new_state_hash',
        'signature'
    ]);
}

function canonicalAcknowledgment(ack) {
    return canonicalFields(ack, [
        'session_id',
        'replier_id',
        'requester_id',
        'sequence_number',
        'timestamp',
        'accepted',
        'decision_hash',
        'signature'
    ]);
}

function createTransactionBatchRecord(update) {
    return {
        recordType: 'TRANSACTION',
        sequenceNumber: Number(update.sequence_number),
        transaction: update
    };
}

function createAcknowledgmentBatchRecord(update, ack) {
    return {
        recordType: 'ACKNOWLEDGMENT',
        sequenceNumber: Number(update.sequence_number),
        acknowledgment: ack
    };
}

function canonicalBatchRecord(record) {
    if (record?.recordType === 'TRANSACTION') {
        return [
            'recordType=TRANSACTION',
            `sequenceNumber=${canonicalScalar(record.sequenceNumber)}`,
            `transaction=${canonicalTransaction(record.transaction)}`
        ].join('|');
    }
    if (record?.recordType === 'ACKNOWLEDGMENT') {
        return [
            'recordType=ACKNOWLEDGMENT',
            `sequenceNumber=${canonicalScalar(record.sequenceNumber)}`,
            `acknowledgment=${canonicalAcknowledgment(record.acknowledgment)}`
        ].join('|');
    }
    return stableStringify(record);
}

function batchRecordHash(record) {
    return sha256Hex(canonicalBatchRecord(record));
}

function ledgerRecordHash(record) {
    return sha256Hex(stableStringify(record));
}

function ledgerHash(records) {
    if (Array.isArray(records) !== true || records.length === 0) {
        return sha256Hex('');
    }
    return sha256Hex(records.map((record) => stableStringify(record)).join('\n'));
}

function updateLedgerHash(previousHash, record) {
    return sha256Hex([previousHash, ledgerRecordHash(record)].join('|'));
}

function findFirstHashMismatch(localHashes, remoteHashes) {
    const local = Array.isArray(localHashes) ? localHashes : [];
    const remote = Array.isArray(remoteHashes) ? remoteHashes : [];
    const count = Math.min(local.length, remote.length);
    for (let index = 0; index < count; index += 1) {
        if (local[index] !== remote[index]) {
            return index;
        }
    }
    if (local.length !== remote.length) {
        return count;
    }
    return -1;
}

function merkleRoot(recordHashes) {
    if (Array.isArray(recordHashes) !== true || recordHashes.length === 0) {
        return sha256Hex('');
    }
    let level = recordHashes.slice();
    while (level.length > 1) {
        const nextLevel = [];
        for (let index = 0; index < level.length; index += 2) {
            const left = level[index];
            const right = level[index + 1] ?? left;
            nextLevel.push(sha256Hex(`${left}|${right}`));
        }
        level = nextLevel;
    }
    return level[0];
}

function merkleRangeRoot(recordHashes, startIndex, endIndex) {
    return merkleRoot(recordHashes.slice(startIndex, endIndex));
}

function locateMerkleMismatch(localHashes, remoteHashes) {
    const count = Math.min(
        Array.isArray(localHashes) ? localHashes.length : 0,
        Array.isArray(remoteHashes) ? remoteHashes.length : 0
    );
    if (count === 0) {
        return -1;
    }
    if (merkleRangeRoot(localHashes, 0, count) === merkleRangeRoot(remoteHashes, 0, count)) {
        return -1;
    }

    function search(startIndex, endIndex) {
        if (endIndex - startIndex <= 1) {
            return startIndex;
        }
        const middleIndex = startIndex + Math.floor((endIndex - startIndex) / 2);
        const localLeft = merkleRangeRoot(localHashes, startIndex, middleIndex);
        const remoteLeft = merkleRangeRoot(remoteHashes, startIndex, middleIndex);
        if (localLeft !== remoteLeft) {
            return search(startIndex, middleIndex);
        }
        return search(middleIndex, endIndex);
    }

    return search(0, count);
}

function findFirstLedgerMismatch(localRecords, remoteRecords) {
    const local = Array.isArray(localRecords) ? localRecords : [];
    const remote = Array.isArray(remoteRecords) ? remoteRecords : [];
    const count = Math.min(local.length, remote.length);
    for (let index = 0; index < count; index += 1) {
        if (stableStringify(local[index]) !== stableStringify(remote[index])) {
            return index;
        }
    }
    if (local.length !== remote.length) {
        return count;
    }
    return -1;
}

function verifyTransactionSignature(update, keys) {
    if (update == undefined || keys == undefined) {
        return false;
    }
    return verifyObject(keys.senderPublicKey, withoutSignature(update), update.signature);
}

function createAck(config, keys, update, accepted, reason) {
    const ack = {
        session_id: update.session_id,
        replier_id: update.receiver_id,
        requester_id: update.sender_id,
        sequence_number: update.sequence_number,
        timestamp: Date.now(),
        accepted,
        decision_hash: sha256Hex([update.new_state_hash, accepted ? 'ACCEPT' : 'REJECT', reason || ''].join('|')),
        signature: ''
    };
    const unsigned = withoutSignature(ack);
    ack.signature = signObject(keys.receiverPrivateKey, unsigned);
    return ack;
}

function verifyAck(config, keys, update, ack, reason = '') {
    const unsigned = withoutSignature(ack);
    const reasons = [];
    const now = Date.now();
    if (ack.session_id !== config.sessionId) {
        reasons.push('ack session_id mismatch');
    }
    if (ack.replier_id !== config.receiverId || ack.requester_id !== config.senderId) {
        reasons.push('ack peer identifier mismatch');
    }
    if (Number(ack.sequence_number) !== Number(update.sequence_number)) {
        reasons.push('ack sequence mismatch');
    }
    if (now - Number(ack.timestamp) > Number(config.timestampFreshnessMs)) {
        reasons.push('ack timestamp is stale');
    }
    if (Number(ack.timestamp) - now > Number(config.maxFutureSkewMs)) {
        reasons.push('ack timestamp is too far in future');
    }
    const expectedDecisionHash = sha256Hex([
        update.new_state_hash,
        ack.accepted === true ? 'ACCEPT' : 'REJECT',
        reason || ''
    ].join('|'));
    if (ack.decision_hash !== expectedDecisionHash) {
        reasons.push('ack decision_hash mismatch');
    }
    if (verifyObject(keys.receiverPublicKey, unsigned, ack.signature) !== true) {
        reasons.push('ack signature verification failed');
    }
    return {
        valid: reasons.length === 0,
        reason: reasons.join('; ')
    };
}

function elapsedMs(startNs, endNs) {
    return Number(endNs - startNs) / 1e6;
}

function roundMs(value) {
    if (value == undefined || Number.isFinite(value) !== true) {
        return null;
    }
    return Math.round(value * 1000000) / 1000000;
}

module.exports = {
    BATCH_STATES,
    EXPECTED_PAYLOAD_BYTES,
    GENESIS_STATE_HASH,
    applyAcceptedUpdate,
    batchRecordHash,
    buildC37118Payload,
    canonicalBatchRecord,
    configFromMetadata,
    createAcknowledgmentBatchRecord,
    createAck,
    createInitialState,
    createLedgerRecord,
    createStateUpdate,
    createTransactionBatchRecord,
    elapsedMs,
    findFirstHashMismatch,
    findFirstLedgerMismatch,
    ledgerHash,
    ledgerRecordHash,
    locateMerkleMismatch,
    loadKeys,
    merkleRoot,
    roundMs,
    sha256Hex,
    stableStringify,
    storageRecord,
    storageRecordBytes,
    updateLedgerHash,
    validateStateUpdate,
    validateStateUpdateStateless,
    verifyTransactionSignature,
    verifyAck
};
