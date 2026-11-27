'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const secp256k1 = require('../signature/secp256k1');

const GENESIS_STATE_HASH = '0'.repeat(64);
const DEFAULT_SESSION_ID = 'SLUF_BASELINE_SESSION';
const EXPECTED_PAYLOAD_BYTES = 128;
const PMU_SYNC_WORD = 0xaa01;
const C37118_ID_CODE = Number(process.env.C37118_ID_CODE) || 1;
const C37118_TIME_BASE = 0x01000000;
const STATUS_VALID_OFFSET = 14;
const TIME_SYNC_OFFSET = 15;
const SEQUENCE_OFFSET = 16;
const VOLTAGE_MILLI_PU_OFFSET = 20;
const ANGLE_MILLI_DEGREES_OFFSET = 24;
const FREQUENCY_MILLI_HZ_OFFSET = 28;
const ROCOF_MILLI_HZ_PER_SECOND_OFFSET = 32;
const STATUS_WORD_OFFSET = 36;
const BN128_SCALAR_FIELD = BigInt('21888242871839275222246405745257275088548364400416034343698204186575808495617');
const PMU_PUBLIC_SIGNAL_ORDER = [
    'V_k',
    'f_k',
    'rho_k',
    'V_prev',
    'f_prev',
    'V_min',
    'V_max',
    'f_min',
    'f_max',
    'rho_max',
    'DeltaV_max',
    'Deltaf_max'
];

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
        sessionId: process.env.B4_SESSION_ID || DEFAULT_SESSION_ID,
        senderId: metadata.DataActor2.ID,
        receiverId: metadata.DataActor1.ID,
        maxFrameAgeMs: Number(process.env.B4_MAX_FRAME_AGE_MS) || 86400000,
        physicalLimits: {
            voltageMilliPu: { min: 900, max: 1100, maxJump: 150 },
            frequencyMilliHz: { min: 49500, max: 50500, maxJump: 500 },
            rocofMilliHzPerSecond: { min: -2000, max: 2000 }
        }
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

function deterministicByte(seed) {
    const value = (seed * 1103515245 + 12345) & 0x7fffffff;
    return value & 0xff;
}

function scaledInt32(value, scale) {
    return Math.round(value * scale);
}

function measurementForSequence(sequence, intervalMs) {
    const elapsedSeconds = sequence * (intervalMs / 1000);
    return {
        voltageMilliPu: Math.round(1010 + 15 * Math.sin(elapsedSeconds / 8)),
        frequencyMilliHz: Math.round(50000 + 30 * Math.sin(elapsedSeconds / 6)),
        rocofMilliHzPerSecond: scaledInt32(0.005 * Math.cos(elapsedSeconds / 6), 1000),
        angleMilliDegrees: scaledInt32(-3.4 + 1.5 * Math.sin(elapsedSeconds / 11), 1000)
    };
}

function writeC37118MeasurementPayload(frame, sequence, intervalMs) {
    const measurement = measurementForSequence(sequence, intervalMs);

    frame.writeUInt8(1, STATUS_VALID_OFFSET);
    frame.writeUInt8(1, TIME_SYNC_OFFSET);
    frame.writeUInt32BE(sequence >>> 0, SEQUENCE_OFFSET);
    frame.writeInt32BE(measurement.voltageMilliPu, VOLTAGE_MILLI_PU_OFFSET);
    frame.writeInt32BE(measurement.angleMilliDegrees, ANGLE_MILLI_DEGREES_OFFSET);
    frame.writeInt32BE(measurement.frequencyMilliHz, FREQUENCY_MILLI_HZ_OFFSET);
    frame.writeInt32BE(measurement.rocofMilliHzPerSecond, ROCOF_MILLI_HZ_PER_SECOND_OFFSET);
    frame.writeUInt16BE(0, STATUS_WORD_OFFSET);
}

