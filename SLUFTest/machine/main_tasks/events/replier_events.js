
const {continueTOappend,sendReq,sendReplierToReplier} = require('./help_functions');
const WorkerTaskClient = require('./worker_task_client');
const {
    create_end_flow_logger,
    extract_transaction,
    normalize_source_ip,
    parse_wire_message,
    public_keys_by_actor_id,
    write_back_to_local_actor,
} = require('./event_utils');
const { compareTimestamps } = require('../../timestamp_utils');
const { recordMetric } = require('../../metrics_recorder');

const log_end_flow = create_end_flow_logger('replier')
const VALIDATED_TPS_MACHINE_ID =
    process.env.MACHINE_QUGRIDS_VALIDATED_TPS_MACHINE_ID || 'machine1'
const VALIDATED_TPS_METRIC = 'machine1_validated_transactions_per_second'

function create_validated_transaction_throughput_recorder(machine_id){
    if(machine_id !== VALIDATED_TPS_MACHINE_ID){
        return () => {}
    }

    let validated_transactions_this_second = 0
    let throughput_timer

    return (message) => {
        if(message?.type !== 'validated_transaction_metric'){
            return
        }
        validated_transactions_this_second += 1
        if(throughput_timer == undefined){
            throughput_timer = setInterval(() => {
                recordMetric(VALIDATED_TPS_METRIC, validated_transactions_this_second)
                validated_transactions_this_second = 0
            }, 1000)
        }
    }
}

async function write_audit_line_summary(processFiles, SecondProcess, payload){
    if(payload?.summaryText == undefined || payload.summaryText === ''){
        return
    }

    const end_id = payload?.endId
    const summary_source_file =
        SecondProcess.get_master_file_by_end_id(end_id) ??
        {
            name: 'audit_line_summary_' + (end_id ?? Date.now()),
            endId: end_id
        }
    const summary_file = typeof processFiles.create_summaryFileFor === 'function'
        ? processFiles.create_summaryFileFor(summary_source_file)
        : undefined
    if(summary_file == undefined){
        return
    }

    summary_file.append_to_file(payload.summaryText + '\n')
    await summary_file.wait_for_flush()
    log_end_flow('audit line difference summary written', 'summaryFile=', summary_file.path, 'endId=', end_id)
}

async function exclude_audited_lines_from_next_file(processFiles, payload){
    const lines_to_exclude = Array.isArray(payload?.linesToExclude) ? payload.linesToExclude : []
    if(
        lines_to_exclude.length === 0 ||
        typeof processFiles.register_audit_line_exclusions !== 'function'
    ){
        return
    }

    log_end_flow('registering internally judged lines for local exclusion', 'lines=', lines_to_exclude.length, 'endId=', payload?.endId)
    await processFiles.register_audit_line_exclusions(lines_to_exclude)
}

function transaction_is_valid(result){
    return result?.transactionRulesOk === true && result?.transactionSignatureOk === true
}

function transaction_forward_key(result){
    return String(result?.requesterId ?? '') + ':' + String(result?.transactionTimestamp ?? '')
}

function machine_id_for_source_ip(Requesters_log, sourceIp){
    const normalized_source_ip = normalize_source_ip(sourceIp)
    if(normalized_source_ip == undefined){
        return undefined
    }
    return Requesters_log.find((requester) => requester.replierIP === normalized_source_ip)?.replier_name
}

function forward_transaction_to_other_machines(transaction_wire_data, Requesters_log, eventEmitter, requesterId, sourceMachineId){
    Requesters_log.forEach((requester) => {
        if(
            requester.replier_name === requesterId ||
            requester.replier_name === sourceMachineId
        ){
            return
        }
        requester.send_requests('transaction', transaction_wire_data, eventEmitter, {remoteId: requester.replier_name})
    })
}

function should_write_transaction_back_to_local_actor(configFile, result){
    const data_source = String(result?.dataSource ?? '').toUpperCase()
    const local_actor_input_index = Number(configFile?.LocalActorInputData_index)
    if(local_actor_input_index !== 2){
        return true
    }
    return data_source !== 'SMU'
}

function end_timestamp_from_control(end_control, fallback = Date.now()){
    const direct_timestamp = typeof end_control === 'object' ? end_control?.endTimestamp : undefined
    if(direct_timestamp != undefined){
        return String(direct_timestamp)
    }
    const end_id = typeof end_control === 'object' ? end_control?.endId : undefined
    const end_id_parts = String(end_id ?? '').split(':')
    const end_timestamp = end_id_parts.length > 1 ? end_id_parts[end_id_parts.length - 1] : undefined
    return end_timestamp != undefined && end_timestamp !== '' ? String(end_timestamp) : String(fallback)
}

