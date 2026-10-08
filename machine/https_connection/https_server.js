const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');

function resolve_tls_server_paths(){
    const key_path = process.env.MACHINE_QUGRIDS_TLS_KEY_PATH
        || path.join(__dirname, 'tls', 'server-key.pem');
    const cert_path = process.env.MACHINE_QUGRIDS_TLS_CERT_PATH
        || path.join(__dirname, 'tls', 'server-cert.pem');

    if (fs.existsSync(key_path) === false || fs.existsSync(cert_path) === false) {
        throw new Error(
            '[HTTPS] Missing TLS files.\n'
            + 'Expected key: ' + key_path + '\n'
            + 'Expected cert: ' + cert_path + '\n'
            + 'Set MACHINE_QUGRIDS_TLS_KEY_PATH and MACHINE_QUGRIDS_TLS_CERT_PATH if needed.'
        );
    }

    return { key_path, cert_path };
}

function resolve_transport_protocol(options){
    const protocol = typeof options === 'string' ? options : options?.transportProtocol ?? options?.protocol;
    const normalized_protocol = String(protocol ?? 'HTTPS').trim().toUpperCase();
    if(normalized_protocol !== 'HTTP' && normalized_protocol !== 'HTTPS'){
        throw new Error('Unsupported machine communication transport: ' + normalized_protocol);
    }
    return normalized_protocol;
}

class WorkerResponseProxy{
    constructor(worker, request_id){
        this.worker = worker;
        this.request_id = request_id;
        this.status_code = 202;
        this.headersSent = false;
    }

    status(status_code){
        this.status_code = status_code;
        return this;
    }

    json(payload){
        return this.send(JSON.stringify(payload), {
            'content-type': 'application/json; charset=utf-8'
        });
    }

    send(payload, headers){
        if (headers != undefined) {
            this.headers = Object.assign({}, this.headers || {}, headers);
        }
        if (payload != undefined && typeof payload === 'object' && Buffer.isBuffer(payload) === false) {
            this.headers = Object.assign({}, this.headers || {}, {
                'content-type': 'application/json; charset=utf-8'
            });
            return this.end(JSON.stringify(payload));
        }
        return this.end(payload);
    }

    writeHead(status_code, headers){
        this.status_code = status_code;
        this.headers = headers;
        return this;
    }

    end(payload){
        if (this.headersSent === true) {
            return this;
        }
        this.headersSent = true;
        this.worker.postMessage({
            type: 'response',
            id: this.request_id,
            statusCode: this.status_code,
            headers: this.headers,
            body: payload == undefined ? '' : payload
        });
        return this;
    }
}

class HttpsReplier{
    constructor(port, Replier_eventEmitter, myIP, myPublicKey, options){
        this.port = port;
        this.ip = myIP;
        this.eventsEmitter = Replier_eventEmitter;
        this.myPublic_key = myPublicKey;
        this.transportProtocol = resolve_transport_protocol(options);
        this.worker = undefined;
        this.closing = false;
        this.pending_live_events = [];
        this.pending_background_events = [];
        this.processing_events = false;
        this.create_server();
        this.get_requests();
    }

    enqueue_worker_event(item){
        if (item.kind === 'transaction' || item.kind === 'ack' || item.event === 'ReplierTOreplier_ACK') {
            this.pending_live_events.push(item);
        } else {
            this.pending_background_events.push(item);
        }
        this.drain_events();
    }

    drain_events(){
        if (
            this.processing_events === true ||
            (this.pending_live_events.length === 0 && this.pending_background_events.length === 0)
        ) {
            return;
        }
        this.processing_events = true;
        const item = this.pending_live_events.length > 0
            ? this.pending_live_events.shift()
            : this.pending_background_events.shift();
        setImmediate(() => {
            try{
                if (item.kind === 'transaction') {
                    this.eventsEmitter.emit('transaction_data', [
                        item.body,
                        {
                            sourceIp: item.sourceIp,
                            sourcePort: item.sourcePort
                        }
                    ]);
                } else if (item.kind === 'ack') {
                    this.eventsEmitter.emit('ACK_channel_data', {
                        rawData: item.rawData,
                        sourceIp: item.sourceIp,
                        sourcePort: item.sourcePort
                    });
                } else if (item.kind === 'control') {
                    this.emit_control_event(item);
                }
            }finally{
                this.processing_events = false;
                if (this.pending_live_events.length > 0 || this.pending_background_events.length > 0) {
                    this.drain_events();
                }
            }
        });
    }

