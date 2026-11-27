const fs =require('fs')
const secp256k1 = require('../signature/secp256k1')

// create keys functions
// Keys are raw bytes for libsecp256k1: a 32-byte private key and a 65-byte uncompressed public key.


function create_public_key(PublicKey){// to create the public key out of a JWK format
    return secp256k1.publicKeyFromJwk(PublicKey)

}

function create_private_key(senderkey){ //to create the private key out of a JWK format or  a pem format
    let keydata = fs.readFileSync(senderkey, "utf8");
    if (senderkey.includes("pem")){
        return secp256k1.privateKeyFromPem(keydata)
    }
    return secp256k1.privateKeyFromJwk(JSON.parse(keydata))
}

module.exports= {create_public_key,create_private_key}
