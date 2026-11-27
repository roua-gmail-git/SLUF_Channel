

function summary_hardrules(array ,summary_file){ // if there was a tampering process append the message to the summary
    let result_array= count_occurance(array)
    if(result_array.length != 0){
        summary_file.append_to_file('\nTampering detected: \n' )
        let data= result_array.map(item => JSON.stringify(item)).join('\n'); 
        summary_file.append_to_file( data )
        return true
    }else{return false}
}
function count_occurance(array){ // see if a machine sent a differet messages to the other machine 
    var grouped_messages = new Map()

    array.forEach(element => {
        const key = tampering_group_key(element)
        let group = grouped_messages.get(key)
        if(group == undefined){
            group = {
                data_values: [],
                tampered: false
            }
            grouped_messages.set(key, group)
        }

        if(group.tampered === false){
            for(let i=0 ; i<group.data_values.length ; i++){
                if(element.Data != group.data_values[i]){
                    group.tampered = true
                    break
                }
            }
            if(group.tampered === false){
                group.data_values.push(element.Data)
            }else{
                group.data_values = undefined
            }
        }
    });

    return array.filter((element) => grouped_messages.get(tampering_group_key(element))?.tampered === true);
}

function tampering_group_key(element){
    if(element.Replier == undefined){
        return 'Transaction|' + loose_compare_key(element.Timestamp) + '|' + loose_compare_key(element.Requester)
    }
    return 'ACK|' + loose_compare_key(element.Timestamp) + '|' + loose_compare_key(element.Replier)
}

function loose_compare_key(value){
    if(value == undefined){
        return 'nullish'
    }
    return String(value)
}
module.exports={summary_hardrules}
