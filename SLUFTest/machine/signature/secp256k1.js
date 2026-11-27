'use strict';

/*
 * ECDSA-SHA256 over secp256k1, via libsecp256k1. node:crypto is not used.
 *
 * The native addon does all the cryptography: the SHA-256 message digest,
 * signing, verification and key validation. This file only turns the key
 * formats SLUF provisions into the raw bytes libsecp256k1 works with:
 *
 *   private key  32-byte big-endian scalar   (from a PKCS#8 or SEC1 PEM, or a JWK)
 *   public key   65-byte uncompressed point  (from the JWK in metadata.json)
 *
 * Signatures are DER over SHA-256 of the message -- exactly what OpenSSL's
 * ECDSA-with-SHA256 produces -- so they remain interoperable with OpenSSL in
 * both directions and the provisioned keys are unchanged.
 *
 * There is no software fallback. OpenSSL has no optimised secp256k1 -- it
 * ships an assembly P-256 (ecp_nistz256) and nothing equivalent for this
 * curve -- so falling back to it costs 5.50 ms to sign and 4.44 ms to verify
 * on armv7, against 0.54 ms and 0.95 ms through this addon. Loading the addon
 * is therefore a hard requirement, and a missing or wrong-architecture binary
 * fails loudly at require time rather than quietly at run time.
 */

const path = require('path');

const CURVE = 'secp256k1';
const PRIVATE_KEY_BYTES = 32;
const ADDON_PATH = path.join(__dirname, 'native', 'secp256k1.node');

let native;
try {
  native = require(ADDON_PATH);
} catch (error) {
  throw new Error(
    `libsecp256k1 addon could not be loaded from ${ADDON_PATH}: ${error.message}\n` +
    'There is no fallback. Build it for this machine with:\n' +
    `  sh ${path.join(__dirname, 'native', 'build_secp256k1.sh')}\n` +
    'A "wrong ELF class" error means the shipped binary was built for another architecture.'
  );
}

// DER encodings of the two object identifiers an EC private key carries.
const OID_EC_PUBLIC_KEY = Buffer.from('2a8648ce3d0201', 'hex'); // 1.2.840.10045.2.1
const OID_SECP256K1 = Buffer.from('2b8104000a', 'hex'); // 1.3.132.0.10

/* Keys and signatures cross worker-thread boundaries, which turns a Buffer
 * into a plain Uint8Array; view it as a Buffer again without copying. */
function asBuffer(value, name) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError(`${name} must be a Buffer or Uint8Array`);
}

function messageBytes(data) {
  return typeof data === 'string' ? Buffer.from(data, 'utf8') : asBuffer(data, 'data');
}

function sha256(data) {
  return native.sha256(messageBytes(data));
}

function sha256Hex(data) {
  return sha256(data).toString('hex');
}

function sign(data, privateKey) {
  return native.sign(sha256(data), asBuffer(privateKey, 'privateKey'));
}

function verify(data, signature, publicKey) {
  return native.verify(
    sha256(data),
    asBuffer(signature, 'signature'),
    asBuffer(publicKey, 'publicKey')
  );
}

/* 65-byte uncompressed point for a private key; throws if the scalar is not a
 * valid secp256k1 private key. */
function publicKeyFromPrivate(privateKey) {
  return native.publicKeyFromPrivate(asBuffer(privateKey, 'privateKey'), false);
}

function leftPad32(value, name) {
  if (value.length > PRIVATE_KEY_BYTES) {
    throw new Error(`secp256k1 ${name} must be at most ${PRIVATE_KEY_BYTES} bytes`);
  }
  if (value.length === PRIVATE_KEY_BYTES) return value;
  const padded = Buffer.alloc(PRIVATE_KEY_BYTES);
  value.copy(padded, PRIVATE_KEY_BYTES - value.length);
  return padded;
}

// ---------------------------------------------------------------- JWK keys

function assertSecp256k1Jwk(jwk) {
  if (jwk == undefined || typeof jwk !== 'object') {
    throw new TypeError('JWK must be an object');
  }
  if (jwk.kty !== 'EC' || (jwk.crv !== CURVE && jwk.crv !== 'P-256K')) {
    throw new Error(`Expected an EC ${CURVE} JWK, received kty=${jwk.kty} crv=${jwk.crv}`);
  }
}

function jwkComponent(jwk, name) {
  if (typeof jwk[name] !== 'string' || jwk[name] === '') {
    throw new Error(`JWK is missing "${name}"`);
  }
  return leftPad32(Buffer.from(jwk[name], 'base64url'), `JWK "${name}"`);
}

/* 65-byte uncompressed point; throws if x/y is not a point on the curve. */
function publicKeyFromJwk(jwk) {
  assertSecp256k1Jwk(jwk);
  return native.publicKeyNormalize(Buffer.concat([
    Buffer.from([0x04]),
    jwkComponent(jwk, 'x'),
    jwkComponent(jwk, 'y'),
  ]));
}

