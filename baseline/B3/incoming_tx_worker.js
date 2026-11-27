'use strict';

const { parentPort, workerData } = require('worker_threads');
const {
    configFromMetadata,
    elapsedMs,
    loadKeys,
    roundMs,
    validateStateUpdateStateless
} = require('./state_channel');

const metadata = workerData.metadata;
const config = configFromMetadata(metadata);
const keys = loadKeys(workerData.keysDir);

parentPort.on('message', (message) => {
    const startNs = process.hrtime.bigint();
    try {
        const validation = validateStateUpdateStateless(message.payload.update, config, keys);
        parentPort.postMessage({
            id: message.id,
            ok: true,
            result: {
                valid: validation.valid,
                reason: validation.reason,
                payloadSha256: validation.payloadSha256,
                durationMs: roundMs(elapsedMs(startNs, process.hrtime.bigint()))
            }
        });
    } catch (error) {
        parentPort.postMessage({
            id: message.id,
            ok: false,
            error: error.message
        });
    }
});
