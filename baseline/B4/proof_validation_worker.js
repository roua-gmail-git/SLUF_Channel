'use strict';

const workerThreads = require('worker_threads');
const {
    configFromMetadata,
    elapsedMs,
    loadKeys,
    loadZkContext,
    roundMs,
    validateDigitalStateUpdate,
    verifyProofForUpdate
} = require('./state_channel');

const parentPort = workerThreads.parentPort;
const workerData = workerThreads.workerData || JSON.parse(process.env.WORKER_TASK_DATA || '{}');
const transport = parentPort == undefined
    ? {
        on: (_eventName, handler) => process.on('message', handler),
        postMessage: (message) => process.send(message)
    }
    : parentPort;

const metadata = workerData.metadata;
const config = configFromMetadata(metadata);
const keys = loadKeys(workerData.keysDir);
const zkContext = loadZkContext({ role: 'verifier' });

transport.on('message', (message) => {
    (async () => {
        const update = message.payload.update;
        const state = message.payload.state;
        const digitalStartNs = process.hrtime.bigint();
        const digital = validateDigitalStateUpdate(update, state, config, keys);
        const digitalDurationMs = roundMs(elapsedMs(digitalStartNs, process.hrtime.bigint()));

        let proof;
        try {
            proof = await verifyProofForUpdate(
                update,
                state,
                config,
                zkContext,
                digital,
                update.proof,
                update.publicSignals
            );
        } catch (error) {
            proof = {
                valid: false,
                parsed: digital.parsed,
                reason: `proof verification failed: ${error.message}`,
                proofVerificationMs: null
            };
        }

        const accepted = digital.valid === true && proof.valid === true;
        transport.postMessage({
            id: message.id,
            ok: true,
            result: {
                valid: accepted,
                digitalValid: digital.valid,
                proofValid: proof.valid,
                reason: accepted === true ? '' : (proof.reason || digital.reason || 'B4 proof validation failed'),
                parsed: proof.parsed,
                digitalDurationMs,
                proofVerificationDurationMs: roundMs(proof.proofVerificationMs)
            }
        });
    })().catch((error) => {
        transport.postMessage({
            id: message.id,
            ok: false,
            error: error.message
        });
    });
});