function buildC37118ProofPayload(sequence, options = {}) {
    const payloadBytes = Number(options.payloadBytes) || EXPECTED_PAYLOAD_BYTES;
    const intervalMs = Number(options.intervalMs) || 20;
    if (payloadBytes !== EXPECTED_PAYLOAD_BYTES) {
        throw new Error(`B4 proof PMU payload must be ${EXPECTED_PAYLOAD_BYTES} bytes`);
    }

    const payload = Buffer.alloc(payloadBytes);
    const nowMs = Date.now();
    const soc = Math.floor(nowMs / 1000) >>> 0;
    const millis = nowMs % 1000;
    const fracsec = Math.floor((millis * 0x00ffffff) / 1000) >>> 0;

    payload.writeUInt16BE(PMU_SYNC_WORD, 0);
    payload.writeUInt16BE(payloadBytes, 2);
    payload.writeUInt16BE(C37118_ID_CODE, 4);
    payload.writeUInt32BE(soc, 6);
    payload.writeUInt32BE(fracsec, 10);
    for (let offset = STATUS_VALID_OFFSET; offset < payload.length - 2; offset += 1) {
        payload.writeUInt8(deterministicByte(sequence + offset + Date.now()), offset);
    }
    writeC37118MeasurementPayload(payload, sequence, intervalMs);
    payload.writeUInt16BE(crc16CcittFalse(payload.subarray(0, payload.length - 2)), payload.length - 2);
    return payload;
}

function buildCompactPmuPayload(sequence, options = {}) {
    return buildC37118ProofPayload(sequence, options);
}

function c37118TimestampMs(soc, fracsec) {
    const fraction = fracsec & 0x00ffffff;
    return (soc * 1000) + Math.floor((fraction * 1000) / C37118_TIME_BASE);
}

