
const crypto = require('crypto');
const fs = require('fs');
const { sha256Hex } = require('../signature/secp256k1');



function emit_hash_error(eventEmitter, error){
  if(eventEmitter != undefined && eventEmitter.listenerCount('error') > 0){
    eventEmitter.emit('error', error)
  }
}

function hashingFile(file,eventEmitter, emit_title){
  const prepareForRead = typeof file?.finalize_for_read === 'function'
    ? file.finalize_for_read()
    : Promise.resolve()

  prepareForRead.then(() => {
    // Path to the file to be hashed
    const filePath = file.path;
    
    // Create a readable stream
    const fileStream = fs.createReadStream(filePath);
    
    // Create a hash object
    const hash = crypto.createHash('sha256');
    
    // Pipe the file stream into the hash object
    fileStream.pipe(hash);
    
    // Handle the 'readable' event to get the hash digest
    hash.on('readable', () => {
      const data = hash.read();
      if (data) {
        /* false && console.log('File hash:', data.toString('hex')); */ 
        eventEmitter.emit(emit_title, (data.toString('hex')))
      }
    });
    
    // Handle errors
    fileStream.on('error', (err) => {
      console.error('Error reading file:', err);
      emit_hash_error(eventEmitter, err)
    });
    
    hash.on('error', (err) => {
      console.error('Error hashing file:', err);
      emit_hash_error(eventEmitter, err)
    });
  }).catch((err) => {
    console.error('Error preparing file for hashing:', err);
    emit_hash_error(eventEmitter, err)
  });
    
    

}
function hashingData(data,eventEmitter){
  let hash = sha256Hex(data);
  eventEmitter.emit('hashingdataISdone', (hash))                 

}

module.exports ={hashingFile,hashingData}