function ensure_post_end_router(processFiles){
    if(processFiles.post_end_router != undefined){
        return processFiles.post_end_router
    }

    const router = {
        closingFiles: [],
        add(endTimestamp, file){
            if(file == undefined || endTimestamp == undefined){
                return
            }
            this.closingFiles.push({
                endTimestamp: String(endTimestamp),
                file
            })
        },
        remove(file){
            this.closingFiles = this.closingFiles.filter((entry) => entry.file !== file)
        },
        fileForTimestamp(timestamp){
            if(timestamp == undefined || this.closingFiles.length === 0){
                return undefined
            }
            const timestamp_string = String(timestamp)
            return this.closingFiles.find((entry) => {
                return compareTimestamps(timestamp_string, entry.endTimestamp) <= 0
            })?.file
        }
    }

    processFiles.post_end_router = router
    return router
}

function transaction_timestamp_from_wire_data(wireData){
    try{
        const message = parse_wire_message(wireData)
        const transaction = extract_transaction(message)
        return transaction?.Timestamp
    }catch(error){
        return undefined
    }
}

function ack_timestamp_from_wire_data(wireData){
    try{
        const ack = typeof wireData === 'string' ? JSON.parse(wireData) : wireData
        return ack?.Timestamp
    }catch(error){
        return undefined
    }
}

function target_file_for_timestamp(processFiles, timestamp){
    const routed_file = ensure_post_end_router(processFiles).fileForTimestamp(timestamp)
    return routed_file ?? processFiles.masterfile_under_modifications
}

