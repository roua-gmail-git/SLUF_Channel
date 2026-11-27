
const { compareTimestamps, parseTimestamp } = require('../timestamp_utils');

const DEFAULT_MAX_MESSAGE_AGE_MS = 10000;
const DEFAULT_MAX_FUTURE_SKEW_MS = 1000;

function positive_number_from_env(name, fallback) {
    const parsed = Number(process.env[name]);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const MAX_MESSAGE_AGE_MS = positive_number_from_env(
    'MESSAGE_TIMESTAMP_MAX_AGE_MS',
    DEFAULT_MAX_MESSAGE_AGE_MS
);
const MAX_FUTURE_SKEW_MS = positive_number_from_env(
    'MESSAGE_TIMESTAMP_MAX_FUTURE_SKEW_MS',
    DEFAULT_MAX_FUTURE_SKEW_MS
);


/**
 * @brief message_hardRules
 *
 * This function takes care of the first 4 rules of the eventual consistancy
 *
 * @param message: takes the message as an input
 * 
 * @return boolean (true if the message is valid or false if not)
 */

function log_hard_rule_rejection(reason) {
    if (process.env.HARD_RULES_LOG_REJECTIONS === '1') {
        console.error('[HARD_RULES]', reason);
    }
}

function option_number(options, name, fallback) {
    if (Object.prototype.hasOwnProperty.call(options, name) === true) {
        const parsed = Number(options[name]);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
    }
    return fallback;
}

function message_hardRules(message, options = {}){
    const timestamp = parseTimestamp(message?.Timestamp);
    if (timestamp.millis == undefined || Number.isSafeInteger(timestamp.millis) === false) {
        log_hard_rule_rejection('message timestamp is missing or invalid');
        return false;
    }
    if (timestamp.millis < 0) {
        log_hard_rule_rejection('message timestamp is negative');
        return false;
    }
    if (Number.isSafeInteger(timestamp.sequence) === false || timestamp.sequence < 0) {
        log_hard_rule_rejection('message timestamp sequence is invalid');
        return false;
    }

    const reference_time_ms = Number.isFinite(Number(options.referenceTimeMs))
        ? Number(options.referenceTimeMs)
        : Date.now();
    const max_future_skew_ms = option_number(
        options,
        'maxFutureSkewMs',
        MAX_FUTURE_SKEW_MS
    );
    const max_message_age_ms = option_number(
        options,
        'maxMessageAgeMs',
        MAX_MESSAGE_AGE_MS
    );

    const difference = reference_time_ms - timestamp.millis;
    if (difference < -max_future_skew_ms) {
        log_hard_rule_rejection('message timestamp is from the future');
        return false;
    }
    if (options.checkMaxAge !== false && difference > max_message_age_ms) {
        log_hard_rule_rejection('message timestamp is too old');
        return false;
    }

    return true;
}
//2nd priority of grouping: We take into consideration the timestamps.
function correct_order(msg_log){
    msg_log = msg_log.sort((a, b) => compareTimestamps(a.Timestamp, b.Timestamp));
    return msg_log
}
// Input is timestamp-ordered before this runs, so the Set only needs one timestamp group.
function delete_repeated_msgs(msg_log){
    var result = []
    var currentTimestamp
    var seenAtTimestamp = new Set()
    for(let i=0 ; i<msg_log.length ; i++) {
        const item = msg_log[i]
        const timestamp = String(item?.Timestamp)
        if(timestamp !== currentTimestamp){
            currentTimestamp = timestamp
            seenAtTimestamp = new Set()
        }
        const key = JSON.stringify(item)
        if(seenAtTimestamp.has(key) === true){
            continue
        }
        seenAtTimestamp.add(key)
        result.push(item)
    }
    return result

}
function strictKeyPart(value){
    return `${typeof value}:${String(value)}`
}

function ackLookupKey(timestamp, replier){
    return `${strictKeyPart(timestamp)}|${strictKeyPart(replier)}`
}

 //1st priority of grouping:  We group the messages with their corresponding answer after the request 
 async function transaction_replie_order(transaction_log,ack_log,machineIDS){
    let trans_replie_log= []
    let ack_lookup = new Map()
    for(let i=0 ; i<ack_log.length ; i++){
        const ack = ack_log[i]
        const key = ackLookupKey(ack.Timestamp, ack.Replier)
        if(ack_lookup.has(key) === false){
            ack_lookup.set(key, ack)
        }
    }
    for(let i=0 ; i< transaction_log.length ; i++){
        var counter =0
        for(let a=0;a<machineIDS.length;a++){
            if(machineIDS[a]!= transaction_log[i].Requester){
                 let corresponding_replie = ack_lookup.get(ackLookupKey(transaction_log[i].Timestamp, machineIDS[a]));
                if(corresponding_replie != undefined && counter ==0 ){
                  counter++
                  trans_replie_log.push(transaction_log[i])
                  trans_replie_log.push(corresponding_replie)
                }else if (corresponding_replie != undefined && counter !=0 ){
                    trans_replie_log.push(corresponding_replie)
                }
            }
        }
    }
    return trans_replie_log
 }

function split_transaction_ack_log(log){
    var transactions = []
    var acks = []
    log.forEach((item) => {
        if(item.Replier == undefined){
            transactions.push(item)
        }else{
            acks.push(item)
        }
    })
    return [transactions, acks]
}

async function order_transaction_ack_log(log,machineIDS){
    var [transactions, acks] = split_transaction_ack_log(log)
    return transaction_replie_order(transactions,acks,machineIDS)
}



module.exports= {message_hardRules, correct_order,delete_repeated_msgs,transaction_replie_order,split_transaction_ack_log,order_transaction_ack_log}
