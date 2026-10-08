
const net =require('net')
const { extract_json_messages } = require('../json_messages');

/**
 * @brief LocalActor_Connection
 *       this class connects this machine to an external local actor that sends its
 *       measurements as JSON messages (e.g. {"device_id", "timestamp", "phasors": [...]}),
 *       either over TCP or through an MQTT broker (Actor_Connection "MQTT").
 *       Every complete JSON message is forwarded as-is, as raw bytes: its fields are not
 *       interpreted here, so optional fields can be present or not.
 *
 */

class LocalActor_Connection{
    constructor(connectionType,config_file, eventEmitter,myIP,streaming){
        this.config_file= config_file
        this.connectionType = connectionType
        this.eventEmitter = eventEmitter
        this.localsocket
        this.myIP=myIP
        this.streaming =streaming
        this.applie_Connection()
    }
    applie_Connection(){
        if(this.connectionType == "TCP_Size" || this.connectionType == "TCP_Timer"){this.TCP_connection()}
        else if(this.connectionType == "MQTT"){this.MQTT_connection()}
        else{throw new Error('JSON local actor input needs Actor_Connection TCP_Size, TCP_Timer or MQTT')}
    }
    TCP_connection(){
        const local_actor_host = this.config_file.LocalActorHost || process.env.MACHINE_QUGRIDS_LOCAL_ACTOR_HOST || '127.0.0.2'
        const local_actor_port = Number(this.config_file.LocalActorPort) || 5000
        const reconnect_delay_ms = Math.max(100, Number(process.env.MACHINE_QUGRIDS_LOCAL_ACTOR_RECONNECT_MS) || 1000)
        const event_title = (this.streaming == false) ? "LocalActor_data": "Stream_Actor_data";
        let reconnect_timer
        const schedule_reconnect = () => {
            if(reconnect_timer != undefined){
                return
            }
            reconnect_timer = setTimeout(() => {
                reconnect_timer = undefined
                connect_to_local_actor()
            }, reconnect_delay_ms)
        }
        const connect_to_local_actor = () => {
            let data_buffer = Buffer.alloc(0)
            let client = new net.Socket()
            client.setMaxListeners(0)
            let connection_closed = false
            const close_connection = (reason,error) => {
                if(connection_closed == true){
                    return
                }
                connection_closed = true
                data_buffer = Buffer.alloc(0)
                if(this.localsocket === client){
                    this.localsocket = undefined
                }
                if(client.destroyed == false){
                    client.destroy()
                }
                schedule_reconnect()
            }
            client.setNoDelay(true)
            client.setKeepAlive(true)
            this.localsocket = client
            client.connect(local_actor_port, local_actor_host)
            client.on('data',(data)=>{
                const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)
                const extracted = extract_json_messages(Buffer.concat([data_buffer, chunk]))
                data_buffer = extracted.remaining
                if(extracted.dropped_bytes > 0){
                    console.error('[LOCAL][JSON] dropped', extracted.dropped_bytes, 'bytes that never formed a complete JSON message')
                }
                for(const message of extracted.messages){
                    setImmediate(() => {
                        this.eventEmitter.emit(event_title,{
                            DataSource: 'JSON',
                            payload: message
                        });
                    });
                }
            })
            client.on('error',(e)=>{close_connection('error',e)})
            client.on('end', () => {close_connection('end')})
            client.on('close', () => {close_connection('close')});
        }
        connect_to_local_actor()
    }
    MQTT_connection(){ // subscribe to the local actor's topic; each MQTT message carries one JSON message
        const mqtt = require('mqtt')
        const broker_url = this.config_file.MQTT_BrokerURL || process.env.MACHINE_QUGRIDS_MQTT_BROKER_URL || 'mqtt://127.0.0.2:1883'
        const topic = this.config_file.MQTT_Topic || process.env.MACHINE_QUGRIDS_MQTT_TOPIC || 'sluf/pmu/json'
        const reconnect_delay_ms = Math.max(100, Number(process.env.MACHINE_QUGRIDS_LOCAL_ACTOR_RECONNECT_MS) || 1000)
        const event_title = (this.streaming == false) ? "LocalActor_data": "Stream_Actor_data";
        let reported_error = false
        const client = mqtt.connect(broker_url, {
            clientId: 'sluf-' + this.config_file.myID + '-' + process.pid,
            reconnectPeriod: reconnect_delay_ms,
            clean: true
        })
        client.on('connect', () => {
            reported_error = false
            client.subscribe(topic, {qos: 0}, (error) => {
                if(error != undefined){
                    console.error('[LOCAL][MQTT] subscribing to', topic, 'on', broker_url, 'failed:', error.message)
                }
            })
        })
        client.on('message', (message_topic, payload) => {
            const extracted = extract_json_messages(payload)
            if(extracted.messages.length === 0){
                console.error('[LOCAL][MQTT] message on', message_topic, 'is not a complete JSON object; dropped')
                return
            }
            for(const message of extracted.messages){
                setImmediate(() => {
                    this.eventEmitter.emit(event_title,{
                        DataSource: 'JSON',
                        payload: message
                    });
                });
            }
        })
        client.on('error', (error) => { // reported once per outage; the client keeps reconnecting
            if(reported_error === false){
                reported_error = true
                console.error('[LOCAL][MQTT]', broker_url, error.message)
            }
        })
        this.mqttClient = client
    }
}

module.exports= LocalActor_Connection
