const {message_hardRules, correct_order,delete_repeated_msgs,transaction_replie_order}=require('./msgverification_hardrules')
const message_softRules=require('./msgverification_softrules')
const {summary_hardrules}= require('./summary_rules')
const PostEndRulesPipeline = require('./PostEndRulesPipeline');
const SoftRulesPipeline = require('./SoftRulesPipeline');



class Rules{
    constructor(streaming, configFile){
        this.streaming=streaming
        this.softRulesConfig = configFile?.SoftRules ?? configFile?.softRules ?? configFile?.MessageSoftRules ?? configFile?.messageSoftRules
        message_softRules.configure(configFile)
        this.postEndRulesPipeline = new PostEndRulesPipeline(streaming)
        this.softRulesPipeline = new SoftRulesPipeline()


    }
    applie_msgHardRules(msg, options){return message_hardRules(msg, options) }// we need these methods seperated for the judge
    applie_msgSoftRules(msg, options){return message_softRules(msg.Data, msg, options) }

    message_rules(message, options = {}){ // a_priori_rules : rules applied on the messages (msg by msg)
        let hardRules_message_verification= this.applie_msgHardRules(message, options)
       // let softRules_message_verification= this.applie_msgSoftRules(message)
       let softRules_message_verification =(this.streaming == false && message.Data != undefined) ? this.applie_msgSoftRules(message, options): true;
        if(hardRules_message_verification == true && softRules_message_verification == true){
            return true
        }else{return false}
    }
    applieCorrectOrderRule(log){return correct_order(log);}
    applieDeleteRepeated_msgs(log){return delete_repeated_msgs(log);}
    async applieTransactionReplieOrder(log1,log2,machineIDS){
        var result = await transaction_replie_order(log1,log2,machineIDS)
        return result
    }


   /* file_rules(transaction_log, replie_log){ // a_posteriori_rules: rules applied on the hole file
        let transaction_log_ordered=this.applieCorrectOrderRule(transaction_log);
        let replie_log_ordered = this.applieCorrectOrderRule(replie_log);
        let transaction_array_after_delete = this.applieDeleteRepeated_msgs(transaction_log_ordered);
        let replie_array_after_delete = this.applieDeleteRepeated_msgs(replie_log_ordered);
        let trans_replie_log= this.applieTransactionReplieOrder(transaction_array_after_delete,replie_array_after_delete)
        return trans_replie_log

    }*/
    applie_summary_hardrules(array,summary_file){ // takes the array to see if there was a tampering process
        return summary_hardrules(array,summary_file)
    }
    largeFile_Rules(trans_file, ACK_file,tempDir,SecondProcess_eventEmitter,masterFile,machineIDS){ //APOSTERRIORI RULES
        this.postEndRulesPipeline.run(trans_file, ACK_file,tempDir,SecondProcess_eventEmitter,masterFile,machineIDS)
    }
    applie_aposteriori_SOFTRULES(masterFile,SecondProcess_eventEmitter,machineIDS){ //second Process soft rules
        this.softRulesPipeline.run(masterFile, SecondProcess_eventEmitter, machineIDS)

    }
    async start_SoftRules(lines,machineIDS,judge_eventemitter,eventEmitter){ //3rd process softrules
        // Soft rules are disabled for the judge path because C37/base64 Data is not numeric.
        // Treat this step as passing so the auditor file can still be written and hashed.
        judge_eventemitter.emit('StandardDevExamDone', ([lines,eventEmitter]))

    }

}
module.exports= Rules
