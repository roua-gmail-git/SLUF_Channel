
const {continueTOappend,sendReq,sendGETLargeData}= require('./help_functions')
const WorkerTaskClient = require('./worker_task_client');
const { normalizeLocalPayload } = require('../../payload_codec');
const OutgoingTransactionQueue = require('./OutgoingTransactionQueue');
const PendingTransactionStore = require('./PendingTransactionStore');
const {
    prepareMergedFileForStreaming,
    streamNewLinesPathFor
} = require('../../3rd_Process/StreamingAuditMerge');
const {
    create_end_flow_logger,
    normalize_source_ip,
    public_keys_by_actor_id,
    unwrap_qkd_message,
} = require('./event_utils');

const log_end_flow = create_end_flow_logger('requester')

function all_file_data_streamed_to_merge(fileDataItems){
    return Array.isArray(fileDataItems) === true &&
        fileDataItems.length > 0 &&
        fileDataItems.every((fileDataItem) => fileDataItem?.streamedToFile === true)
}

function normalize_file_data_collect_result(collectResult){
    if(Array.isArray(collectResult) === true){
        return {
            files: collectResult,
            endId: collectResult[0]?.endId
        }
    }
    return {
        files: collectResult?.files ?? [],
        endId: collectResult?.endId
    }
}

function remote_file_label(fileDataItem){
    return fileDataItem?.remoteId ??
        fileDataItem?.sourceFileName ??
        'remote'
}

function line_difference_has_reportable_issue(fileDataItem){
    const difference = fileDataItem?.auditLineDifference
    if(difference == undefined){
        return false
    }
    const missing_from_local = Array.isArray(difference.missingFromLocal)
        ? difference.missingFromLocal.length
        : 0
    const missing_from_remote = Array.isArray(difference.missingFromRemote)
        ? difference.missingFromRemote.length
        : 0
    return missing_from_local > 0 ||
        missing_from_remote > 0 ||
        difference.localLineCount !== difference.remoteLineCount
}

function format_streaming_audit_line_summary(localMasterFile, fileDataItems, machineId){
    const audited_items = Array.isArray(fileDataItems)
        ? fileDataItems.filter((fileDataItem) => fileDataItem?.auditLineDifference != undefined)
        : []
    const reportable_items = audited_items.filter(line_difference_has_reportable_issue)
    if(reportable_items.length === 0){
        return ''
    }

    const local_label = 'local ' + (localMasterFile?.name ?? 'master file')
    const first_difference = audited_items[0]?.auditLineDifference
    const sections = ['Internal Judge Line Differences (' + machineId + '):', '', 'File line counts:']
    sections.push(`${local_label}: ${first_difference?.localLineCount ?? 'unknown'} lines (${localMasterFile?.path ?? 'unknown path'})`)

    audited_items.forEach((fileDataItem) => {
        const difference = fileDataItem.auditLineDifference
        sections.push(`${remote_file_label(fileDataItem)}: ${difference.remoteLineCount ?? 'unknown'} lines (${fileDataItem?.sourceFileName ?? 'remote file'})`)
    })

    reportable_items.forEach((fileDataItem) => {
        const difference = fileDataItem.auditLineDifference
        const remote_label = remote_file_label(fileDataItem)
        const missing_from_local = Array.isArray(difference.missingFromLocal)
            ? difference.missingFromLocal
            : []
        const missing_from_remote = Array.isArray(difference.missingFromRemote)
            ? difference.missingFromRemote
            : []

        if(missing_from_local.length > 0){
            sections.push('')
            sections.push(`Lines missing from ${local_label} but present in ${remote_label}:`)
            missing_from_local.forEach((line) => sections.push(line))
        }

        if(missing_from_remote.length > 0){
            sections.push('')
            sections.push(`Lines missing from ${remote_label} but present in ${local_label}:`)
            missing_from_remote.forEach((line) => sections.push(line))
        }

        if(
            missing_from_local.length === 0 &&
            missing_from_remote.length === 0 &&
            difference.localLineCount !== difference.remoteLineCount
        ){
            sections.push('')
            sections.push(`Line count mismatch between ${local_label} and ${remote_label}.`)
        }
    })

    return sections.join('\n')
}

