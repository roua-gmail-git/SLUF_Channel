'use strict';

const { parentPort, workerData } = require('worker_threads');
const {
    configFromMetadata,
    createAck,
    elapsedMs,
    loadKeys,
    roundMs
} = require('./state_channel');

const metadata = workerData.metadata;
const config = configFromMetadata(metadata);
const keys = loadKeys(workerData.keysDir);

parentPort.on('message', (message) => {
    const startNs = process.hrtime.bigint();
    try {
        const ack = createAck(
            config,
            keys,
            message.payload.update,
            message.payload.accepted === true,
            message.payload.reason || ''
        );
        parentPort.postMessage({
            id: message.id,
            ok: true,
            result: {
                ack,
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
