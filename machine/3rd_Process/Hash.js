
const { sha256Hex } = require('../signature/secp256k1');

function hashingData(data,eventEmitter){
  let hash = sha256Hex(data);
  eventEmitter.emit('hashingdataISdone', (hash))

}

module.exports ={hashingData}
