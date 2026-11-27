const secp256k1 = require('./signature/secp256k1');
const {
    serializePayloadForMessage,
    signaturePayloadValue,
} = require('./payload_codec');
const { elapsedMs, nowNs, recordMetric } = require('./metrics_recorder');
const { placeholderSignature, signaturesDisabled } = require('./signature_mode');




class createTransaction {
    constructor(senderID,sender_privatekey,metadataHash,sender_publickey){
        this.senderID=senderID
        this.senderkey=sender_privatekey
        this.sender_publickey=sender_publickey
        this.metadataHash=metadataHash
    }
    transaction(time,data){ // create the transaction
        const metricStartNs = nowNs();
       // let time = (process.hrtime()[0] * 1e3) + (process.hrtime()[1] / 1e6) // current timestamp to avoid having the same timestamp 
        /* false && console.log('[TX][transaction] sender=',this.senderID,' timestamp=',time,' dataLen=',String(data).length); */ 
        const payload_fields = serializePayloadForMessage(data)
        let transaction_object = {
            Requester: this.senderID,
            Timestamp: time.toString(),
            ...payload_fields,
            Signature: ''
            }
        if (signaturesDisabled() === true) {
            transaction_object.Signature = placeholderSignature()
        } else {
            let signature = secp256k1.sign(
                (
                    this.senderID +
                    time.toString() +
                    signaturePayloadValue(transaction_object) +
                    this.metadataHash
                ),
                this.senderkey
            );
            transaction_object.Signature = signature.toString('base64')
        }
        let transaction = JSON.stringify(transaction_object);
        recordMetric('transaction_creation_ms', elapsedMs(metricStartNs), {
            actor: this.senderID,
            timestamp: time.toString(),
            transactionBytes: Buffer.byteLength(transaction)
        });

        return (transaction);
    }
    transaction_hash(transaction ){ // create the transactionHash 
        let build_string =  transaction.Requester+transaction.Timestamp+signaturePayloadValue(transaction)
        let transactionhash = secp256k1.sha256Hex(build_string);
        /* false && console.log('[TX][transaction_hash] requester=',transaction.Requester,' timestamp=',transaction.Timestamp,' hash=',transactionhash); */ 
        return transactionhash
    }
    

        

    
}
module.exports=createTransaction
