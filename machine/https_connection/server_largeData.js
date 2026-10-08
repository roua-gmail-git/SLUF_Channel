
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const express = require('express');
const app = express();
const zlib = require('zlib');
const os = require('os');
const { Transform } = require('stream');

function resolve_transport_protocol(options){
    const protocol = typeof options === 'string' ? options : options?.transportProtocol ?? options?.protocol;
    const normalized_protocol = String(protocol ?? 'HTTPS').trim().toUpperCase();
    if(normalized_protocol !== 'HTTP' && normalized_protocol !== 'HTTPS'){
        throw new Error('Unsupported large-data communication transport: ' + normalized_protocol);
    }
    return normalized_protocol;
}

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

class ThrottleTransform extends Transform {
    constructor(bytesPerSecond) {
        super();
        this.bytesPerSecond = bytesPerSecond;
    }

    _transform(chunk, encoding, callback) {
        if (this.bytesPerSecond <= 0) {
            callback(undefined, chunk);
            return;
        }
        const delayMs = Math.ceil((chunk.length / this.bytesPerSecond) * 1000);
        setTimeout(() => callback(undefined, chunk), delayMs);
    }
}

function low_memory_device() {
    return os.totalmem() > 0 && os.totalmem() <= 1536 * 1024 * 1024;
}

function large_data_bytes_per_second() {
    const rawConfigured = process.env.MACHINE_QUGRIDS_LARGEDATA_BYTES_PER_SEC;
    const configured = Number(rawConfigured);
    if (Number.isFinite(configured) && configured >= 0 && rawConfigured != undefined) {
        return configured;
    }
    return low_memory_device() ? 128 * 1024 : 0;
}

function large_data_use_gzip() {
    const configured = process.env.MACHINE_QUGRIDS_LARGEDATA_GZIP;
    if (configured != undefined) {
        const normalized = String(configured).trim().toLowerCase();
        return normalized !== '0' &&
            normalized !== 'false' &&
            normalized !== 'no' &&
            normalized !== 'off';
    }
    return true;
}

class ServerOFlargeData{
    constructor(port,ip,eventEmitter,options){
        this.port=port
        this.ip=ip
        this.eventEmitter=eventEmitter
        this.transportProtocol = resolve_transport_protocol(options)
        this.createServer()
        this.events()
       
    }
    createServer(){
        let server
        if(this.transportProtocol === 'HTTP'){
          server = http.createServer(app)
        }else{
          const tls_paths = resolve_tls_server_paths()
          server = https.createServer({
            key: fs.readFileSync(tls_paths.key_path),
            cert: fs.readFileSync(tls_paths.cert_path)
          }, app)
        }
        server.listen(this.port,this.ip,() => {
            /* false && console.log(`Server for largeData is running at http://${this.ip}:${this.port}`); */ 
          });

    }
    events(){
      app.get('/SendFileData',(req, res) => {
        this.eventEmitter.emit('SendingFileData',({
          res,
          endId: req.query?.endId,
          fileName: req.query?.fileName
        }))})
      app.post('/StreamData',(req, res) => {
          this.postData(req)
        })
      }
     postData(req){
      let data = '';
      req.on('data', chunk => {
        data += chunk;
      });
  
      // When all data is received
      req.on('end', () => {
        /* false && console.log('Received data:', data.length, 'bytes'); */ 
        this.eventEmitter.emit('GotStreamData', (data))

      });
      req.on('error', err => {
        console.error('Error receiving data:', err);
      });
     } 
    sendBackdata(res, file){
        const useGzip = large_data_use_gzip();
        const headers = {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': useGzip
              ? 'attachment; filename="output.txt.gz"'
              : 'attachment; filename="output.txt"',
          };
        if (useGzip === true) {
          headers['Content-Encoding'] = 'gzip';
        }
        res.writeHead(200, headers);
          // Create a readable stream from the file
          const readStream = fs.createReadStream(file.path, {
            highWaterMark: 16 * 1024
          });
          let outputStream = readStream;
          const throttleRate = large_data_bytes_per_second();
          if (throttleRate > 0) {
            outputStream = outputStream.pipe(new ThrottleTransform(throttleRate));
          }
          if (useGzip === true) {
            outputStream = outputStream.pipe(zlib.createGzip({
              level: 1
            }));
          }
        
          // Pipe the read stream through gzip and then to the response
          outputStream.pipe(res);
        
          // Handle errors
          readStream.on('error', (err) => {
            console.error('Error reading file:', err);
            //res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('Internal Server Error');
          });
          outputStream.on('error', (err) => {
            console.error('Error sending file:', err);
            res.end('Internal Server Error');
          });
        
          res.on('close', () => {
            /* false && console.log('Response closed by client.'); */ 
          });
          
    }

}
module.exports= ServerOFlargeData
