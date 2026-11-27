const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path_module = require('path');
var events = require('events');
const app = express();
const { Readable } = require('stream');

const zlib = require('zlib');
const { SerialStreamAppender } = require('../3rd_Process/StreamingAuditMerge');

function resolve_transport_protocol(options){
    const protocol = typeof options === 'string' ? options : options?.transportProtocol ?? options?.protocol;
    const normalized_protocol = String(protocol ?? 'HTTPS').trim().toUpperCase();
    if(normalized_protocol !== 'HTTP' && normalized_protocol !== 'HTTPS'){
        throw new Error('Unsupported large-data communication transport: ' + normalized_protocol);
    }
    return normalized_protocol;
}

function resolve_tls_client_options(){
    const reject_unauthorized_value = process.env.MACHINE_QUGRIDS_TLS_REJECT_UNAUTHORIZED;
    const reject_unauthorized =
        reject_unauthorized_value == undefined
            ? false
            : String(reject_unauthorized_value).toLowerCase() === 'true';

    const ca_path = process.env.MACHINE_QUGRIDS_TLS_CA_PATH
        || path_module.join(__dirname, 'tls', 'server-cert.pem');

    return {
        rejectUnauthorized: reject_unauthorized,
        caPath: fs.existsSync(ca_path) === true ? ca_path : undefined
    };
}

function audit_receive_dir(){
    const configured = process.env.MACHINE_QUGRIDS_AUDIT_RECEIVE_DIR;
    const dir = configured != undefined && configured.trim() !== ''
      ? configured.trim()
      : './Files/Auditor_Files/beforeMerging';
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}


class ClientOFlargeData{
	    constructor(eventEmitter, options){
	        this.eventEmitter=eventEmitter
	        this.transportProtocol = resolve_transport_protocol(options)
	        this.transport = this.transportProtocol === 'HTTP' ? http : https
        const agent_options = {
          keepAlive: true
        }
        if(this.transportProtocol === 'HTTPS'){
          const tls_options = resolve_tls_client_options()
          agent_options.rejectUnauthorized = tls_options.rejectUnauthorized
          if(tls_options.caPath != undefined){
            agent_options.ca = fs.readFileSync(tls_options.caPath)
          }
	        }
	        this.agent = new this.transport.Agent(agent_options)
	        this.streamAppenders = new Map()
	    }
	    
