var events = require('events');
const { sha256Hex } = require('../signature/secp256k1');
const { signaturePayloadValue } = require('../payload_codec');
/**
 * @brief Judge
 *
 * 
 */

class Judge{
    constructor(metadatahash,machineIDS,rules,Judge_main_evenEmitter,myID ,transaction_creator,metadataFile_log,Signature_Validator,create_public_key){
        this.machineIDS=machineIDS
        this.MetadataHash=metadatahash
        this.Judge_main_evenEmitter=Judge_main_evenEmitter
        this.Judge_evenEmitter= new events.EventEmitter()
        this.events()
        this.rules= rules
        this.myID=myID           
        this.transaction_creator=transaction_creator
        this.metadataFile_log=metadataFile_log // log containing metadata infos of all machines
        this.Signature_Validator_class=Signature_Validator   //signature validator class
        this.create_public_key_function=create_public_key    //function to create prublic key
        this.myfilehash //filehash created after calling the judge 
        this.fileHashesByEndId = new Map()
        this.auditorFilesByEndId = new Map()
        this.metadataById = new Map()
        this.signatureValidatorsById = new Map()
        this.repliers_filehashes=[] //array to collect the repliers fileshashes in
        this.repliersFilehashesByEndId = new Map()
        this.auditor_file
        this.summary_file
    }
    get_filehash_packet(endId){
        if(endId != undefined){
            return this.fileHashesByEndId.get(endId)
        }
        if(this.myfilehash == undefined){
            return undefined
        }
        return {
            fileHash: this.myfilehash,
            endId,
            auditorFile: endId != undefined ? this.auditorFilesByEndId.get(endId) : this.auditor_file
        }
    }
    collect_filehashes(replier_filehash, numberofrepliers, endId){ //wil be executed only in the requester side to collect fileshes and save them in the array
        if(endId != undefined){
            const hashes = this.repliersFilehashesByEndId.get(endId) ?? []
            hashes.push(replier_filehash)
            if(hashes.length == numberofrepliers){
                this.Judge_main_evenEmitter.emit('JUDGE_FilehashCollectISdone', {hashes, endId})
                this.repliersFilehashesByEndId.delete(endId)
            }else{
                this.repliersFilehashesByEndId.set(endId, hashes)
            }
            return
        }
        this.repliers_filehashes.push(replier_filehash)
        if(this.repliers_filehashes.length == numberofrepliers){
           // false && console.log(this.repliers_filehashes)
             this.Judge_main_evenEmitter.emit('JUDGE_FilehashCollectISdone',this.repliers_filehashes)
             this.repliers_filehashes=[] //re-intialisation
        }

    }
    validate_sig_ACK(ACK_array,transacion_array){ // applie signature validator on the ACK message 
        var ACK_result_array=[]
        var ACK_log_errors=[]
        var transaction_hashes = this.create_transaction_hash_lookup(transacion_array)
        ACK_array.forEach(element => {
            try{
                var sig_val= this.signature_validator_for(element.Replier)
                let TransactionHash = element.TransactionHash == undefined ? transaction_hashes.get(this.transaction_lookup_key(element.Timestamp, element.Requester)) : element.TransactionHash
                if(element.TransactionHash == undefined && TransactionHash == undefined){
                    TransactionHash = this.transactionHash_creator(element,transacion_array)
                }
                if(TransactionHash == undefined){
                    this.TRUE_PUSH(ACK_result_array,false,element,ACK_log_errors)
                    return
                }
                var ACK_result= sig_val.validateSignature(element , 'JudgeACK',TransactionHash)
                this.TRUE_PUSH(ACK_result_array,ACK_result,element,ACK_log_errors) //if true push in ACK_result_array otherwise in errors array 
            }catch(error){
                this.TRUE_PUSH(ACK_result_array,false,element,ACK_log_errors)
            }
                
        });
        return [ACK_result_array,ACK_log_errors]

    }
    signature_validator_for(actorId){
        if(this.signatureValidatorsById.has(actorId) === true){
            return this.signatureValidatorsById.get(actorId)
        }
        var corresponding_dataActor = this.metadata_for(actorId)
        var dataActor_publickey = this.create_public_key_function(corresponding_dataActor.PublicKey)
        var sig_val= new this.Signature_Validator_class(dataActor_publickey)
        this.signatureValidatorsById.set(actorId, sig_val)
        return sig_val
    }
    metadata_for(actorId){
        if(this.metadataById.size === 0){
            this.metadataFile_log.forEach((dataActor) => {
                this.metadataById.set(dataActor.ID, dataActor)
            })
        }
        return this.metadataById.get(actorId)
    }
    create_transaction_hash_lookup(transacion_array){
        var transaction_hashes = new Map()
        transacion_array.forEach((transaction) => {
            const key = this.transaction_lookup_key(transaction.Timestamp, transaction.Requester)
            if(transaction_hashes.has(key) === false){
                transaction_hashes.set(key, this.transactionHash_from_transaction(transaction))
            }
        })
        return transaction_hashes
    }
    transaction_lookup_key(timestamp, requester){
        return `${typeof timestamp}:${String(timestamp)}|${typeof requester}:${String(requester)}`
    }
    transactionHash_from_transaction(corresponding_transaction){
        let build_string =  corresponding_transaction.Requester+corresponding_transaction.Timestamp+signaturePayloadValue(corresponding_transaction)
        let transactionhash = sha256Hex(build_string);
        return transactionhash
    }
    transactionHash_creator(ack, transacion_array){
        let corresponding_transaction = transacion_array.find(
            (transacion_array) => transacion_array.Timestamp === ack.Timestamp && transacion_array.Requester === ack.Requester
          );
        return this.transactionHash_from_transaction(corresponding_transaction)

    }
    validate_sig_transacions(transacion_array){ // applie signature validator on the transaction message 
        var trans_log_errors=[]
        var trans_result_array=[]
        transacion_array.forEach(element => {
                var sig_val= this.signature_validator_for(element.Requester)
                var trans_result= sig_val.validateSignature(element , 'JudgeTransaction',this.MetadataHash)
                this.TRUE_PUSH(trans_result_array,trans_result,element,trans_log_errors)//if true push in trans_result_array otherwise in errors array 
            });
        return [trans_result_array,trans_log_errors]
    }    
    TRUE_PUSH(array,result,element,errors_array){ //help function 
        if(result == true){array.push(element)}
        else if(result== false){errors_array.push(element)}

    }    
    split_array(file_content){ // split filedata into transactions and ACKs
        var transactions_array=[];var ACK_array=[]
        file_content.forEach(element => {
            if(element.Replier == undefined){
                transactions_array.push(element)
            }else{ACK_array.push(element)}
        });
        
        return [transactions_array,ACK_array]
    }
    APRIORI_RULES(fileArray, options = {}){
        var array_result=[]
        var Timestamp_errors_array=[]
        fileArray.forEach(line => {
            var result = this.rules.message_rules(line, options)
            this.TRUE_PUSH(array_result,result,line,Timestamp_errors_array)
        });
        return [array_result,Timestamp_errors_array]
    }
    applie_APRIORI_RULES(fileArray, options = {}, title = 'Timestamp_errors: '){
        var [array_result,Timestamp_errors_array]= this.APRIORI_RULES(fileArray, options)
        this.append_errors_to_File( Timestamp_errors_array,title)
        return array_result
    }
    applie_APOSTERIORI_HardRules(masterFileContent){
        let masterFileContent_ordered = this.rules.applieCorrectOrderRule(masterFileContent);// order the transactions based on the timestamp
        let masterFileContent_after_delete = this.rules.applieDeleteRepeated_msgs(masterFileContent_ordered);// delete the repeated transactions
        return masterFileContent_after_delete
    }
    
    append_errors_to_File( array,title){ // append errors to the summaryfile
        if(array.length != 0){
            let data= array.map(item => JSON.stringify(item)).join('\n');
            // one append, so a report arriving from another machine cannot land inside this section
            this.summary_file.append_to_file('\n'+title+'\n\n'+data)}
    }


    events(){
        this.Judge_evenEmitter.on('StandardDevExamDone',([ordered_array,eventEmitter])=>{
            eventEmitter.emit('start_Writing',(ordered_array))

        })
    }
}

module.exports= Judge