function privateKeyFromJwk(jwk) {
  assertSecp256k1Jwk(jwk);
  const privateKey = jwkComponent(jwk, 'd');
  const derived = publicKeyFromPrivate(privateKey);
  if (jwk.x != undefined && jwk.y != undefined && !derived.equals(publicKeyFromJwk(jwk))) {
    throw new Error('JWK private key "d" does not match its public key "x"/"y"');
  }
  return privateKey;
}

// ---------------------------------------------------------------- PEM keys

/* One DER TLV starting at offset. Key structures are small, so lengths of up
 * to two bytes cover everything a valid key can contain. */
function readDer(der, offset, expectedTag) {
  if (offset + 2 > der.length) throw new Error('truncated DER');
  const tag = der[offset];
  if (expectedTag !== undefined && tag !== expectedTag) {
    throw new Error(`unexpected DER tag 0x${tag.toString(16)} (expected 0x${expectedTag.toString(16)})`);
  }
  let length = der[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const lengthBytes = length & 0x7f;
    if (lengthBytes < 1 || lengthBytes > 2 || start + lengthBytes > der.length) {
      throw new Error('unsupported DER length');
    }
    length = 0;
    for (let index = 0; index < lengthBytes; index += 1) {
      length = (length << 8) | der[start + index];
    }
    start += lengthBytes;
  }
  const end = start + length;
  if (end > der.length) throw new Error('truncated DER');
  return { tag, start, end, value: der.subarray(start, end) };
}

/* RFC 5915 ECPrivateKey:
 *   SEQUENCE { INTEGER 1, OCTET STRING privateKey,
 *              [0] namedCurve OID OPTIONAL, [1] BIT STRING publicKey OPTIONAL } */
function privateKeyFromEcPrivateKeyDer(der) {
  const sequence = readDer(der, 0, 0x30);
  const version = readDer(der, sequence.start, 0x02);
  if (version.value.length !== 1 || version.value[0] !== 1) {
    throw new Error('unsupported ECPrivateKey version');
  }
  const secret = readDer(der, version.end, 0x04);
  const privateKey = leftPad32(secret.value, 'private key');

  let embeddedPublicKey;
  for (let offset = secret.end; offset < sequence.end;) {
    const field = readDer(der, offset);
    if (field.tag === 0xa0) {
      if (!readDer(der, field.start, 0x06).value.equals(OID_SECP256K1)) {
        throw new Error(`EC private key is not on ${CURVE}`);
      }
    } else if (field.tag === 0xa1) {
      const bits = readDer(der, field.start, 0x03);
      if (bits.value.length < 2 || bits.value[0] !== 0) {
        throw new Error('malformed EC public key in private key');
      }
      embeddedPublicKey = bits.value.subarray(1);
    }
    offset = field.end;
  }

  const derived = publicKeyFromPrivate(privateKey);
  if (embeddedPublicKey !== undefined && !derived.equals(native.publicKeyNormalize(embeddedPublicKey))) {
    throw new Error('EC private key does not match its embedded public key');
  }
  return Buffer.from(privateKey);
}

/* RFC 5208 PrivateKeyInfo:
 *   SEQUENCE { INTEGER 0, SEQUENCE { OID ecPublicKey, OID secp256k1 },
 *              OCTET STRING ECPrivateKey } */
function privateKeyFromPkcs8Der(der) {
  const sequence = readDer(der, 0, 0x30);
  const version = readDer(der, sequence.start, 0x02);
  if (version.value.length !== 1 || version.value[0] !== 0) {
    throw new Error('unsupported PKCS#8 version');
  }
  const algorithm = readDer(der, version.end, 0x30);
  const keyType = readDer(der, algorithm.start, 0x06);
  if (!keyType.value.equals(OID_EC_PUBLIC_KEY)) {
    throw new Error('PKCS#8 key is not an EC key');
  }
  if (!readDer(der, keyType.end, 0x06).value.equals(OID_SECP256K1)) {
    throw new Error(`PKCS#8 EC key is not on ${CURVE}`);
  }
  return privateKeyFromEcPrivateKeyDer(readDer(der, algorithm.end, 0x04).value);
}

function pemBlock(pem, label) {
  const match = String(pem).match(
    new RegExp(`-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+)-----END ${label}-----`)
  );
  return match === null ? undefined : Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
}

/* 32-byte private key from "BEGIN PRIVATE KEY" (PKCS#8) or "BEGIN EC PRIVATE
 * KEY" (SEC1) PEM text. Encrypted keys are not supported. */
function privateKeyFromPem(pem) {
  const pkcs8 = pemBlock(pem, 'PRIVATE KEY');
  if (pkcs8 !== undefined) return privateKeyFromPkcs8Der(pkcs8);
  const sec1 = pemBlock(pem, 'EC PRIVATE KEY');
  if (sec1 !== undefined) return privateKeyFromEcPrivateKeyDer(sec1);
  throw new Error('PEM does not contain an unencrypted "PRIVATE KEY" or "EC PRIVATE KEY" block');
}

module.exports = {
  CURVE,
  privateKeyFromJwk,
  privateKeyFromPem,
  publicKeyFromJwk,
  publicKeyFromPrivate,
  sha256,
  sha256Hex,
  sign,
  verify,
};