function unique_audit_lines(lines){
    const seen = new Set()
    const unique_lines = []
    if(Array.isArray(lines) === false){
        return unique_lines
    }
    lines.forEach((line) => {
        const normalized_line = String(line ?? '').replace(/\r?\n$/, '')
        if(normalized_line === '' || seen.has(normalized_line) === true){
            return
        }
        seen.add(normalized_line)
        unique_lines.push(normalized_line)
    })
    return unique_lines
}

function audit_file_data_matches_requester(fileDataItem, requester, requesterCount){
    if(fileDataItem?.remoteId != undefined){
        return fileDataItem.remoteId === requester?.replier_name
    }
    return requesterCount === 1
}

function audit_lines_to_exclude_for_requester(fileDataItems, requester, requesterCount){
    const lines = []
    if(Array.isArray(fileDataItems) === false){
        return lines
    }
    fileDataItems.forEach((fileDataItem) => {
        if(audit_file_data_matches_requester(fileDataItem, requester, requesterCount) !== true){
            return
        }
        const missing_from_remote = fileDataItem?.auditLineDifference?.missingFromRemote
        if(Array.isArray(missing_from_remote) === true){
            lines.push(...missing_from_remote)
        }
    })
    return unique_audit_lines(lines)
}

function send_audit_line_summary_to_repliers(Requesters_log, Requester_eventEmitter, endId, summaryText, fileDataItems){
    if(summaryText == undefined || summaryText === ''){
        return
    }
    Requesters_log.forEach((requester) => {
        const linesToExclude = audit_lines_to_exclude_for_requester(
            fileDataItems,
            requester,
            Requesters_log.length
        )
        const message = JSON.stringify({
            endId,
            summaryText,
            linesToExclude
        })
        requester.send_requests('AuditLineExclusions', message, Requester_eventEmitter)
    })
}

async function prepare_streaming_audit_merge(processFiles, localMasterFile, mergedFile){
    if(typeof processFiles.apply_audit_line_exclusions_to_file === 'function'){
        await processFiles.apply_audit_line_exclusions_to_file(localMasterFile)
    }
    await prepareMergedFileForStreaming(localMasterFile, mergedFile)
}

function handling_requester_events(LocalActorConnection,Requesters_log,Requester_eventEmitter,transaction_creator,Rules_object,processFiles,Signature_Validator,metadatahash,qkdSecurity){ //when a replie comes
    const pending_transactions = new PendingTransactionStore(transaction_creator)
    const replier_public_keys_by_id = public_keys_by_actor_id(Requesters_log)
    const ack_processor = new WorkerTaskClient('ack_processor_worker.js', {
        streaming: Rules_object.streaming,
        softRulesConfig: Rules_object.softRulesConfig,
        requestersCount: Requesters_log.length,
        replierPublicKeysById: replier_public_keys_by_id,
        qkdEnabled: qkdSecurity != undefined,
        localMachineId: transaction_creator.senderID
    }, {
        poolSize: WorkerTaskClient.resolvePoolSize('MACHINE_QUGRIDS_ACK_WORKERS'),
        ordered: false
    })
    Requester_eventEmitter.on('TRACK_TRANSACTION', ({transaction, remoteId, outputFile, transactionRulesOk}) => {
        pending_transactions.track(transaction, remoteId, outputFile, transactionRulesOk)
    })

    Requester_eventEmitter.on('ASYNC_ACK_data', ({rawData, sourceIp, sourcePort}) => {
        const normalized_source_ip = normalize_source_ip(sourceIp)
        const corresponding_requester = Requesters_log.find(requester => requester.replierIP === normalized_source_ip)
        const remoteId = corresponding_requester != undefined ? corresponding_requester.replier_name : undefined
        const decoded_wire_data = unwrap_qkd_message(qkdSecurity, rawData, remoteId, 'ACK')
        if(decoded_wire_data == undefined){
            return
        }
        ack_processor.run('decode_ack', { rawData: decoded_wire_data, remoteId })
            .then((decoded_ack) => {
                const ack_object = decoded_ack?.ackObject
                if(ack_object == undefined){
                    return
                }
                let pending_transaction = pending_transactions.takeForAck(ack_object, remoteId)
                if(pending_transaction == undefined){
                    return
                }
                Requester_eventEmitter.emit('ACK_data',([
                    decoded_ack.ackObject,
                    {
                        transaction: pending_transaction.transaction,
                        transactionHash: pending_transaction.transactionHash,
                        transactionRulesOk: pending_transaction.transactionRulesOk,
                        payloadForLocalActor: pending_transaction.payloadForLocalActor,
                        remoteId: pending_transaction.remoteId,
                        outputFile: pending_transaction.outputFile
                    },
                    {
                        statusCode: 202,
                        contentType: 'application/json',
                        path: 'ACK',
                        target: (normalized_source_ip ?? 'unknown') + ':' + (sourcePort ?? 'unknown')
                    }
                ]))
            })
            .catch((error) => {
                console.error('ack decode worker error:', error.message)
            })
    })

    Requester_eventEmitter.on('ACK_data',([recieved_data,transaction,responseMeta])=>{
        const target_file = transaction?.outputFile ?? processFiles.masterfile_under_modifications
        const worker_transaction = {
            transaction: transaction?.transaction,
            transactionHash: transaction?.transactionHash,
            transactionRulesOk: transaction?.transactionRulesOk,
            payloadForLocalActor: transaction?.payloadForLocalActor,
            remoteId: transaction?.remoteId
        }
        const release_file_operation =
            target_file != undefined && typeof target_file.begin_pending_operation === 'function'
                ? target_file.begin_pending_operation()
                : () => {}
        ack_processor.run('process_ack', { recieved_data, transaction: worker_transaction })
            .then((result) => {
                if(result == undefined || result.ignored === true){
                    return
                }
                if(result.ackRulesOk === true && result.ackSignatureOk === true){
                    const payload_for_local_actor = normalizeLocalPayload(result.payloadForLocalActor)
                    if(payload_for_local_actor != undefined){
                        // LocalActorConnection.localsocket.write(payload_for_local_actor);
                    }
                }
                continueTOappend(
                    result.ackRulesOk,
                    result.ackString,
                    result.ackSignatureOk,
                    target_file,
                    'ACK: '
                )
            })
            .catch((error) => {
                console.error('ack processor worker error:', error.message)
            })
            .finally(() => {
                release_file_operation()
            })
    })
}


