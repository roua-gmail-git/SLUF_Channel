const { parentPort, workerData } = require('worker_threads');
const { sha256Hex } = require('../../signature/secp256k1');
const Rules = require('../../Rules/Rules');
const Signature_Validator = require('../../signature_validator');
const {
    decodeMessagePayload,
    normalizeLocalPayload,
    signaturePayloadValue,
} = require('../../payload_codec');
const { extract_transaction } = require('./event_utils');
const { signaturesDisabled } = require('../../signature_mode');

const rules = new Rules(workerData.streaming, {
    SoftRules: workerData.softRulesConfig
});

function transaction_hash(transaction){
    const build_string =
        transaction.Requester + transaction.Timestamp + signaturePayloadValue(transaction)
    return sha256Hex(build_string)
}

const replier_signature_validators = new Map();

for (const [replier_id, replier_public_key_hex] of Object.entries(workerData.replierPublicKeysById ?? {})) {
    const replier_public_key = Buffer.from(replier_public_key_hex, 'hex');
    replier_signature_validators.set(replier_id, new Signature_Validator(replier_public_key));
}

function decode_ack_object(remote_id, raw_data){
    return typeof raw_data === 'string'
        ? JSON.parse(raw_data)
        : raw_data
}

parentPort.on('message', (message) => {
    if (message == undefined || typeof message !== 'object') {
        return;
    }

    try{
        if (message.type === 'decode_ack') {
            const ack_object = decode_ack_object(message.payload.remoteId, message.payload.rawData);
            parentPort.postMessage({
                id: message.id,
                ok: true,
                result: {
                    ackObject: ack_object,
                    ackString: JSON.stringify(ack_object)
                }
            });
            return;
        }

        if (message.type === 'validate_ack') {
            const ack_object = decode_ack_object(message.payload.remoteId, message.payload.rawData);
            const corresponding_replier_validator = replier_signature_validators.get(ack_object.Replier);
            if (corresponding_replier_validator == undefined && signaturesDisabled() !== true) {
                parentPort.postMessage({
                    id: message.id,
                    ok: true,
                    result: { ignored: true }
                });
                return;
            }

            const ack_string = JSON.stringify(ack_object);
            const ack_rules_ok = rules.message_rules(ack_object);
            const ack_signature_ok = signaturesDisabled() === true
                ? true
                : corresponding_replier_validator.validateSignature(
                    ack_object,
                    'ACK Replier',
                    ack_object.TransactionHash
                );

            parentPort.postMessage({
                id: message.id,
                ok: true,
                result: {
                    ignored: false,
                    ackObject: ack_object,
                    ackString: ack_string,
                    ackRulesOk: ack_rules_ok,
                    ackSignatureOk: ack_signature_ok
                }
            });
            return;
        }

        if (message.type !== 'process_ack') {
            throw new Error(`Unsupported worker task type: ${message.type}`);
        }

        const ack_object =
            typeof message.payload.recieved_data === 'string'
                ? JSON.parse(message.payload.recieved_data)
                : message.payload.recieved_data;
        const transaction_context = message.payload.transaction ?? {};
        const payload_for_localactor =
            workerData.requestersCount > 1
                ? (
                    ack_object.Data != undefined
                        ? decodeMessagePayload(ack_object)
                        : normalizeLocalPayload(transaction_context.payloadForLocalActor)
                )
                : normalizeLocalPayload(transaction_context.payloadForLocalActor);
        if (payload_for_localactor == undefined) {
            parentPort.postMessage({
                id: message.id,
                ok: true,
                result: { ignored: true }
            });
            return;
        }

        const corresponding_replier_validator = replier_signature_validators.get(ack_object.Replier);
        if (corresponding_replier_validator == undefined && signaturesDisabled() !== true) {
            parentPort.postMessage({
                id: message.id,
                ok: true,
                result: { ignored: true }
            });
            return;
        }

        let tx_hash = transaction_context.transactionHash;
        if (tx_hash == undefined && ack_object.TransactionHash != undefined) {
            tx_hash = ack_object.TransactionHash;
        }
        if (tx_hash == undefined) {
            const parsed_transaction = extract_transaction(transaction_context.transaction, {throwOnFailure: true});
            tx_hash = transaction_hash(parsed_transaction);
        }
        const ack_string = JSON.stringify(ack_object);
        const ack_rules_ok = transaction_context.transactionRulesOk === false
            ? false
            : rules.message_rules(ack_object);
        const ack_signature_ok = signaturesDisabled() === true
            ? true
            : corresponding_replier_validator.validateSignature(
                ack_object,
                'ACK',
                tx_hash
            );

        parentPort.postMessage({
            id: message.id,
            ok: true,
            result: {
                ignored: false,
                payloadForLocalActor: payload_for_localactor,
                transactionHash: tx_hash,
                ackString: ack_string,
                ackRulesOk: ack_rules_ok,
                ackSignatureOk: ack_signature_ok
            }
        });
    }catch(error){
        parentPort.postMessage({
            id: message.id,
            ok: false,
            error: error.message
        });
    }
});
