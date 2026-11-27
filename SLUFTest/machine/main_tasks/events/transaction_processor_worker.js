const { parentPort, workerData } = require('worker_threads');
const Rules = require('../../Rules/Rules');
const Signature_Validator = require('../../signature_validator');
const create_Replie = require('../../create_Replie');
const { decodeMessagePayload } = require('../../payload_codec');
const {
    extract_transaction,
    extract_wire_data_source,
    parse_wire_message,
} = require('./event_utils');
const { elapsedMs, nowNs, recordMetric } = require('../../metrics_recorder');
const { signaturesDisabled } = require('../../signature_mode');

const rules = new Rules(workerData.streaming, {
    SoftRules: workerData.softRulesConfig
});
const replie_creator = new create_Replie(
    Buffer.from(workerData.replierPrivateKeyHex, 'hex'),
    workerData.replierId
);
const requester_signature_validators = new Map();

for (const [requester_id, requester_public_key_hex] of Object.entries(workerData.requesterPublicKeysById ?? {})) {
    const requester_public_key = Buffer.from(requester_public_key_hex, 'hex');
    requester_signature_validators.set(requester_id, new Signature_Validator(requester_public_key));
}

parentPort.on('message', (message) => {
    if (message == undefined || typeof message !== 'object') {
        return;
    }

    let validationStartNs;
    try{
        if (message.type !== 'process_transaction') {
            throw new Error(`Unsupported worker task type: ${message.type}`);
        }

        validationStartNs = nowNs();
// console.log('[RECEIVER_RAW] Incoming message payload:', message.payload.data.substring(0, 300));
        let incoming_message = parse_wire_message(message.payload.data);
        let wire_data_source = extract_wire_data_source(incoming_message);
        const transaction = extract_transaction(incoming_message);
        if (transaction == undefined || typeof transaction !== 'object') {
            parentPort.postMessage({
                id: message.id,
                ok: true,
                result: { ignored: true }
            });
            return;
        }

        const requester_id = transaction.Requester;
        const requester_signature_validator = requester_signature_validators.get(requester_id);
        if (requester_signature_validator == undefined && signaturesDisabled() !== true) {
            parentPort.postMessage({
                id: message.id,
                ok: true,
                result: { ignored: true }
            });
            return;
        }

        const transaction_for_processing = Object.assign({}, transaction);
        const payload = decodeMessagePayload(transaction_for_processing);
        if (payload == undefined) {
            parentPort.postMessage({
                id: message.id,
                ok: true,
                result: { ignored: true }
            });
            return;
        }

        const transaction_rules_ok = rules.message_rules(transaction_for_processing);
        const transaction_signature_ok = signaturesDisabled() === true
            ? true
            : requester_signature_validator.validateSignature(
                transaction_for_processing,
                'Transaction',
                workerData.metadataHash
            );
        recordMetric('transaction_validation_ms', elapsedMs(validationStartNs), {
            actor: workerData.replierId,
            requester: requester_id,
            timestamp: transaction_for_processing.Timestamp,
            dataSource: wire_data_source,
            payloadBytes: Buffer.isBuffer(payload) === true
                ? payload.length
                : Buffer.byteLength(String(payload)),
            transactionRulesOk: transaction_rules_ok,
            transactionSignatureOk: transaction_signature_ok
        });

        if (
            workerData.replierId === (workerData.validatedTpsMachineId ?? 'machine1') &&
            transaction_rules_ok === true &&
            transaction_signature_ok === true
        ) {
            parentPort.postMessage({ type: 'validated_transaction_metric' });
        }

        const [ack_string, , ack_object] = replie_creator.Replie(transaction_for_processing, {
            length: workerData.requestersCount
        });
        const ack_rules_ok = transaction_rules_ok === true
            ? rules.message_rules(ack_object)
            : false;
        const ack_wire_payload = ack_string;
        const transaction_string = JSON.stringify(transaction_for_processing);

        parentPort.postMessage({
            id: message.id,
            ok: true,
            result: {
                ignored: false,
                requesterId: requester_id,
                transactionTimestamp: transaction_for_processing.Timestamp,
                dataSource: wire_data_source,
                payload,
                transactionString: transaction_string,
                transactionRulesOk: transaction_rules_ok,
                transactionSignatureOk: transaction_signature_ok,
                ackString: ack_string,
                ackRulesOk: ack_rules_ok,
                ackWirePayload: ack_wire_payload
            }
        });
    }catch(error){
        if (validationStartNs != undefined) {
            recordMetric('transaction_validation_error_ms', elapsedMs(validationStartNs), {
                actor: workerData.replierId,
                error: error.message
            });
        }
        parentPort.postMessage({
            id: message.id,
            ok: false,
            error: error.message
        });
    }
});