function handling_END_rule_timer(end_event,processFiles){
    setInterval(() => {
           end_event.applie_Rule(processFiles.masterfile_under_modifications)

    }, 100);
}

function handling_localactor_events(end_event,Requester_eventEmitter,transaction_creator,processFiles,Requesters_log,Rules_object,Signature_Validator,qkdSecurity){ // when a data comes from the local actor
    const outgoing_transactions = new OutgoingTransactionQueue({
        transactionCreator: transaction_creator,
        requestersLog: Requesters_log,
        requesterEventEmitter: Requester_eventEmitter,
        processFiles,
        rulesObject: Rules_object,
        qkdSecurity,
        endEvent: end_event
    })
    processFiles.outgoing_transactions = outgoing_transactions
    if(typeof Requester_eventEmitter.registerLiveQueue === 'function'){
        Requester_eventEmitter.registerLiveQueue(() => outgoing_transactions.hasPendingLiveWork())
    }

    handling_END_rule_timer(end_event, processFiles)


    Requester_eventEmitter.on('LocalActor_data', (data)=>{ //when the local actor sends data
       outgoing_transactions.push(data)
    })
}

function handling_END_events(end_event,Requester_eventEmitter,processFiles,Second_Process,Requesters_log){ // end event
    Requester_eventEmitter.on('END', (ended_masterFile)=>{
        log_end_flow('END event received', 'endedFile=', ended_masterFile?.name, 'endedPath=', ended_masterFile?.path)
        const end_timestamp = Date.now()
        const end_id = ended_masterFile?.name + ':' + end_timestamp
        ended_masterFile.endId = end_id
        const release_end_network_barrier =
            typeof processFiles.outgoing_transactions?.beginEndBarrier === 'function'
                ? processFiles.outgoing_transactions.beginEndBarrier(ended_masterFile)
                : () => {}
        if(typeof end_event.reset_period === 'function'){
            end_event.reset_period()
        }else{
            end_event.starting_date_ms = Date.now()
            end_event.transaction_counter=0
        }
        log_end_flow('end rule counters reset', 'startingDateMs=', end_event.starting_date_ms, 'transactionCounter=', end_event.transaction_counter)
        processFiles.create_masterfile_under_modifications() // create a new file
        log_end_flow('new under-modification file created', 'file=', processFiles.masterfile_under_modifications?.name, 'path=', processFiles.masterfile_under_modifications?.path)
        setImmediate(async () => {
            try{
	            log_end_flow('post-END processing scheduled; starting local file processing', 'endedFile=', ended_masterFile?.name)
	            if(typeof ended_masterFile.finalize_for_read === 'function'){
	                await ended_masterFile.finalize_for_read()
	            }else{
	                await ended_masterFile.wait_for_flush()
	            }
	            log_end_flow('ended file finalized for read', 'endedFile=', ended_masterFile?.name, 'endedPath=', ended_masterFile?.path)
                sendReq(JSON.stringify({endId: end_id, endTimestamp: String(end_timestamp)}), Requesters_log, 'END',Requester_eventEmitter)
                log_end_flow('END control message sent to repliers', 'targets=', Requesters_log.length, 'endId=', end_id)
                release_end_network_barrier()
	            if(typeof processFiles.apply_audit_line_exclusions_to_file === 'function'){
	                await processFiles.apply_audit_line_exclusions_to_file(ended_masterFile)
	            }
	            processFiles.create_masterfile_after_END() //the file is going to be in Ended folder
            const after_END_file = processFiles.masterfile_after_END
            after_END_file.endId = end_id
            log_end_flow('after-END output file created', 'file=', after_END_file?.name, 'path=', after_END_file?.path)
            log_end_flow('calling Second_Process.rules_process', 'sourceFile=', ended_masterFile?.path, 'outputFile=', after_END_file?.path)
            Second_Process.rules_process(ended_masterFile,after_END_file)
            }catch(error){
                release_end_network_barrier()
                console.error('requester post-END processing error:', error.message)
            }
        });
    })
}

