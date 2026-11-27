const secp256k1 = require('./signature/secp256k1');
const {
    copyPayloadFieldsFromMessage,
    signaturePayloadValue,
} = require('./payload_codec');
const { elapsedMs, nowNs, recordMetric } = require('./metrics_recorder');
const { placeholderSignature, signaturesDisabled } = require('./signature_mode');

/**
 * @brief create_Replie
 *
 * This class creates a Replie object and append
 * 
 *
 * @param trans: the transaction coming from the server
 * @param replier_key: key needed to create the signature
 * 
 * @return replie
 */

class create_Replie{
    constructor( replier_key,replier_ID){
        this.replier_key=replier_key
        this.replier_ID=replier_ID
    }
    transaction_hash(trans ){ // create the transactionHash 
        let build_string =  trans.Requester+ trans.Timestamp+signaturePayloadValue(trans) 
        let transactionhash = secp256k1.sha256Hex(build_string);
        /* false && console.log('[ACK][transaction_hash] requester=',trans.Requester,' timestamp=',trans.Timestamp,' hash=',transactionhash) */
        return transactionhash
    }
    Replie(trans,Requesters_log){ // build the ACK
          const metricStartNs = nowNs()
          let transactionhash = this.transaction_hash(trans)
          /* false && console.log('[ACK][Replie] replier=',this.replier_ID,' requester=',trans.Requester,' nodes=',Requesters_log.length + 1,' dataLen=',trans.Data != undefined ? String(trans.Data).length : 0) */
           
           let replie_object
           if(Requesters_log.length > 1){// more than two actors (Requesters_log does not include the current machine.)
            replie_object = {
                Requester:  trans.Requester,//the one that is gonna recieve this message
                Replier:  this.replier_ID, //the one that is gonna send this message
                Timestamp: trans.Timestamp,
                ...copyPayloadFieldsFromMessage(trans),
                TransactionHash : transactionhash, // for the case of 3 or more actors
                Signature: ''
            };
            if (signaturesDisabled() === true) {
                replie_object.Signature = placeholderSignature()
            } else {
                let signature = secp256k1.sign(
                    (
                        this.replier_ID +
                        trans.Timestamp +
                        signaturePayloadValue(replie_object) +
                        transactionhash
                    ),
                    this.replier_key
                );
                replie_object.Signature = signature.toString('base64')
            }
            /* false && console.log('[ACK][Replie] created ACK with Data and TransactionHash') */

           }else{ // for the case of 2
            replie_object = {
                Requester:  trans.Requester,//the one that is gonna recieve this message
                Replier:  this.replier_ID, //the one that is gonna send this message
                Timestamp: trans.Timestamp,
                Signature: ''
            };
            if (signaturesDisabled() === true) {
                replie_object.Signature = placeholderSignature()
            } else {
                let signature = secp256k1.sign(( this.replier_ID+ trans.Timestamp + transactionhash), this.replier_key);
                replie_object.Signature = signature.toString('base64')
            }
            /* false && console.log('[ACK][Replie] created ACK without Data (2-node mode)') */
           }
           
           let replie = JSON.stringify(replie_object)
           recordMetric('ack_creation_ms', elapsedMs(metricStartNs), {
                actor: this.replier_ID,
                requester: trans.Requester,
                timestamp: trans.Timestamp,
                ackBytes: Buffer.byteLength(replie)
           })
           return [replie,transactionhash,replie_object]

    }

    
}

module.exports = create_Replie
