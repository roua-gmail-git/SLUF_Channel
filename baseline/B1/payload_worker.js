'use strict';

const { parentPort } = require('worker_threads');

const EXPECTED_PAYLOAD_BYTES = 128;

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

parentPort.on('message', (message) => {
    try {
        const envelope = JSON.parse(String(message.payload.body || ''));
        const payload = Buffer.from(String(envelope.payloadBase64 || ''), 'base64');
        const payloadIsValid = validateC37118Payload(payload);

        if (payload.length !== EXPECTED_PAYLOAD_BYTES || payloadIsValid !== true) {
            parentPort.postMessage({
                id: message.id,
                ok: true,
                result: {
                    statusCode: 400,
                    body: JSON.stringify({
                        type: 'ERROR',
                        sequence: envelope.sequence,
                        payloadBytes: payload.length,
                        expectedPayloadBytes: EXPECTED_PAYLOAD_BYTES,
                        c37118ChecksumOk: payloadIsValid
                    })
                }
            });
            return;
        }

        parentPort.postMessage({
            id: message.id,
            ok: true,
            result: {
                statusCode: 200,
                body: JSON.stringify({
                    type: 'ACK',
                    sequence: Number(envelope.sequence)
                })
            }
        });
    } catch (_error) {
        parentPort.postMessage({
            id: message.id,
            ok: true,
            result: {
                statusCode: 400,
                body: JSON.stringify({
                    type: 'ERROR',
                    error: 'invalid JSON payload'
                })
            }
        });
    }
});