function handling_FileHash_events(judge_eventEmitter,largeDataPort,processFiles,clientOFlargeData,Requester_eventEmitter,Requesters_log,SecondProcess){ //events after the end event
    const pending_hash_timeouts = new Map()
    const pending_stream_merges = new Map()
	    Requester_eventEmitter.on('FileHashCreated', (file_hash)=>{
            const local_packet = typeof file_hash === 'string'
                ? {fileHash: file_hash, fileName: SecondProcess.master_file?.name, endId: SecondProcess.master_file?.endId}
                : file_hash
            // console.log(new Date().toISOString(), '[PROCESS_END][file_hash]', 'role=', 'requester', 'status=', 'local_hash_ready', 'hash=', local_packet?.fileHash, 'file=', local_packet?.fileName, 'endId=', local_packet?.endId)
            if(local_packet?.endId != undefined){
                const timeout = setTimeout(() => {
                    const received = SecondProcess.repliersFilehashesByEndId.get(local_packet.endId)?.length ?? 0
                    // console.log(new Date().toISOString(), '[PROCESS_END][file_hash]', 'role=', 'requester', 'status=', 'waiting_remote_hashes', 'received=', received, 'expected=', Requesters_log.length, 'endId=', local_packet.endId)
                }, Number(process.env.MACHINE_QUGRIDS_FILEHASH_WAIT_WARN_MS) || 10000)
                pending_hash_timeouts.set(local_packet.endId, timeout)
            }
	        log_end_flow('local file hash created; sending to repliers', 'hash=', local_packet?.fileHash, 'targets=', Requesters_log.length, 'endId=', local_packet?.endId)
	        var fileHash_message= JSON.stringify({
	            fileHash: local_packet?.fileHash,
	            fileName: local_packet?.fileName,
                endId: local_packet?.endId
	        })
	        sendReq(fileHash_message, Requesters_log, 'Requester_Filehash',Requester_eventEmitter)
	    })
	    Requester_eventEmitter.on('got_ReplierFileHash',(file_hash)=>{
	        const replier_filehash = typeof file_hash === 'string' ? file_hash : file_hash?.fileHash
	        if(replier_filehash == undefined){
	            return
	        }
		        // console.log(new Date().toISOString(), '[PROCESS_END][file_hash]', 'role=', 'requester', 'status=', 'remote_hash_received', 'hash=', replier_filehash, 'file=', file_hash?.fileName, 'endId=', file_hash?.endId)
	        log_end_flow('replier file hash received', 'hash=', replier_filehash, 'fileName=', file_hash?.fileName, 'endId=', file_hash?.endId)
	        SecondProcess.collect_filehashes(replier_filehash, Requesters_log.length, file_hash?.endId)
	    })
    Requester_eventEmitter.on('FilehashCollectISdone',(filehash_collect_result)=>{
        const repliers_filehashes_array = Array.isArray(filehash_collect_result)
            ? filehash_collect_result
            : filehash_collect_result?.hashes
        const end_id = Array.isArray(filehash_collect_result)
            ? undefined
            : filehash_collect_result?.endId
        if(end_id != undefined && pending_hash_timeouts.has(end_id) === true){
            clearTimeout(pending_hash_timeouts.get(end_id))
            pending_hash_timeouts.delete(end_id)
        }
        log_end_flow('received all replier file hashes', 'hashes=', repliers_filehashes_array)
	        let timer= setInterval(async () => {
	            const local_hash_packet = SecondProcess.get_filehash_packet(end_id)
	            if(local_hash_packet?.fileHash != undefined){
	                clearInterval(timer)
                const local_master_file = local_hash_packet.masterFile ?? SecondProcess.master_file
                let allEqual = repliers_filehashes_array.every(item => item === local_hash_packet.fileHash)
                // console.log(new Date().toISOString(), '[PROCESS_END][file_hash]', 'role=', 'requester', 'status=', 'compare_done', 'localHash=', local_hash_packet.fileHash, 'remoteHashes=', JSON.stringify(repliers_filehashes_array), 'allEqual=', allEqual, 'endId=', end_id)
                log_end_flow('comparing file hashes', 'localHash=', local_hash_packet.fileHash, 'remoteHashes=', repliers_filehashes_array, 'allEqual=', allEqual, 'endId=', end_id)
                //let allEqual =false //testing
                if(allEqual==true){// copy the file to the closed folder
                    // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'status=', 'not_started_hashes_match', 'hash=', local_hash_packet.fileHash, 'endId=', end_id)
                    log_end_flow('hashes match; closing master file', 'masterFile=', local_master_file?.path)
                    local_master_file.closeFiles('./Files/Closed/masterFiles/','./Files/Closed/fileHashes/', local_hash_packet.fileHash,SecondProcess.metadataHash)
                    log_end_flow('normal post-END process completed successfully')
             }else{// start internal Judge
                 //processFiles.DataFile_array=[] //reinitialisation for the new process
                if(local_master_file == undefined){
                    log_end_flow('hash mismatch but local master file is missing; cannot start internal judge', 'endId=', end_id)
                    return
                }
	                log_end_flow('hash mismatch; starting internal judge data collection')
	                // This window's own merged file: another window's audit may start while this one runs.
	                const merged_file = processFiles.create_mergedFileFor(local_master_file)
	                log_end_flow('merged file created', 'file=', merged_file.name, 'path=', merged_file.path)
		                try{
		                    await prepare_streaming_audit_merge(processFiles, local_master_file, merged_file)
		                }catch(error){
		                    console.error('streaming audit merge prepare error:', error.message)
		                    return
		                }
		                if(merged_file.streamNewLinesPath == undefined){
		                    merged_file.streamNewLinesPath = streamNewLinesPathFor(merged_file.path)
		                }
		                merged_file.trustedBaseFilePath = local_master_file.path
		                pending_stream_merges.set(end_id, {
		                    mergedFile: merged_file,
		                    localMasterFile: local_master_file,
		                    trustedBaseFilePath: local_master_file.path,
		                    streamNewLinesPath: merged_file.streamNewLinesPath
		                })
		                const receiveOptions = {
		                    streamToFile: merged_file.path,
		                    newLinesFilePath: merged_file.streamNewLinesPath,
		                    trustedBaseFilePath: local_master_file.path
		                }
		                // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'status=', 'stream_merge_prepared', 'mergedFile=', merged_file.path, 'newLinesFile=', merged_file.streamNewLinesPath, 'endId=', end_id)
		                const largeDataTargets = sendGETLargeData(Requesters_log,'SendFileData',clientOFlargeData,local_master_file.name,largeDataPort,end_id,receiveOptions)
		                // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'status=', 'hash_mismatch_requesting_files', 'localHash=', local_hash_packet.fileHash, 'remoteHashes=', JSON.stringify(repliers_filehashes_array), 'targets=', JSON.stringify(largeDataTargets), 'receiveMode=', 'stream', 'receiveDir=', merged_file.path, 'endId=', end_id)
	                log_end_flow('requested large file data from repliers', 'targets=', largeDataTargets, 'fileName=', local_master_file?.name, 'endId=', end_id)
	             }
	            }

        }, 100);


     })

    Requester_eventEmitter.on('Got_fileData',(file_path)=>{
        // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'status=', 'remote_file_received', 'file=', typeof file_path === 'string' ? file_path : file_path?.filePath, 'remoteId=', file_path?.remoteId, 'endId=', file_path?.endId, 'writtenLines=', file_path?.writtenLines, 'skippedDuplicateLines=', file_path?.skippedDuplicateLines)
        log_end_flow('received replier file data', 'filePath=', file_path)
        SecondProcess.collect_filedata(Requesters_log.length,file_path)
    })



    Requester_eventEmitter.on('FileDataCollectISdone',async (collectResult)=>{
        const collect_data = normalize_file_data_collect_result(collectResult)
        const filePaths_array = collect_data.files
        const end_id = collect_data.endId
        const merge_context = pending_stream_merges.get(end_id)
        const merged_file = merge_context?.mergedFile
        //start merging the files
        // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'status=', 'all_remote_files_received', 'count=', filePaths_array.length, 'mergedFile=', merged_file?.path, 'endId=', end_id)
        log_end_flow('all file data received; merging files', 'files=', filePaths_array, 'mergedFile=', merged_file?.path)
	        const local_master_file = merge_context?.localMasterFile ?? SecondProcess.get_master_file_by_end_id(end_id)
	        if(local_master_file == undefined){
	            console.error('remote merge worker error: local master file is missing for endId', end_id)
	            return
	        }
	        if(all_file_data_streamed_to_merge(filePaths_array) !== true){
	            console.error('streaming audit merge error: received non-streamed file data; old temp-file merge path is disabled')
	            return
	        }
	        if(merged_file == undefined){
	            console.error('streaming audit merge error: merged file context is missing for endId', end_id)
	            return
	        }
	        const first_file_data = filePaths_array[0]
	        merged_file.trustedBaseFilePath = merge_context?.trustedBaseFilePath ?? first_file_data?.trustedBaseFilePath ?? local_master_file.path
	        merged_file.streamNewLinesPath = merge_context?.streamNewLinesPath ?? first_file_data?.newLinesFilePath ?? streamNewLinesPathFor(merged_file.path)
		        if(typeof merged_file.finalize_for_read === 'function'){
		            await merged_file.finalize_for_read()
		        }
		        const audit_line_summary = format_streaming_audit_line_summary(local_master_file, filePaths_array, processFiles.machine_ID)
		        if(audit_line_summary !== ''){
		            merged_file.auditLineDifferenceSummary = audit_line_summary
		            send_audit_line_summary_to_repliers(Requesters_log, Requester_eventEmitter, end_id, audit_line_summary, filePaths_array)
		        }
		        pending_stream_merges.delete(end_id)
		        // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'status=', 'stream_merge_done', 'count=', filePaths_array.length, 'mergedFile=', merged_file?.path, 'newLinesFile=', merged_file?.streamNewLinesPath, 'trustedBaseFile=', merged_file?.trustedBaseFilePath, 'endId=', merged_file?.endId)
	        log_end_flow('streaming merge completed; starting judge without remote temp merge', 'files=', filePaths_array.length, 'mergedFile=', merged_file?.path)
	        Requester_eventEmitter.emit('mergingISdone', merged_file)

	    })
    Requester_eventEmitter.on('mergingISdone',async (mergedFile)=>{
        // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'status=', 'starting_worker', 'mergedFile=', mergedFile?.path, 'endId=', mergedFile?.endId)
        log_end_flow('merging completed; starting judge', 'mergedFile=', mergedFile?.path)
        const local_master_file = SecondProcess.get_master_file_by_end_id(mergedFile?.endId) ?? processFiles.masterfile_after_END
        const {summaryFile, auditorFile} = processFiles.create_auditor_summaryFilesFor(local_master_file)
        log_end_flow('auditor files created', 'summaryFile=', summaryFile.path, 'auditorFile=', auditorFile.path)
        if(mergedFile?.auditLineDifferenceSummary != undefined && mergedFile.auditLineDifferenceSummary !== ''){
            summaryFile.append_to_file(mergedFile.auditLineDifferenceSummary + '\n')
            await summaryFile.wait_for_flush()
            mergedFile.auditLineDifferenceSummary = ''
        }
        judge_eventEmitter.emit('START_JUDGE', {mergedFile, auditorFile, summaryFile})

    })


}

module.exports= {handling_requester_events,handling_localactor_events,handling_END_rule_timer,handling_END_events,handling_FileHash_events}