    emit_control_event(control_event){
        switch(control_event.event){
            case 'ReplierTOreplier_ACK':
                this.eventsEmitter.emit('ReplierTOreplier_ACK', control_event.body);
                break;
            case 'END':
                // console.log(new Date().toISOString(), '[END_FLOW][https_server]', 'END control event received; emitting local END')
                this.eventsEmitter.emit('END', control_event.body);
                break;
            case 'got_RequesterFileHash':
                this.eventsEmitter.emit('got_RequesterFileHash', control_event.body);
                break;
            case 'got_ReplierFileHash':
                this.eventsEmitter.emit('got_ReplierFileHash', control_event.body);
                break;
            case 'CloseFile':
                this.eventsEmitter.emit('CloseFile');
                break;
            case 'auditor_Filehash':
                this.eventsEmitter.emit('auditor_Filehash', control_event.body);
                break;
            case 'AuditLineExclusions':
                this.eventsEmitter.emit('AuditLineExclusions', control_event.body);
                break;
        }
    }

    emit_response_event(message){
        const response = new WorkerResponseProxy(this.worker, message.id);
        if (message.event === 'Start_external_Auditor') {
            this.eventsEmitter.emit('Start_external_Auditor', [message.body, response]);
        }
        if (response.headersSent === false) {
            response.status(202).json({ status: 202 });
        }
    }

    get_requests(){
        this.worker.on('message', (message) => {
            if (message == undefined || typeof message !== 'object') {
                return;
            }
            if (message.type === 'event_batch' && Array.isArray(message.items)) {
                for (const item of message.items) {
                    this.enqueue_worker_event(item);
                }
                return;
            }
            if (message.type === 'transaction_batch' && Array.isArray(message.items)) {
                for (const item of message.items) {
                    this.enqueue_worker_event({
                        kind: 'transaction',
                        body: item.body,
                        sourceIp: item.sourceIp,
                        sourcePort: item.sourcePort
                    });
                }
                return;
            }
            if (message.type === 'ack_batch' && Array.isArray(message.items)) {
                for (const item of message.items) {
                    this.enqueue_worker_event({
                        kind: 'ack',
                        rawData: item.rawData,
                        sourceIp: item.sourceIp,
                        sourcePort: item.sourcePort
                    });
                }
                return;
            }
            if (message.type === 'control_batch' && Array.isArray(message.items)) {
                for (const item of message.items) {
                    this.enqueue_worker_event(item);
                }
                return;
            }
            if (message.type === 'response_event') {
                this.emit_response_event(message);
            }
        });
        this.worker.on('error', (error) => {
            console.error('https server worker error:', error.message);
        });
        this.worker.on('exit', (code) => {
            if (code !== 0 && this.closing !== true) {
                console.error('https server worker exited with code', code);
            }
        });
    }

    create_server(){
        const worker_data = {
            ip: this.ip,
            port: this.port,
            protocol: this.transportProtocol
        };
        if(this.transportProtocol === 'HTTPS'){
            const tls_paths = resolve_tls_server_paths();
            worker_data.keyPath = tls_paths.key_path;
            worker_data.certPath = tls_paths.cert_path;
        }
        this.worker = new Worker(path.join(__dirname, 'https_server_worker.js'), {
            workerData: worker_data
        });
    }

    close(){
        if (this.worker != undefined) {
            this.closing = true;
            return this.worker.terminate();
        }
        return Promise.resolve();
    }
}

module.exports = HttpsReplier;