function parseC37118ProofPayload(payload) {
    const minimumPayloadBytes = ROCOF_MILLI_HZ_PER_SECOND_OFFSET + 4;
    if (Buffer.isBuffer(payload) !== true || payload.length < minimumPayloadBytes) {
        return { ok: false, reason: 'PMU payload is too short for B4 physical fields' };
    }
    const soc = payload.readUInt32BE(6);
    const fracsec = payload.readUInt32BE(10);
    return {
        ok: true,
        timestampMs: c37118TimestampMs(soc, fracsec),
        sequence: payload.readUInt32BE(SEQUENCE_OFFSET),
        voltageMilliPu: payload.readInt32BE(VOLTAGE_MILLI_PU_OFFSET),
        angleMilliDegrees: payload.readInt32BE(ANGLE_MILLI_DEGREES_OFFSET),
        frequencyMilliHz: payload.readInt32BE(FREQUENCY_MILLI_HZ_OFFSET),
        rocofMilliHzPerSecond: payload.readInt32BE(ROCOF_MILLI_HZ_PER_SECOND_OFFSET)
    };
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

function createStateUpdate(config, keys, sequence, payload, previousStateHash, options = {}) {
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
    if (options.proof != undefined) {
        unsigned.proof = options.proof;
    }
    if (options.publicSignals != undefined) {
        unsigned.publicSignals = options.publicSignals;
    }
    unsigned.new_state_hash = computeNewStateHash(unsigned);
    return Object.assign({}, unsigned, {
        signature: signObject(keys.senderPrivateKey, unsigned)
    });
}

function createInitialState() {
    return {
        latestStateHash: GENESIS_STATE_HASH,
        lastSequence: -1,
        previousPhysicalFrame: undefined
    };
}

function validateDigitalStateUpdate(update, state, config, keys) {
    const unsigned = withoutSignature(update);
    const reasons = [];
    const now = Date.now();
    const payload = Buffer.from(String(update.payload || ''), 'base64');
    const parsed = parseC37118ProofPayload(payload);

    if (update.session_id !== config.sessionId) reasons.push('session_id mismatch');
    if (update.sender_id !== config.senderId || update.receiver_id !== config.receiverId) {
        reasons.push('unregistered peer identifier');
    }
    if (verifyObject(keys.senderPublicKey, unsigned, update.signature) !== true) {
        reasons.push('signature verification failed');
    }
    if (update.previous_state_hash !== state.latestStateHash) reasons.push('previous_state_hash mismatch');
    if (computeNewStateHash(unsigned) !== update.new_state_hash) reasons.push('new_state_hash does not bind fields');
    if (parsed.ok !== true) {
        reasons.push(parsed.reason);
    } else if (Number.isFinite(config.maxFrameAgeMs) && now - parsed.timestampMs > config.maxFrameAgeMs) {
        reasons.push('PMU timestamp is too old');
    }

    return {
        valid: reasons.length === 0,
        reason: reasons.join('; '),
        payload,
        payloadSha256: sha256Hex(payload),
        parsed
    };
}

function applyAcceptedUpdate(state, update, parsedPhysicalFrame) {
    state.latestStateHash = update.new_state_hash;
    state.lastSequence = Number(update.sequence_number);
    state.previousPhysicalFrame = parsedPhysicalFrame;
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
    if (ack.session_id !== config.sessionId) reasons.push('ack session_id mismatch');
    if (ack.replier_id !== config.receiverId || ack.requester_id !== config.senderId) {
        reasons.push('ack peer identifier mismatch');
    }
    if (Number(ack.sequence_number) !== Number(update.sequence_number)) reasons.push('ack sequence mismatch');
    const expectedDecisionHash = sha256Hex([
        update.new_state_hash,
        ack.accepted === true ? 'ACCEPT' : 'REJECT',
        reason || ''
    ].join('|'));
    if (ack.decision_hash !== expectedDecisionHash) reasons.push('ack decision_hash mismatch');
    if (verifyObject(keys.receiverPublicKey, unsigned, ack.signature) !== true) {
        reasons.push('ack signature verification failed');
    }
    return {
        valid: reasons.length === 0,
        reason: reasons.join('; ')
    };
}

function normalizeFieldElement(value) {
    const raw = BigInt(value);
    return ((raw % BN128_SCALAR_FIELD) + BN128_SCALAR_FIELD) % BN128_SCALAR_FIELD;
}

function publicSignalsMatchInput(publicSignals, input) {
    if (Array.isArray(publicSignals) !== true || publicSignals.length !== PMU_PUBLIC_SIGNAL_ORDER.length) {
        return false;
    }
    for (let index = 0; index < PMU_PUBLIC_SIGNAL_ORDER.length; index += 1) {
        if (normalizeFieldElement(publicSignals[index]) !== normalizeFieldElement(input[PMU_PUBLIC_SIGNAL_ORDER[index]])) {
            return false;
        }
    }
    return true;
}

function signedAbsWitness(value) {
    const number = Number(value);
    return {
        abs: Math.abs(number),
        sign: number < 0 ? 1 : 0
    };
}

function loadZkContext(options = {}) {
    const role = options.role || process.env.B4_ZK_ROLE || 'both';
    const machineDir = options.machineDir || process.env.B4_ZK_MACHINE_DIR;
    const baseDir = machineDir == undefined ? __dirname : machineDir;
    const snarkjsPath = process.env.B4_SNARKJS_PATH || path.join(baseDir, 'node_modules', 'snarkjs');
    const wasmPath = process.env.B4_WASM_PATH || path.join(baseDir, 'zk', 'build', 'pmu_admissibility_js', 'pmu_admissibility.wasm');
    const zkeyPath = process.env.B4_ZKEY_PATH || path.join(baseDir, 'zk', 'keys', 'pmu_admissibility_final.zkey');
    const verificationKeyPath = process.env.B4_VERIFICATION_KEY_PATH || path.join(baseDir, 'zk', 'verification_key.json');
    const requiredFiles = [verificationKeyPath];
    if (role === 'prover' || role === 'both') {
        requiredFiles.push(wasmPath, zkeyPath);
    }
    for (const filePath of requiredFiles) {
        if (fs.existsSync(filePath) !== true) {
            throw new Error(`B4 proof artifact is missing: ${filePath}`);
        }
    }
    if (fs.existsSync(snarkjsPath) !== true) {
        throw new Error(`B4 snarkjs module is missing: ${snarkjsPath}`);
    }
    return {
        snarkjs: require(snarkjsPath),
        role,
        wasmPath,
        zkeyPath,
        verificationKeyPath,
        verificationKey: JSON.parse(fs.readFileSync(verificationKeyPath, 'utf8'))
    };
}

function proofInputForParsedFrame(parsed, state, config) {
    const previous = state.previousPhysicalFrame ?? parsed;
    const limits = config.physicalLimits;
    const rho = signedAbsWitness(parsed.rocofMilliHzPerSecond);
    const deltaV = signedAbsWitness(parsed.voltageMilliPu - previous.voltageMilliPu);
    const deltaf = signedAbsWitness(parsed.frequencyMilliHz - previous.frequencyMilliHz);
    return {
        V_k: parsed.voltageMilliPu,
        f_k: parsed.frequencyMilliHz,
        rho_k: parsed.rocofMilliHzPerSecond,
        V_prev: previous.voltageMilliPu,
        f_prev: previous.frequencyMilliHz,
        V_min: limits.voltageMilliPu.min,
        V_max: limits.voltageMilliPu.max,
        f_min: limits.frequencyMilliHz.min,
        f_max: limits.frequencyMilliHz.max,
        rho_max: Math.max(Math.abs(limits.rocofMilliHzPerSecond.min), Math.abs(limits.rocofMilliHzPerSecond.max)),
        DeltaV_max: limits.voltageMilliPu.maxJump,
        Deltaf_max: limits.frequencyMilliHz.maxJump,
        rho_abs: rho.abs,
        rho_sign: rho.sign,
        deltaV_abs: deltaV.abs,
        deltaV_sign: deltaV.sign,
        deltaf_abs: deltaf.abs,
        deltaf_sign: deltaf.sign
    };
}

function proofInputForUpdate(update, state, config) {
    const payload = Buffer.from(String(update.payload || ''), 'base64');
    const parsed = parseC37118ProofPayload(payload);
    if (parsed.ok !== true) {
        return {
            ok: false,
            parsed,
            reason: parsed.reason
        };
    }
    return {
        ok: true,
        parsed,
        input: proofInputForParsedFrame(parsed, state, config)
    };
}

async function generateProofForUpdate(update, state, config, zkContext) {
    const prepared = proofInputForUpdate(update, state, config);
    if (prepared.ok !== true) {
        return {
            valid: false,
            parsed: prepared.parsed,
            reason: prepared.reason
        };
    }

    const generationStart = performance.now();
    let proof;
    let publicSignals;
    try {
        const generated = await zkContext.snarkjs.groth16.fullProve(prepared.input, zkContext.wasmPath, zkContext.zkeyPath);
        proof = generated.proof;
        publicSignals = generated.publicSignals;
    } catch (error) {
        return {
            valid: false,
            parsed: prepared.parsed,
            reason: `proof generation failed: ${error.message}`,
            proofGenerationMs: performance.now() - generationStart
        };
    }
    const proofGenerationMs = performance.now() - generationStart;

    if (publicSignalsMatchInput(publicSignals, prepared.input) !== true) {
        return {
            valid: false,
            parsed: prepared.parsed,
            reason: 'proof public signals do not match PMU payload and configured limits',
            proofGenerationMs
        };
    }

    return {
        valid: true,
        parsed: prepared.parsed,
        proof,
        publicSignals,
        proofGenerationMs
    };
}

async function verifyProofForUpdate(update, state, config, zkContext, digitalResult, submittedProof, submittedPublicSignals) {
    if (digitalResult.valid !== true) {
        return {
            valid: false,
            parsed: digitalResult.parsed,
            reason: digitalResult.reason
        };
    }

    if (submittedProof == undefined || Array.isArray(submittedPublicSignals) !== true) {
        return {
            valid: false,
            parsed: digitalResult.parsed,
            reason: 'missing zk proof or public signals'
        };
    }

    const prepared = proofInputForUpdate(update, state, config);
    if (prepared.ok !== true) {
        return {
            valid: false,
            parsed: prepared.parsed,
            reason: prepared.reason
        };
    }

    if (publicSignalsMatchInput(submittedPublicSignals, prepared.input) !== true) {
        return {
            valid: false,
            parsed: prepared.parsed,
            reason: 'proof public signals do not match signed PMU payload and current verifier state'
        };
    }

    const verificationStart = performance.now();
    const verified = await zkContext.snarkjs.groth16.verify(zkContext.verificationKey, submittedPublicSignals, submittedProof);
    return {
        valid: verified === true,
        parsed: prepared.parsed,
        reason: verified === true ? '' : 'proof verification failed',
        proofVerificationMs: performance.now() - verificationStart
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
    EXPECTED_PAYLOAD_BYTES,
    GENESIS_STATE_HASH,
    applyAcceptedUpdate,
    buildC37118ProofPayload,
    buildCompactPmuPayload,
    configFromMetadata,
    createAck,
    createInitialState,
    createStateUpdate,
    elapsedMs,
    generateProofForUpdate,
    loadKeys,
    loadZkContext,
    parseC37118ProofPayload,
    proofInputForParsedFrame,
    roundMs,
    sha256Hex,
    stableStringify,
    validateDigitalStateUpdate,
    verifyProofForUpdate,
    verifyAck
};
