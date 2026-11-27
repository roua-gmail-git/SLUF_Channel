'use strict';

/*
 * The fast secp256k1 backend is only useful if it is indistinguishable from
 * the OpenSSL one on the wire. These tests pin that both ways: a signature
 * made by either implementation must verify under the other, using the keys
 * already provisioned in the repository.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const fast = require('./secp256k1');

const PRIVATE_KEY_PATH = path.join(
  __dirname, '..', 'B2', 'keys', 'private1.pem'
);

function keyPair() {
  const privateKey = crypto.createPrivateKey({
    key: fs.readFileSync(PRIVATE_KEY_PATH),
    format: 'pem',
    type: 'pkcs8',
  });
  return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
}

const MESSAGES = [
  Buffer.from('machine1' + Date.now() + 'a'.repeat(64), 'utf8'),
  Buffer.alloc(0),
  crypto.randomBytes(1024),
];

test('the fast backend reports whether it is present', () => {
  // Never a hard requirement: an unbuilt addon must degrade, not fail.
  assert.equal(typeof fast.isAvailable(), 'boolean');
  if (fast.isAvailable() === false) {
    console.log(`[secp256k1] addon unavailable, falling back: ${fast.loadError()?.message}`);
  }
});

test('a fast signature verifies under OpenSSL', { skip: !fast.isAvailable() }, () => {
  const { privateKey, publicKey } = keyPair();
  for (const message of MESSAGES) {
    const signature = fast.sign(message, privateKey);
    assert.equal(
      crypto.verify('sha256', message, publicKey, signature), true,
      'OpenSSL rejected a signature produced by libsecp256k1'
    );
  }
});

/* The one that would silently break interoperability: libsecp256k1 rejects
 * high-s signatures and OpenSSL emits them about half the time, so this needs
 * enough samples to be sure the normalisation in the addon is doing its job. */
test('OpenSSL signatures verify under the fast backend, including high-s', { skip: !fast.isAvailable() }, () => {
  const { privateKey, publicKey } = keyPair();
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const message = crypto.randomBytes(64);
    const signature = crypto.sign('sha256', message, privateKey);
    assert.equal(
      fast.verify(message, signature, publicKey), true,
      'libsecp256k1 rejected a signature produced by OpenSSL'
    );
  }
});

test('the fast backend round-trips its own signatures', { skip: !fast.isAvailable() }, () => {
  const { privateKey, publicKey } = keyPair();
  for (const message of MESSAGES) {
    assert.equal(fast.verify(message, fast.sign(message, privateKey), publicKey), true);
  }
});

test('a tampered message or signature is rejected', { skip: !fast.isAvailable() }, () => {
  const { privateKey, publicKey } = keyPair();
  const message = Buffer.from('transaction payload', 'utf8');
  const signature = fast.sign(message, privateKey);

  const tamperedMessage = Buffer.from(message);
  tamperedMessage[0] ^= 1;
  assert.equal(fast.verify(tamperedMessage, signature, publicKey), false);

  const tamperedSignature = Buffer.from(signature);
  tamperedSignature[tamperedSignature.length - 1] ^= 1;
  assert.equal(fast.verify(message, tamperedSignature, publicKey), false);

  // Garbage must be rejected, not throw.
  assert.equal(fast.verify(message, Buffer.from('not a signature'), publicKey), false);
});

test('another key does not verify', { skip: !fast.isAvailable() }, () => {
  const { privateKey } = keyPair();
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const message = Buffer.from('transaction payload', 'utf8');

  assert.equal(fast.verify(message, fast.sign(message, privateKey), other.publicKey), false);
  assert.equal(
    fast.verify(message, fast.sign(message, other.privateKey), keyPair().publicKey),
    false
  );
});

test('the derived public key matches the one OpenSSL derives', { skip: !fast.isAvailable() }, () => {
  const { privateKey, publicKey } = keyPair();
  const point = fast.publicKeyPoint(publicKey);
  const jwk = publicKey.export({ format: 'jwk' });

  assert.equal(point.length, 65);
  assert.equal(point[0], 0x04);
  assert.deepEqual(point.subarray(1, 33), Buffer.from(jwk.x, 'base64url'));
  assert.deepEqual(point.subarray(33), Buffer.from(jwk.y, 'base64url'));
  assert.equal(fast.privateKeyScalar(privateKey).length, 32);
});