function handling_replier_events(configFile,https_replier,replier_eventEmitter,Replie_creator,Requesters_log,processFiles,Rules_object,Signature_Validator,metadata_hash,LocalActorConnection){ // event when a transaction data comes 
    const requester_public_keys_by_id = public_keys_by_actor_id(Requesters_log);
    const forwarded_transactions = new Set()
    const record_validated_transaction_throughput =
        create_validated_transaction_throughput_recorder(Replie_creator.replier_ID)
    const transaction_processor = new WorkerTaskClient('transaction_processor_worker.js', {
        streaming: configFile.streaming,
        softRulesConfig: configFile.SoftRules ?? configFile.softRules ?? configFile.MessageSoftRules ?? configFile.messageSoftRules,
        metadataHash: metadata_hash,
        replierId: Replie_creator.replier_ID,
        replierPrivateKeyHex: Replie_creator.replier_key.toString('hex'),
        requesterPublicKeysById: requester_public_keys_by_id,
        requestersCount: Requesters_log.length,
        validatedTpsMachineId: VALIDATED_TPS_MACHINE_ID
    }, {
        poolSize: WorkerTaskClient.resolvePoolSize('MACHINE_QUGRIDS_INCOMING_TX_WORKERS'),
        ordered: false,
        onMessage: record_validated_transaction_throughput
    });

    replier_eventEmitter.on('transaction_data',([data, sourceMeta])=>{
// console.log('[RECEIVER_EVENT] transaction_data received, raw length:', typeof data === 'string' ? data.length : 'non-string', 'preview:', typeof data === 'string' ? data.substring(0, 200) : 'N/A');
        const transaction_wire_data = data
        if(transaction_wire_data == undefined){
            return
        }
        const target_file = target_file_for_timestamp(
            processFiles,
            transaction_timestamp_from_wire_data(transaction_wire_data)
        )
        const release_file_operation =
            target_file != undefined && typeof target_file.begin_pending_operation === 'function'
                ? target_file.begin_pending_operation()
                : () => {}
        transaction_processor.run('process_transaction', {
            data: transaction_wire_data
        })
            .then((result) => {
                if(result == undefined || result.ignored === true){
                    return
                }
                const requester_DataActor= Requesters_log.find(item => item.replier_name === result.requesterId)
                if(requester_DataActor == undefined){
                    return
                }
                if(transaction_is_valid(result)){
                    const forward_key = transaction_forward_key(result)
                    if(forwarded_transactions.has(forward_key) === false){
                        forwarded_transactions.add(forward_key)
                        forward_transaction_to_other_machines(
                            transaction_wire_data,
                            Requesters_log,
                            replier_eventEmitter,
                            result.requesterId,
                            machine_id_for_source_ip(Requesters_log, sourceMeta?.sourceIp)
                        )
                    }
                    requester_DataActor.send_requests('ACK',result.ackWirePayload,replier_eventEmitter,{remoteId: requester_DataActor.replier_name})
                    if(should_write_transaction_back_to_local_actor(configFile, result)){
                        write_back_to_local_actor(LocalActorConnection.localsocket,result.payload)
                    }
                }
                continueTOappend(
                    result.transactionRulesOk,
                    result.transactionString,
                    result.transactionSignatureOk,
                    target_file,
                    'Transaction: '
                )
                continueTOappend(result.ackRulesOk,result.ackString,true,target_file,'ACK: ')
                sendReplierToReplier(result.ackString, Requesters_log,'ReplierTOreplier_ACK',replier_eventEmitter,result.requesterId)
            })
            .catch((error) => {
                console.error('transaction processor worker error:', error.message)
            })
            .finally(() => {
                release_file_operation()
            })
    })
    
}
function handling_replierTOreplier_events(Requesters_log,replier_eventEmitter,Rules_object,processFiles,Signature_Validator){ //event when a message comes from another replier (Not the requester) ==> in case of 3 or more actors 
    const replier_public_keys_by_id = public_keys_by_actor_id(Requesters_log);
    const ack_validator = new WorkerTaskClient('ack_processor_worker.js', {
        streaming: Rules_object.streaming,
        softRulesConfig: Rules_object.softRulesConfig,
        requestersCount: Requesters_log.length,
        replierPublicKeysById: replier_public_keys_by_id
    }, {
        poolSize: WorkerTaskClient.resolvePoolSize('MACHINE_QUGRIDS_ACK_WORKERS'),
        ordered: false
    });
    
    replier_eventEmitter.on('ReplierTOreplier_ACK',(ACK_ToReplier)=>{
        const ack_wire_data = ACK_ToReplier
        if(ack_wire_data == undefined){
            return
        }
        const target_file = target_file_for_timestamp(
            processFiles,
            ack_timestamp_from_wire_data(ack_wire_data)
        )
        const release_file_operation =
            target_file != undefined && typeof target_file.begin_pending_operation === 'function'
                ? target_file.begin_pending_operation()
                : () => {}
        ack_validator.run('validate_ack', {
            rawData: ack_wire_data
        }).then((result) => {
            if(result == undefined || result.ignored === true){
                return
            }
            continueTOappend(
                result.ackRulesOk,
                result.ackString,
                result.ackSignatureOk,
                target_file,
                'ACK: '
            )
        }).catch((error) => {
            console.error('replier ACK validator worker error:', error.message)
        }).finally(() => {
            release_file_operation()
        })
    
    })
    

}
function handling_END_events(Replier_eventEmitter,processFiles,Second_Process,end_event){ // end event
    Replier_eventEmitter.on('END', (end_control)=>{
        const end_id = typeof end_control === 'object' ? end_control?.endId : undefined
        const end_timestamp = end_timestamp_from_control(end_control)
        log_end_flow('END event received', 'currentFile=', processFiles.masterfile_under_modifications?.name, 'currentPath=', processFiles.masterfile_under_modifications?.path, 'endId=', end_id)
        if(typeof end_event.reset_period === 'function'){
            end_event.reset_period()
        }else{
            end_event.starting_date_ms = Date.now() //reinitialise the end event cause it has already been emitted
            end_event.transaction_counter=0
        }
        log_end_flow('end rule counters reset', 'startingDateMs=', end_event.starting_date_ms, 'transactionCounter=', end_event.transaction_counter)
        let ended_masterFile = processFiles.masterfile_under_modifications
        ended_masterFile.endId = end_id
        const post_end_router = ensure_post_end_router(processFiles)
        post_end_router.add(end_timestamp, ended_masterFile)
        processFiles.create_masterfile_after_END() //the file is going to be in Ended folder
        const after_END_file = processFiles.masterfile_after_END
        after_END_file.endId = end_id
        log_end_flow('after-END output file created', 'file=', after_END_file?.name, 'path=', after_END_file?.path)
        processFiles.create_masterfile_under_modifications() // create a new file
        log_end_flow('new under-modification file created', 'file=', processFiles.masterfile_under_modifications?.name, 'path=', processFiles.masterfile_under_modifications?.path)
	        setImmediate(async () => {
            try{
	            if(typeof ended_masterFile.finalize_for_read === 'function'){
	                await ended_masterFile.finalize_for_read()
	            }else{
	                await ended_masterFile.wait_for_flush()
	            }
                post_end_router.remove(ended_masterFile)
	            log_end_flow('ended file finalized for read', 'endedFile=', ended_masterFile?.name, 'endedPath=', ended_masterFile?.path)
	            if(typeof processFiles.apply_audit_line_exclusions_to_file === 'function'){
	                await processFiles.apply_audit_line_exclusions_to_file(ended_masterFile)
	            }
	            log_end_flow('calling Second_Process.rules_process', 'sourceFile=', ended_masterFile?.path, 'outputFile=', after_END_file?.path)
            Second_Process.rules_process(ended_masterFile,after_END_file)
            }catch(error){
                console.error('replier post-END processing error:', error.message)
            }
        })
    })

}
function handling_FileHash_events(processFiles,Server_largeData,Replier_eventEmitter,Requesters_log,SecondProcess){ // after the end event
    Replier_eventEmitter.on('got_RequesterFileHash', (file_hash)=>{
        var replier_filehash= file_hash.fileHash
        const end_id = file_hash?.endId
        log_end_flow('requester file hash received', 'hash=', replier_filehash, 'fileName=', file_hash?.fileName, 'endId=', end_id)
        let warned_waiting_for_local_hash = false
        const warn_timeout = setTimeout(() => {
            warned_waiting_for_local_hash = true
            // console.log(new Date().toISOString(), '[PROCESS_END][file_hash]', 'role=', 'replier', 'status=', 'waiting_local_hash_before_reply', 'requesterHash=', replier_filehash, 'endId=', end_id)
        }, Number(process.env.MACHINE_QUGRIDS_FILEHASH_WAIT_WARN_MS) || 10000)
        const timer = setInterval(() => {
            const local_hash_packet = SecondProcess.get_filehash_packet(end_id)
            if(local_hash_packet?.fileHash == undefined){
                return
            }
            clearInterval(timer)
            clearTimeout(warn_timeout)
            if(warned_waiting_for_local_hash === true){
                // console.log(new Date().toISOString(), '[PROCESS_END][file_hash]', 'role=', 'replier', 'status=', 'local_hash_became_ready', 'hash=', local_hash_packet.fileHash, 'endId=', local_hash_packet.endId)
            }
            // console.log(new Date().toISOString(), '[PROCESS_END][file_hash]', 'role=', 'replier', 'status=', 'sending_hash_to_requester', 'hash=', local_hash_packet.fileHash, 'file=', local_hash_packet.fileName, 'endId=', local_hash_packet.endId)
            const fileHash_message = JSON.stringify({
                fileHash: local_hash_packet.fileHash,
                fileName: local_hash_packet.fileName,
                endId: local_hash_packet.endId
            })
            log_end_flow('sending local file hash to requester', 'hash=', local_hash_packet.fileHash, 'file=', local_hash_packet.fileName, 'targets=', Requesters_log.length, 'endId=', local_hash_packet.endId)
            sendReq(fileHash_message, Requesters_log, 'Replier_Filehash', Replier_eventEmitter)
        }, 100)
    })
    
    
	    Replier_eventEmitter.on('SendingFileData',async (request)=>{
	       const res = request?.res ?? request
	       const requested_master_file = SecondProcess.get_master_file_by_end_id(request?.endId) ?? SecondProcess.master_file
	       if(requested_master_file == undefined){
	           res.status?.(404)
	           res.end?.('Requested file is not available')
	           return
	       }
	       try{
	           if(typeof processFiles.apply_audit_line_exclusions_to_file === 'function'){
	               await processFiles.apply_audit_line_exclusions_to_file(requested_master_file)
	           }
	           log_end_flow('requester asked for file data; sending ended file', 'masterFile=', requested_master_file?.path, 'endId=', request?.endId, 'requestedFileName=', request?.fileName)
           // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'role=', 'replier', 'status=', 'sending_file_data', 'file=', requested_master_file?.path, 'endId=', request?.endId)
	           Server_largeData.sendBackdata(res,requested_master_file)
	           log_end_flow('sendBackdata called', 'masterFile=', requested_master_file?.path)
	       }catch(error){
	           console.error('audit line exclusion filtering before send error:', error.message)
	           res.status?.(500)
	           res.end?.('Unable to filter requested file')
	       }
	    })
	    Replier_eventEmitter.on('AuditLineExclusions', async (payload)=>{
	        try{
	            await write_audit_line_summary(processFiles, SecondProcess, payload)
	            await exclude_audited_lines_from_next_file(processFiles, payload)
	        }catch(error){
	            console.error('audit line exclusion handling error:', error.message)
	        }
	    })


	}


module.exports= {handling_replier_events,handling_replierTOreplier_events,handling_END_events,handling_FileHash_events}
