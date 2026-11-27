var events = require('events');
let {hashingFile} =require('../3rd_Process/Hash')
const TransactionAckSplitter = require('./TransactionAckSplitter');
const ProcessTaskClient = require('../main_tasks/events/process_task_client');

function log_end_flow(...args){
    // console.log(new Date().toISOString(), '[END_FLOW][second_process]', ...args)
}
/**
 * @brief SecondProcess
 *
 * This class creates a Second process object 
 *
 * @param rules_function : rules that are going to be applied on the on the file  
 * 
 * @return Second process objekt
 */

class SecondProcess{
    constructor( rules_function,machineIDS,eventEmitter,metadataHash ){
        this.file //file to work on
        this.machineIDS=machineIDS
        this.rules_function=rules_function
        this.master_file  //file to append the resulted data in
        this.eventEmitter =eventEmitter
        this.fileHash //myfilehash
        this.fileHashEndId
        this.fileHashesByEndId = new Map()
        this.masterFilesByEndId = new Map()
        this.repliers_filehashes=[] // an array to collect the file hashes on the requester side
        this.repliersFilehashesByEndId = new Map()
        this.file_mydata_array // array of my file data (is  going to be sent to others in case of auditorCall)
        this.files_paths=[]//counter to know that all node data came
        this.filesPathsByEndId = new Map()
        this.SecondProcess_eventEmitter= new events.EventEmitter()
        this.metadataHash=metadataHash
        this.transactionAckSplitter = new TransactionAckSplitter(log_end_flow)
        this.worker_client = new ProcessTaskClient('second_process_worker.js', {
            streaming: this.rules_function?.streaming,
            machineIDS: this.machineIDS
        }, {
            poolSize: ProcessTaskClient.resolvePoolSize('MACHINE_QUGRIDS_SECOND_PROCESS_WORKERS', 1),
            ordered: false
        })
        this.events()
        
        
        
    }
    collect_filedata(numberofnodes,file_path){ //collect all the file data of the other repliers : is going to be executed only in case the machine is the requester
        const endId = typeof file_path === 'string' ? undefined : file_path?.endId
        if(endId != undefined){
            const files = this.filesPathsByEndId.get(endId) ?? []
            files.push(file_path)
            log_end_flow('collected file data', 'received=', files.length, 'expected=', numberofnodes, 'filePath=', file_path, 'endId=', endId)
            if(files.length == numberofnodes){
                log_end_flow('all file data collected', 'files=', files, 'endId=', endId)
                this.eventEmitter.emit('FileDataCollectISdone', {files, endId})
                this.filesPathsByEndId.delete(endId)
            }else{
                this.filesPathsByEndId.set(endId, files)
            }
            return
        }
        this.files_paths.push(file_path)
        log_end_flow('collected file data', 'received=', this.files_paths.length, 'expected=', numberofnodes, 'filePath=', file_path)
        if(this.files_paths.length == numberofnodes){
            log_end_flow('all file data collected', 'files=', this.files_paths)
            this.eventEmitter.emit('FileDataCollectISdone', (this.files_paths))
            this.files_paths=[]//re_initialisation  
       }
    }
    get_filehash_packet(endId){
        if(endId != undefined){
            return this.fileHashesByEndId.get(endId)
        }
        if(this.fileHash == undefined){
            return undefined
        }
        return {
            fileHash: this.fileHash,
            endId: this.fileHashEndId,
            masterFile: this.master_file,
            fileName: this.master_file?.name
        }
    }
    get_master_file_by_end_id(endId){
        if(endId != undefined && this.masterFilesByEndId.has(endId)){
            return this.masterFilesByEndId.get(endId)
        }
        return this.master_file
    }
    collect_filehashes(replier_filehash, numberofrepliers, endId){ //wil be executed only in the requester side : collect all the file hashes of the other repliers
        if(endId != undefined){
            const hashes = this.repliersFilehashesByEndId.get(endId) ?? []
            hashes.push(replier_filehash)
            this.repliersFilehashesByEndId.set(endId, hashes)
            log_end_flow('collected remote file hash', 'received=', hashes.length, 'expected=', numberofrepliers, 'hash=', replier_filehash, 'endId=', endId)
            if(hashes.length == numberofrepliers){
                 log_end_flow('all remote file hashes collected', 'hashes=', hashes, 'endId=', endId)
                 this.eventEmitter.emit('FilehashCollectISdone',({hashes, endId}))
                 this.repliersFilehashesByEndId.delete(endId)
            }
            return
        }
        this.repliers_filehashes.push(replier_filehash)
        log_end_flow('collected remote file hash', 'received=', this.repliers_filehashes.length, 'expected=', numberofrepliers, 'hash=', replier_filehash)
        if(this.repliers_filehashes.length == numberofrepliers){
             log_end_flow('all remote file hashes collected', 'hashes=', this.repliers_filehashes)
             this.eventEmitter.emit('FilehashCollectISdone',(this.repliers_filehashes))
             this.repliers_filehashes=[] //re_initialisation  

        }

    }
    async rules_process(file,master_file){ // applie apostriori rules on the file 
        this.fileHash= undefined //initialisation
        this.fileHashEndId = master_file?.endId
        this.file=file 
        this.master_file =master_file
        if(master_file?.endId != undefined){
            this.masterFilesByEndId.set(master_file.endId, master_file)
        }
        log_end_flow('rules_process started', 'sourceFile=', file?.name, 'sourcePath=', file?.path, 'outputFile=', master_file?.name, 'outputPath=', master_file?.path)
        this.worker_client.run('run_second_process', {
            file: {
                name: file.name,
                path: file.path,
                endId: file.endId
            },
            masterFile: {
                name: master_file.name,
                path: master_file.path,
                endId: master_file.endId
            }
        }).then((file_hash_packet) => {
            this.handle_file_hash_created(file_hash_packet.fileHash, file_hash_packet.endId, file_hash_packet.fileName)
        }).catch((error) => {
            console.error('second process worker error:', error.message)
        })
       
    }
    handle_file_hash_created(file_Hash, endId = this.master_file?.endId, fileName = this.master_file?.name){
        const master_file = this.get_master_file_by_end_id(endId)
        this.fileHash= file_Hash
        this.fileHashEndId = endId
        const file_hash_packet = {
            fileHash: file_Hash,
            fileName: fileName ?? master_file?.name,
            endId,
            masterFile: master_file
        }
        if(file_hash_packet.endId != undefined){
            this.fileHashesByEndId.set(file_hash_packet.endId, file_hash_packet)
        }
        // console.log(new Date().toISOString(), '[PROCESS_END][second_process]', 'hash=', file_Hash, 'masterFile=', master_file?.path, 'endId=', file_hash_packet.endId)
         this.eventEmitter.emit('FileHashCreated', (file_hash_packet));
    }
    async loop_through_file(file,SecondProcess_eventEmitter){
        try {
            const [trans_file, ACK_file, tempDir] = await this.transactionAckSplitter.split(file)
            log_end_flow('finished separating transactions and ACKs', 'transactionFile=', trans_file, 'ackFile=', ACK_file)
            SecondProcess_eventEmitter.emit('doneSeperatingTrans_ACK',([trans_file,ACK_file,tempDir]))
        } catch (err) {
            console.error('Error separating transactions and ACKs:', err);
        }
    }
    events(){
        this.SecondProcess_eventEmitter.on('doneSeperatingTrans_ACK',([trans_file,ACK_file,tempDir])=>{
            log_end_flow('applying post-END rules', 'transactionFile=', trans_file, 'ackFile=', ACK_file, 'tempDir=', tempDir, 'outputFile=', this.master_file?.path)
            this.rules_function.largeFile_Rules(trans_file,ACK_file,tempDir,this.SecondProcess_eventEmitter, this.master_file,this.machineIDS)

        })
        this.SecondProcess_eventEmitter.on('WritingDataISdone',async (file, fileHash)=>{
		             log_end_flow('post-END rules wrote output', 'file=', file?.name, 'path=', file?.path)
	                 if(file != undefined && typeof file.wait_for_flush === 'function'){
	                    await file.wait_for_flush()
	                 }
                     if(typeof fileHash === 'string' && fileHash !== ''){
                         this.handle_file_hash_created(fileHash)
                         return
                     }
	                 log_end_flow('output file ready; hashing', 'file=', file?.name, 'path=', file?.path)
		             hashingFile(file, this.SecondProcess_eventEmitter, 'FileHash')
		        })
        this.SecondProcess_eventEmitter.on('FileHash',(file_Hash)=>{ 
            this.handle_file_hash_created(file_Hash)
        })

    }


}
module.exports= SecondProcess
