'use strict';

/*
 * ECDSA-SHA256 over secp256k1. The native addon performs the elliptic-curve
 * arithmetic with libsecp256k1 while preserving the existing DER signature
 * encoding and provisioned keys. If the addon is unavailable, the original
 * Node/OpenSSL implementation remains the fallback.
 */

const crypto = require('crypto');
const path = require('path');

const CURVE = 'secp256k1';
const PRIVATE_KEY_BYTES = 32;

let native;
let nativeLoadError;

function loadNative() {
  if (native !== undefined || nativeLoadError !== undefined) return native;
  if (process.env.QUGRIDS_DISABLE_FAST_SECP256K1 === '1') {
    nativeLoadError = new Error('disabled by QUGRIDS_DISABLE_FAST_SECP256K1');
    return undefined;
  }
  try {
    native = require(path.join(__dirname, 'native', 'secp256k1.node'));
  } catch (error) {
    nativeLoadError = error;
    native = undefined;
  }
  return native;
}

function isAvailable() {
  return loadNative() !== undefined;
}

function privateKeyScalar(keyObject) {
  const jwk = keyObject.export({ format: 'jwk' });
  if (jwk.crv !== 'P-256K' && jwk.crv !== CURVE) {
    throw new Error(`Expected a ${CURVE} private key, received ${jwk.crv}`);
  }
  const scalar = Buffer.from(jwk.d, 'base64url');
  if (scalar.length === PRIVATE_KEY_BYTES) return scalar;
  if (scalar.length < PRIVATE_KEY_BYTES) {
    const padded = Buffer.alloc(PRIVATE_KEY_BYTES);
    scalar.copy(padded, PRIVATE_KEY_BYTES - scalar.length);
    return padded;
  }
  throw new Error(`secp256k1 private scalar must be ${PRIVATE_KEY_BYTES} bytes`);
}

function publicKeyPoint(keyObject) {
  const jwk = keyObject.export({ format: 'jwk' });
  if (jwk.crv !== 'P-256K' && jwk.crv !== CURVE) {
    throw new Error(`Expected a ${CURVE} public key, received ${jwk.crv}`);
  }
  const point = Buffer.alloc(65);
  point[0] = 0x04;
  for (const [component, offset] of [[jwk.x, 1], [jwk.y, 33]]) {
    const value = Buffer.from(component, 'base64url');
    if (value.length > 32) {
      throw new Error('secp256k1 public key coordinate is too long');
    }
    value.copy(point, offset + (32 - value.length));
  }
  return point;
}

const scalarCache = new WeakMap();
const pointCache = new WeakMap();

function cachedScalar(keyObject) {
  let scalar = scalarCache.get(keyObject);
  if (scalar === undefined) {
    scalar = privateKeyScalar(keyObject);
    scalarCache.set(keyObject, scalar);
  }
  return scalar;
}

function cachedPoint(keyObject) {
  let point = pointCache.get(keyObject);
  if (point === undefined) {
    point = publicKeyPoint(keyObject);
    pointCache.set(keyObject, point);
  }
  return point;
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

function sign(data, privateKeyObject) {
  const binding = loadNative();
  if (binding === undefined) {
    return crypto.sign('sha256', data, privateKeyObject);
  }
  return binding.sign(sha256(data), cachedScalar(privateKeyObject));
}

function verify(data, signature, publicKeyObject) {
  const binding = loadNative();
  if (binding === undefined) {
    return crypto.verify('sha256', data, publicKeyObject, signature);
  }
  return binding.verify(sha256(data), signature, cachedPoint(publicKeyObject));
}

module.exports = {
  CURVE,
  isAvailable,
  loadError: () => nativeLoadError,
  publicKeyPoint,
  privateKeyScalar,
  sign,
  verify,
};
