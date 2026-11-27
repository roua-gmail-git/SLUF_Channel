
const fs = require('fs')
const path = require('path')

// create the files needed for the process


class processFiles{
    constructor(File_class,machine_ID){
        this.File_class = File_class // th class File to create and manage files 
        this.machine_ID= machine_ID // this machine ID
        this.masterfile_under_modifications // file that all data are going to be stored in
        this.masterfile_after_END // file that the correct data is going to be stored in after the end filtering process
        this.summaryFile 
	        this.auditorFile
	        this.mergedFile //file where all the collect data including mine are going to be stored in after calling the internal judge
	        this.DataFile_array=[]
	        this.audit_line_exclusions=[]
	        this.audit_line_exclusion_lookup = new Set()
	        this.audit_line_exclusion_target_name = undefined
	        this.audit_line_exclusion_path = './Files/Auditor_Files/Summaries/' + this.machine_ID + '_audit_line_exclusions.json'
	        this.summaryFilesByPath = new Map() // one summary per window; reports are appended to it, never replaced
	        this.load_audit_line_exclusions()
	    }
	    create_masterfile_under_modifications(){
	        this.masterfile_under_modifications = new this.File_class('under_modification',this.machine_ID+'_masterfile_under_modifications_' +Date.now())
	    }
	    create_masterfile_after_END(){
	        this.masterfile_after_END = new this.File_class('Ended',this.machine_ID+'_masterfile_after_END_' +Date.now())
	    }
    create_auditor_summaryFiles(){
        return this.create_auditor_summaryFilesFor(this.masterfile_after_END)
    }
	    create_auditor_summaryFilesFor(masterFile){ // the window's auditor file and its (shared, append-only) summary
	        this.summaryFile= this.create_summaryFileFor(masterFile)
	        this.auditorFile= new this.File_class('Auditor_Files/closed',masterFile.name)
	        this.auditorFile.endId = masterFile.endId
	        return {summaryFile: this.summaryFile, auditorFile: this.auditorFile}
	    }
	    create_summaryFileFor(masterFile){ // created once per window, then only appended to: this machine's report, the other machines' reports and the judge's errors
	        const candidate = new this.File_class('Auditor_Files/Summaries',masterFile.name,false)
	        let summaryFile = this.summaryFilesByPath.get(candidate.path)
	        if(summaryFile == undefined){
	            summaryFile = candidate
	            fs.mkdirSync(path.dirname(summaryFile.path), {recursive: true})
	            fs.closeSync(fs.openSync(summaryFile.path, 'a'))
	            this.summaryFilesByPath.set(summaryFile.path, summaryFile)
	        }
	        summaryFile.endId = masterFile.endId
	        return summaryFile
	    }
    create_mergedFile(){
        return this.create_mergedFileFor(this.masterfile_after_END)
    }
	    create_mergedFileFor(masterFile){
	        this.mergedFile= new this.File_class('Auditor_Files/under_modifications',masterFile.name)
	        this.mergedFile.endId = masterFile.endId
	        return this.mergedFile
	    }
	    async apply_audit_line_exclusions_to_file(file){
	        if(
	            file == undefined ||
	            this.audit_line_exclusions.length === 0 ||
	            typeof file.exclude_lines !== 'function'
	        ){
	            return 0
	        }
	        const applied_count = await file.exclude_lines(this.audit_line_exclusions)
	        this.clear_audit_line_exclusions()
	        return applied_count
	    }
	    async register_audit_line_exclusions(lines){
	        if(Array.isArray(lines) === false || lines.length === 0){
	            return 0
	        }
	        const new_lines = []
	        lines.forEach((line) => {
	            const normalized_line = String(line ?? '').replace(/\r?\n$/, '')
	            if(normalized_line === '' || this.audit_line_exclusion_lookup.has(normalized_line) === true){
	                return
	            }
	            this.audit_line_exclusion_lookup.add(normalized_line)
	            this.audit_line_exclusions.push(normalized_line)
	            new_lines.push(normalized_line)
	        })
	        if(new_lines.length === 0){
	            return 0
	        }
	        this.persist_audit_line_exclusions()
	        await this.apply_audit_line_exclusions_to_active_files(new_lines)
	        return new_lines.length
	    }
	    async apply_audit_line_exclusions_to_active_files(lines){
	        // Only the live file. Ended and merged files belong to windows that are
	        // being hashed or audited, possibly by another process at this moment.
	        if(Array.isArray(lines) === false || lines.length === 0){
	            return
	        }
	        const file = this.masterfile_under_modifications
	        if(file != undefined && typeof file.exclude_lines === 'function'){
	            await file.exclude_lines(lines)
	        }
	    }
	    get_audit_line_exclusions(){
	        return this.audit_line_exclusions.slice()
	    }
	    load_audit_line_exclusions(){
	        try{
	            fs.mkdirSync(path.dirname(this.audit_line_exclusion_path), {recursive: true})
	            if(fs.existsSync(this.audit_line_exclusion_path) === false){
	                return
	            }
	            const raw_state = fs.readFileSync(this.audit_line_exclusion_path, 'utf8')
	            const state = raw_state.trim().startsWith('{') === true
	                ? JSON.parse(raw_state)
	                : {lines: raw_state.split(/\r?\n/).filter((line) => line !== '')}
	            const lines = Array.isArray(state.lines) ? state.lines : []
	            this.audit_line_exclusion_target_name = state.targetFileName
	            lines.forEach((line) => {
	                if(this.audit_line_exclusion_lookup.has(line) === true){
	                    return
	                }
	                this.audit_line_exclusion_lookup.add(line)
	                this.audit_line_exclusions.push(line)
	            })
	        }catch(error){
	            console.error('Unable to load audit line exclusions:', error.message)
	        }
	    }
	    persist_audit_line_exclusions(){
	        try{
	            fs.mkdirSync(path.dirname(this.audit_line_exclusion_path), {recursive: true})
	            fs.writeFileSync(this.audit_line_exclusion_path, JSON.stringify({
	                targetFileName: this.audit_line_exclusion_target_name,
	                lines: this.audit_line_exclusions
	            }, null, 2))
	        }catch(error){
	            console.error('Unable to persist audit line exclusions:', error.message)
	        }
	    }
	    clear_audit_line_exclusions(){
	        this.audit_line_exclusions = []
	        this.audit_line_exclusion_lookup = new Set()
	        this.audit_line_exclusion_target_name = undefined
	        try{
	            if(fs.existsSync(this.audit_line_exclusion_path) === true){
	                fs.unlinkSync(this.audit_line_exclusion_path)
	            }
	        }catch(error){
	            console.error('Unable to clear audit line exclusions:', error.message)
	        }
	    }
    

}
module.exports = processFiles