		    send_getlargeData(ip,port,path,file_name,endId,sourceFileName,remoteId,receiveOptions){// sending get request to the others to get their data
		      if(receiveOptions?.streamToFile == undefined){
		        throw new Error('Large audit data must be received through the streaming merge path');
		      }
		      var options =this.create_fileoptions(path,ip,port,'GET',endId,sourceFileName)
		      this.get_request(options,file_name,remoteId,sourceFileName,endId,receiveOptions);
		    }
		    get_request(options,file_name,remoteId,sourceFileName,endId,receiveOptions = {}){
	      // Make an HTTP request
	      const req = this.transport.request(options, (res) => {
	        if (Number(res.statusCode) >= 400) {
	          console.error('Large data request failed with status:', res.statusCode);
	          res.resume();
	          return;
	        }
	        // Check for gzip encoding
	        const encoding = res.headers['content-encoding'];
		        if (receiveOptions?.streamToFile != undefined) {
		          this.stream_response_to_file(res, receiveOptions.streamToFile, {
		            remoteId,
		            sourceFileName,
		            endId,
		            newLinesFilePath: receiveOptions.newLinesFilePath,
		            trustedBaseFilePath: receiveOptions.trustedBaseFilePath
		          }, encoding);
	          return;
	        }
	          const file_path = path_module.join(audit_receive_dir(), file_name)

        if (encoding === 'gzip') {
          /* false && console.log('Response is gzip encoded.'); */ 
      
          // Create a writable stream to save the file
          const fileStream = fs.createWriteStream(file_path+'.txt.gz');
      
          // Pipe the response stream to the writable stream
          res.pipe(fileStream);
      
	          fileStream.on('finish', () => {
	            /* false && console.log('File received and saved in a zip form.'); */
	             this.eventEmitter.emit('Got_fileData',({
	              filePath: file_path,
	              remoteId,
	              sourceFileName,
	              endId
	            }))
            // Decompress the file after receiving
           /* fs.createReadStream(file_path+'.txt.gz')
              .pipe(zlib.createGunzip())
              .pipe(fs.createWriteStream(file_path+'.txt'))
              .on('finish', () => {
// false && console.log('File decompressed.', file_path);
              });*/
          });
      
          fileStream.on('error', (err) => {
            console.error('Error writing to file:', err);
          });
      
        } else {
          const fileStream = fs.createWriteStream(file_path + '.txt');
          res.pipe(fileStream);
          fileStream.on('finish', () => {
            this.eventEmitter.emit('Got_fileData',({
              filePath: file_path,
              remoteId,
              sourceFileName,
              endId
            }))
          });
          fileStream.on('error', (err) => {
            console.error('Error writing to file:', err);
          });
        }
        res.on('end', () => {
          /* false && console.log('No more data in response client large data get req',file_name); */ 
        
        });
      });

      req.on('error', (err) => {
        console.error('Request error:', err);
      });
      
      // End the request
      req.end();
      
      

	    }
	    stream_appender_for(filePath){
	      let appender = this.streamAppenders.get(filePath)
	      if(appender == undefined){
	        appender = new SerialStreamAppender(filePath)
	        this.streamAppenders.set(filePath, appender)
	      }
	      return appender
	    }
		    stream_response_to_file(res, filePath, metadata, contentEncoding){
		      this.stream_appender_for(filePath)
		        .append(res, {
		          contentEncoding,
		          newLinesFilePath: metadata?.newLinesFilePath,
		          trustedBaseFilePath: metadata?.trustedBaseFilePath
		        })
		        .then((streamResult) => {
		          this.eventEmitter.emit('Got_fileData', {
		            filePath,
		            remoteId: metadata?.remoteId,
		            sourceFileName: metadata?.sourceFileName,
			            endId: metadata?.endId,
			            streamedToFile: true,
			            newLinesFilePath: metadata?.newLinesFilePath,
			            trustedBaseFilePath: metadata?.trustedBaseFilePath,
			            writtenLines: streamResult?.writtenLines,
		            skippedDuplicateLines: streamResult?.skippedDuplicateLines,
		            auditLineDifference: streamResult?.auditLineDifference
		          })
		        })
	        .catch((err) => {
	          console.error('Error streaming large data into merge file:', err.message)
	          this.eventEmitter.emit('LargeDataReceiveError', {
	            error: err.message,
	            remoteId: metadata?.remoteId,
	            sourceFileName: metadata?.sourceFileName,
	            endId: metadata?.endId,
	            filePath
	          })
	        })
	    }
	    send_postlargeData(ip,port,path,data){// sending get request to the others to get their data
	      var options =this.create_dataoptions(path,ip,port,'POST',data)
	      this.post_request(options,data);
    }
    post_request(options,data){
      const req = this.transport.request(options, res => {
       /* let responseData = '';
      
        res.on('data', chunk => {
          responseData += chunk;
        });
      
        res.on('end', () => {
// false && console.log('Server response:', responseData);
        });*/
      });
      
      // Handle request errors
      req.on('error', err => {
        console.error('Request error:', err);
      });
      
      // Send the large string
      req.write(data);
      req.end();
      

    }

    create_fileoptions(path,ip,port,request_type,endId,sourceFileName){
        const query = new URLSearchParams()
        if(endId != undefined){
          query.set('endId', endId)
        }
        if(sourceFileName != undefined){
          query.set('fileName', sourceFileName)
        }
        const queryString = query.toString()
        var options = {
            hostname:ip,
            port:   port,
            path: '/'+path + (queryString.length > 0 ? '?' + queryString : ''),
	            method: request_type,
	            headers: {
	              'Accept': 'application/octet-stream',
	              'Accept-Encoding': 'gzip',
	            },
	            agent: this.agent
	           };
           return options
    }
    create_dataoptions(path,ip,port,request_type,data){
        var options = {
            hostname:ip,
            port:   port,
            path: '/'+path,
            method: request_type,
            headers: {
              'Content-Type': 'text/plain',
              'Content-Length': Buffer.byteLength(data)
            },
            agent: this.agent
           };
           return options
    }

}

module.exports= ClientOFlargeData
