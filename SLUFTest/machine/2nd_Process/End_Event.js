

const moment = require('moment');
const fs = require('fs');

function log_end_flag(...args){
    // console.log(new Date().toISOString(), '[END_FLAG]', ...args)
}
/**
 * @brief End_event
 *
 * This class creates a End event object that control the main process' flow based on the configurated parameters.
 * this class is only applied by the Requester
 *
 * @param Rule: Rule requested in the configuration file to end the main process ["TimeWindow","Date","FileSize", "NummberOfTransactions"]
 * @param rules_function : configuration file   
 * @param starting_date_ms : a global variable that indicates the start of the process in milliseconds
 * @param eventEmitter : to emit the end event
 * @param transaction_counter: counter to coung the amount of transactions 
 * @param date : a global variable that indicates the start of the process in 
 * 
 * @return true:  if the end event started / false: if not 
 */


class END_event{
    constructor(Rule, rules_file,eventEmitter,starting_date_ms,transaction_counter,date){
        this.rule =Rule
        this.rules_file=rules_file
        this.eventEmitter=eventEmitter
        this.starting_date_ms= starting_date_ms
        this.transaction_counter =transaction_counter
        this.date=date
        this.end_pending = false

    }
    applie_Rule(file){ // applie the rule chosen in the configuration file
        if(this.end_pending === true){
            return false
        }
        const ruleHandlers = {
            TimeWindow: () => this.time_window(file),
            Date: () => this.endOFdate(file),
            FileSize: () => this.file_size(file),
            NummberOfTransactions: () => this.NummberOfTransactions(file)
        }
        const handler = ruleHandlers[this.rule] || ruleHandlers.NummberOfTransactions
        return this.return(handler())
    }
    return(result){ // help function
        if(result == true){return true}else{return false}
    }
    emit_end(file, reason, details={}){
        if(this.end_pending === true){
            return false
        }
        this.end_pending = true
        log_end_flag('triggered', 'rule=', this.rule, 'reason=', reason, 'file=', file?.name, 'path=', file?.path, 'details=', details)
        this.eventEmitter.emit('END',file)
        return true
    }
    reset_period(){
        this.starting_date_ms = Date.now()
        this.transaction_counter = 0
        this.date = moment().format().split('T')[0]
        this.end_pending = false
    }
    time_window(file){//emit an end event when the time came to close the event(depends on the time in configFile)
        
        let end_time_ms= this.rules_file.Time_Window_InHours * 60 *60 * 1000 //convert the ending time configured to ms
        let now = Date.now()
        if(now >= end_time_ms+this.starting_date_ms){
          this.emit_end(file, 'time_window_elapsed', {
            configuredMs: end_time_ms,
            elapsedMs: now - this.starting_date_ms
          }) ;
         return true}
    }
    endOFdate(file){//emit an end event when an new day is started
        let current_date= moment().format().split('T')[0];
        if(this.date != current_date){
            this.emit_end(file, 'date_changed', {
                configuredDate: this.date,
                currentDate: current_date
            })
            return true
         }
    }
    file_size(file){// emit the end event when the size of the file is big enough
        try {
            let stats = fs.statSync(file.path)
            let fileSizeInBytes = stats.size;
            if(fileSizeInBytes > this.rules_file.fileSize_InBytes){
                this.emit_end(file, 'file_size_exceeded', {
                    configuredBytes: this.rules_file.fileSize_InBytes,
                    currentBytes: fileSizeInBytes
                })
                return true
            }
        } catch (err) {
            console.error(`Error reading file: ${err.message}`);
        }
    }
    NummberOfTransactions(file){ // emit the end event when the number of transactions are enough
         if(this.transaction_counter >= this.rules_file.NummberOfTransactions){
            this.emit_end(file, 'transaction_count_reached', {
                configuredTransactions: this.rules_file.NummberOfTransactions,
                currentTransactions: this.transaction_counter
            })
            return true
         }

       

    }
}
module.exports= END_event
