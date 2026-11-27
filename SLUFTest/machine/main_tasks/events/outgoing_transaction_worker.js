const createTransaction = require('../../transaction_creator');
const { parentPort, workerData } = require('worker_threads');
const { extractPayload, extractPayloadSource } = require('../../payload_codec');
const Rules = require('../../Rules/Rules');

function build_transaction_wrapper(transaction_string, data_source){
    const wrapper = {
        transaction: JSON.parse(transaction_string)
    }
    if(typeof data_source === 'string' && data_source.length > 0){
        wrapper.DataSource = data_source
    }
    return JSON.stringify(wrapper)
}

const transaction_creator = new createTransaction(
    workerData.senderId,
    Buffer.from(workerData.senderPrivateKeyHex, 'hex'),
    workerData.metadataHash,
    null
);
const rules = new Rules(workerData.streaming, {
    SoftRules: workerData.softRulesConfig
});

parentPort.on('message', (message) => {
    if (message == undefined || typeof message !== 'object') {
        return;
    }
    try{
        if (message.type !== 'process_outgoing_transaction') {
            throw new Error(`Unsupported worker task type: ${message.type}`);
        }

        const data_source = extractPayloadSource(message.payload.data);
        const payload = extractPayload(message.payload.data);
        const timestamp = String(message.payload.timestamp ?? Date.now());
        const transaction = transaction_creator.transaction(timestamp, payload);
        const transaction_object = JSON.parse(transaction);
        const transaction_rules_ok = rules.message_rules(transaction_object);
        const wires = (message.payload.remoteIds ?? []).map((remote_id) => ({
            remoteId: remote_id,
            wireTransaction: build_transaction_wrapper(transaction, data_source)
        }));

        parentPort.postMessage({
            id: message.id,
            ok: true,
            result: {
                transaction,
                transactionRulesOk: transaction_rules_ok,
                wires,
                dataSource: data_source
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
