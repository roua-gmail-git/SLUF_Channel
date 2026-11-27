
const {sendReq}= require('./help_functions')
const ProcessTaskClient = require('./process_task_client');

function log_end_flow(...args){
    // console.log(new Date().toISOString(), '[END_FLOW][judge]', ...args)
}

function create_judge_worker(judge_object){
    const configured_chunk_size = Number(process.env.MACHINE_QUGRIDS_JUDGE_CHUNK_SIZE)
    const chunk_size =
        Number.isInteger(configured_chunk_size) && configured_chunk_size > 0
            ? configured_chunk_size
            : 2000
    return new ProcessTaskClient('internal_judge_worker.js', {
        metadataHash: judge_object.MetadataHash,
        machineIDS: judge_object.machineIDS,
        streaming: judge_object.rules?.streaming,
        softRulesConfig: judge_object.rules?.softRulesConfig,
        myID: judge_object.myID,
        metadataFileLog: judge_object.metadataFile_log,
        chunkSize: chunk_size
    }, {
        poolSize: ProcessTaskClient.resolvePoolSize('MACHINE_QUGRIDS_INTERNAL_JUDGE_WORKERS', 1),
        ordered: false
    })
}


function handling_auditor_events(external_judge,judge_object,Requester_eventEmitter,Requesters_log,processFiles,judge_eventEmitter){
    const judge_worker = create_judge_worker(judge_object)
    judge_eventEmitter.on('START_JUDGE',({mergedFile: mergedFilePath, auditorFile: auditor_file, summaryFile: summary_file})=>{ // the files of the window being judged
        const end_id = mergedFilePath?.endId
        log_end_flow('starting internal judge', 'mergedFile=', mergedFilePath?.path, 'auditorFile=', auditor_file?.path, 'summaryFile=', summary_file?.path, 'endId=', end_id)
        judge_object.myfilehash = undefined
        judge_object.auditor_file = auditor_file
        judge_object.summary_file = summary_file
        if(end_id != undefined){
            judge_object.auditorFilesByEndId.set(end_id, auditor_file)
        }
        judge_worker.run('run_internal_judge', {
            endId: end_id,
            mergedFile: {
                name: mergedFilePath.name,
                path: mergedFilePath.path,
                trustedBaseFilePath: mergedFilePath.trustedBaseFilePath,
                streamNewLinesPath: mergedFilePath.streamNewLinesPath
            },
            auditorFile: {
                name: auditor_file.name,
                path: auditor_file.path
            },
            summaryFile: {
                name: summary_file.name,
                path: summary_file.path
            }
        }).then((result) => {
            judge_object.myfilehash = result.fileHash
            const hash_packet = {
                fileHash: result.fileHash,
                endId: result.endId,
                auditorFile: judge_object.auditorFilesByEndId.get(result.endId) ?? auditor_file
            }
            if(result.endId != undefined){
                judge_object.fileHashesByEndId.set(result.endId, hash_packet)
            }
            log_end_flow('internal judge worker completed', 'hash=', result.fileHash, 'auditorFile=', result.auditorFile, 'endId=', result.endId)
            // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'status=', 'local_hash_ready', 'hash=', result.fileHash, 'auditorFile=', result.auditorFile, 'endId=', result.endId)
            judge_eventEmitter.emit('Auditor_fileHash', hash_packet)
        }).catch((error) => {
            console.error('internal judge worker error:', error.message)
        })
    })
    handling_auditor_Requester_events(judge_eventEmitter,Requester_eventEmitter,Requesters_log,judge_object,external_judge)    
}
function handling_auditor_Requester_events(judge_eventEmitter,Requester_eventEmitter,Requesters_log,judge_object,external_judge){
    judge_eventEmitter.on('Auditor_fileHash', (file_hash)=>{
        const hash_packet = typeof file_hash === 'string' ? {fileHash: file_hash} : file_hash
        log_end_flow('local auditor file hash created; sending to repliers', 'hash=', hash_packet?.fileHash, 'targets=', Requesters_log.length, 'endId=', hash_packet?.endId)
        var fileHash_message= JSON.stringify({
            fileHash: hash_packet?.fileHash,
            endId: hash_packet?.endId
        })
        sendReq(fileHash_message, Requesters_log, 'auditor_Filehash',Requester_eventEmitter)
    })

  
    judge_eventEmitter.on('JUDGE_FilehashCollectISdone',(collect_result)=>{
        const repliers_filehashes = Array.isArray(collect_result) ? collect_result : collect_result?.hashes
        const end_id = Array.isArray(collect_result) ? undefined : collect_result?.endId
        log_end_flow('received all replier auditor hashes', 'hashes=', repliers_filehashes)
        let timer = setInterval(() => {
            const local_hash_packet = judge_object.get_filehash_packet(end_id)
            if(local_hash_packet?.fileHash != undefined){
                clearInterval(timer)
                let allEqual = repliers_filehashes.every(item => item === local_hash_packet.fileHash);
                log_end_flow('comparing auditor hashes', 'localHash=', local_hash_packet.fileHash, 'remoteHashes=', repliers_filehashes, 'allEqual=', allEqual, 'endId=', end_id)
                //let allEqual =false //testing
                if(allEqual==false){
                    log_end_flow('auditor hashes mismatch; external judge would be required')
                    // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'status=', 'hash_mismatch', 'hash=', local_hash_packet.fileHash, 'endId=', end_id)
                    /* false && console.log('\ncalling external Judge \n') */
                  //  external_judge.send_largeData(judge_object.auditor_file,'')    
                    //external_judge.send_largeData(judge_object.summary_file,'summary')
        
                }else{
                    /* false && console.log('********Internal Judge Process was successful*********') */
                    const auditor_file = local_hash_packet.auditorFile ?? judge_object.auditor_file
                    auditor_file.closeFiles('./Files/Closed/masterFiles/','./Files/Closed/fileHashes/', local_hash_packet.fileHash,judge_object.MetadataHash)
                    log_end_flow('internal judge completed successfully; auditor file closed')
                    // console.log(new Date().toISOString(), '[PROCESS_END][internal_judge]', 'status=', 'success', 'hash=', local_hash_packet.fileHash, 'endId=', end_id)
                }

                
            }
        }, 100);

    })

}
function handling_auditor_Replier_events(Replier_eventEmitter,judge_object,Requesters_log){
    Replier_eventEmitter.on('auditor_Filehash',(recieved_data)=>{
        var replier_filehash= recieved_data.fileHash
        judge_object.collect_filehashes(replier_filehash, Requesters_log.length, recieved_data?.endId)
    })
    /*Replier_eventEmitter.on('Start_external_Auditor',()=>{
// false && console.log('\ncalling external Judge Replier \n')
       // external_judge.send_largeData(judge_object.auditor_file,'') 
      //  external_judge.send_largeData(judge_object.summary_file,'summary')

    })*/
}



module.exports={handling_auditor_events,handling_auditor_Replier_events}
