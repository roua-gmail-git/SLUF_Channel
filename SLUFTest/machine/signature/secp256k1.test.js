'use strict';

/*
 * The libsecp256k1 backend is only useful if it is indistinguishable from
 * OpenSSL on the wire. These tests pin that both ways -- a signature made by
 * either implementation must verify under the other -- using the keys already
 * provisioned in the repository, and pin that the SLUF machine signs and
 * validates its transactions and ACKs through it.
 *
 * node:crypto appears here only as the OpenSSL reference implementation the
 * results are compared against; the code under test never uses it.
 *
 *   node --test signature/secp256k1.test.js   (from SLUFTest/machine)
 */

const assert = require('node:assert/strict');
const openssl = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const os = require('node:os');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sluf-signature-test-'));
process.env.SLUF_RESULT_FILE = path.join(scratch, 'metrics.txt');
process.env.MACHINE_QUGRIDS_SKIP_SIGNATURES = '0';
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const secp256k1 = require('./secp256k1');

const MACHINE_DIR = path.join(__dirname, '..');
const machineFile = (...parts) => path.join(MACHINE_DIR, ...parts);

function provisionedKeys(index) {
  const pem = fs.readFileSync(machineFile('keys', `private${index}.pem`), 'utf8');
  const reference = openssl.createPrivateKey(pem);
  return {
    pem,
    reference,
    referencePublic: openssl.createPublicKey(reference),
    privateKey: secp256k1.privateKeyFromPem(pem),
  };
}

function metadataPublicKeys(fileName) {
  const metadata = JSON.parse(fs.readFileSync(machineFile(fileName), 'utf8'));
  return new Map(Object.values(metadata).slice(1).map((actor) => [actor.ID, actor.PublicKey]));
}

const MESSAGES = [
  'machine1' + Date.now() + 'a'.repeat(64),
  Buffer.alloc(0),
  openssl.randomBytes(1024),
];

// Fixed vectors: a throwaway key, a high-s signature OpenSSL produced for it,
// and the deterministic RFC 6979 signature libsecp256k1 must reproduce.
const VECTOR = {
  privateKey: Buffer.from('a111c06e0a76ba78d4be7cc55c3089fcf803ea2e68d69bf627a03ca513247c55', 'hex'),
  publicKey: Buffer.from('045c26f6194cef36323d0801db26a1571b8285810fc32554fdbaaa65994bfbd93a326898cb3aacfe802c80d39229967cfb81ea0db8dee938cbaac62b9adf38c7df', 'hex'),
  message: 'SLUF self-test',
  opensslHighS: Buffer.from('30460221009f0cfd3e15692a2f10d3d7096f9ad74c381cdadd1e84bd8f8a63b71aa2d71564022100c1ea7c2e2490e80c3978c715498578da6ddbf8f04d931dd62430044393b132d2', 'hex'),
  signature: '304502210082b2e5a69049d402b8712eb8b0872b0ef013f6920660daabc6ae9dbc9332e7a002203b83715145effcfab7d6811dd0cebe797528246ecf519ac5b841146c1504fb24',
};

test('SHA-256 matches the FIPS 180-4 vectors', () => {
  assert.equal(secp256k1.sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(secp256k1.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(
    secp256k1.sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
  );
  assert.equal(
    secp256k1.sha256Hex(
      'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu'
    ),
    'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1'
  );
  assert.equal(
    secp256k1.sha256Hex(Buffer.alloc(1000000, 'a')),
    'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'
  );
});

/* Every length across the padding boundaries (55/56/63/64 bytes and beyond),
 * strings and bytes alike, must digest exactly as OpenSSL does. */
test('SHA-256 agrees with OpenSSL for every length up to 300 bytes', () => {
  for (let length = 0; length <= 300; length += 1) {
    const bytes = openssl.randomBytes(length);
    assert.equal(
      secp256k1.sha256Hex(bytes),
      openssl.createHash('sha256').update(bytes).digest('hex'),
      `length ${length}`
    );
  }
  const text = 'Transaction: {"Requester":"machine2","Data":"qgEAIL7v"} é中';
  assert.equal(secp256k1.sha256Hex(text), openssl.createHash('sha256').update(text).digest('hex'));
});

test('the fixed vectors reproduce exactly', () => {
  assert.deepEqual(secp256k1.publicKeyFromPrivate(VECTOR.privateKey), VECTOR.publicKey);
  assert.equal(secp256k1.sign(VECTOR.message, VECTOR.privateKey).toString('hex'), VECTOR.signature);
  assert.equal(secp256k1.verify(VECTOR.message, Buffer.from(VECTOR.signature, 'hex'), VECTOR.publicKey), true);
  assert.equal(secp256k1.verify(VECTOR.message, VECTOR.opensslHighS, VECTOR.publicKey), true);
});

test('provisioned PEM keys parse to the same key OpenSSL reads', () => {
  for (const index of [1, 2, 3]) {
    const { reference, privateKey } = provisionedKeys(index);
    const jwk = reference.export({ format: 'jwk' });
    assert.deepEqual(privateKey, Buffer.from(jwk.d, 'base64url'), `private${index}.pem`);
    assert.deepEqual(secp256k1.publicKeyFromPrivate(privateKey), secp256k1.publicKeyFromJwk(jwk));
  }
});

/* A key file that does not belong to the machine that loads it would make all
 * of that machine's signatures fail at its peers, silently. */
test('each machine private key matches its public key in the metadata', () => {
  const checks = [
    ['metadata.json', 'machine1', 1],
    ['metadata.json', 'machine2', 2],
    ['metadata3.json', 'machine3', 3],
  ];
  for (const [fileName, machineId, index] of checks) {
    const publicKey = secp256k1.publicKeyFromJwk(metadataPublicKeys(fileName).get(machineId));
    assert.deepEqual(
      secp256k1.publicKeyFromPrivate(provisionedKeys(index).privateKey),
      publicKey,
      `keys/private${index}.pem vs ${machineId} in ${fileName}`
    );
  }
});

test('SEC1 PEM and JWK private keys parse too', () => {
  const { reference, privateKey } = provisionedKeys(1);
  assert.deepEqual(
    secp256k1.privateKeyFromPem(reference.export({ format: 'pem', type: 'sec1' })),
    privateKey
  );
  assert.deepEqual(secp256k1.privateKeyFromJwk(reference.export({ format: 'jwk' })), privateKey);
});

test('a libsecp256k1 signature verifies under OpenSSL', () => {
  const { privateKey, referencePublic } = provisionedKeys(1);
  for (const message of MESSAGES) {
    const signature = secp256k1.sign(message, privateKey);
    assert.equal(
      openssl.verify('sha256', Buffer.from(message), referencePublic, signature), true,
      'OpenSSL rejected a signature produced by libsecp256k1'
    );
  }
});

/* The one that would silently break interoperability: libsecp256k1 rejects
 * high-s signatures and OpenSSL emits them about half the time, so this needs
 * enough samples to be sure the normalisation in the addon is doing its job. */
test('OpenSSL signatures verify under libsecp256k1, including high-s', () => {
  const { reference, privateKey } = provisionedKeys(1);
  const publicKey = secp256k1.publicKeyFromPrivate(privateKey);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const message = openssl.randomBytes(64);
    const signature = openssl.sign('sha256', message, reference);
    assert.equal(
      secp256k1.verify(message, signature, publicKey), true,
      'libsecp256k1 rejected a signature produced by OpenSSL'
    );
  }
});

test('signatures round-trip, including keys that crossed a worker thread', () => {
  const { privateKey } = provisionedKeys(2);
  const publicKey = secp256k1.publicKeyFromPrivate(privateKey);
  for (const message of MESSAGES) {
    assert.equal(secp256k1.verify(message, secp256k1.sign(message, privateKey), publicKey), true);
  }
  // structuredClone turns a Buffer into a plain Uint8Array, as postMessage does.
  const clonedPrivate = structuredClone(privateKey);
  const clonedPublic = structuredClone(publicKey);
  assert.equal(Buffer.isBuffer(clonedPrivate), false);
  const signature = secp256k1.sign('payload', clonedPrivate);
  assert.equal(secp256k1.verify('payload', structuredClone(signature), clonedPublic), true);
});

test('a tampered message or signature is rejected', () => {
  const { privateKey } = provisionedKeys(1);
  const publicKey = secp256k1.publicKeyFromPrivate(privateKey);
  const message = Buffer.from('transaction payload', 'utf8');
  const signature = secp256k1.sign(message, privateKey);

  const tamperedMessage = Buffer.from(message);
  tamperedMessage[0] ^= 1;
  assert.equal(secp256k1.verify(tamperedMessage, signature, publicKey), false);

  const tamperedSignature = Buffer.from(signature);
  tamperedSignature[tamperedSignature.length - 1] ^= 1;
  assert.equal(secp256k1.verify(message, tamperedSignature, publicKey), false);

  // Garbage must be rejected, not throw.
  assert.equal(secp256k1.verify(message, Buffer.from('not a signature'), publicKey), false);
  assert.equal(secp256k1.verify(message, signature, Buffer.from('not a key')), false);
});

test('another key does not verify', () => {
  const one = provisionedKeys(1).privateKey;
  const two = provisionedKeys(2).privateKey;
  const message = 'transaction payload';
  assert.equal(
    secp256k1.verify(message, secp256k1.sign(message, one), secp256k1.publicKeyFromPrivate(two)),
    false
  );
});

test('invalid keys are refused when they are loaded', () => {
  const jwk = provisionedKeys(1).reference.export({ format: 'jwk' });
  const offCurve = Object.assign({}, jwk, { y: Buffer.alloc(32, 7).toString('base64url') });
  assert.throws(() => secp256k1.publicKeyFromJwk(offCurve), /invalid secp256k1 public key/);
  assert.throws(() => secp256k1.publicKeyFromJwk(Object.assign({}, jwk, { crv: 'P-256' })), /secp256k1 JWK/);
  assert.throws(() => secp256k1.publicKeyFromPrivate(Buffer.alloc(32)), /invalid secp256k1 private key/);

  const curveOrder = Buffer.from('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141', 'hex');
  assert.throws(() => secp256k1.publicKeyFromPrivate(curveOrder), /invalid secp256k1 private key/);

  const p256 = openssl.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  assert.throws(
    () => secp256k1.privateKeyFromPem(p256.export({ format: 'pem', type: 'pkcs8' })),
    /not on secp256k1/
  );
  assert.throws(() => secp256k1.privateKeyFromPem('not a key'), /PEM does not contain/);
});

test('the machine signs and validates transactions and ACKs through libsecp256k1', () => {
  const createTransaction = require(machineFile('transaction_creator'));
  const createReplie = require(machineFile('create_Replie'));
  const SignatureValidator = require(machineFile('signature_validator'));
  const metadataHash = require(machineFile('metadata_creator'));
  const { create_private_key, create_public_key } = require(machineFile('keys', 'key_creator'));

  const metadata = JSON.parse(fs.readFileSync(machineFile('metadata.json'), 'utf8'));
  const hash = metadataHash(Object.values(metadata));
  const publicKeys = metadataPublicKeys('metadata.json');
  const requesterKey = create_private_key(machineFile('keys', 'private2.pem'));
  const replierKey = create_private_key(machineFile('keys', 'private1.pem'));

  const requester = new createTransaction('machine2', requesterKey, hash, null);
  const transaction = JSON.parse(requester.transaction('1782907652518-1', Buffer.from('aa0100204bef', 'hex')));
  const requesterValidator = new SignatureValidator(create_public_key(publicKeys.get('machine2')));
  assert.equal(requesterValidator.validateSignature(transaction, 'Transaction', hash), true);
  assert.equal(
    requesterValidator.validateSignature(Object.assign({}, transaction, { Data: 'AAAA' }), 'Transaction', hash),
    false,
    'a transaction with altered Data must not validate'
  );
  assert.equal(
    new SignatureValidator(create_public_key(publicKeys.get('machine1'))).validateSignature(transaction, 'Transaction', hash),
    false,
    'a transaction must not validate under another machine key'
  );

  // OpenSSL agrees with the transaction signature, over the same message the machine signs.
  const signedMessage = transaction.Requester + transaction.Timestamp + transaction.Data + hash;
  assert.equal(
    openssl.verify('sha256', Buffer.from(signedMessage), provisionedKeys(2).referencePublic, Buffer.from(transaction.Signature, 'base64')),
    true
  );

  const replierValidator = new SignatureValidator(create_public_key(publicKeys.get('machine1')));
  const transactionHash = requester.transaction_hash(transaction);
  assert.equal(transactionHash, openssl.createHash('sha256').update(transaction.Requester + transaction.Timestamp + transaction.Data).digest('hex'));

  // Two machines: the ACK carries no Data. Three or more: it carries Data and the transaction hash.
  const replier = new createReplie(replierKey, 'machine1');
  const [, twoActorHash, twoActorAck] = replier.Replie(transaction, ['machine2']);
  assert.equal(twoActorHash, transactionHash);
  assert.equal(replierValidator.validateSignature(twoActorAck, 'ACK', transactionHash), true);
  const [, , multiActorAck] = replier.Replie(transaction, ['machine2', 'machine3']);
  assert.equal(multiActorAck.TransactionHash, transactionHash);
  assert.equal(replierValidator.validateSignature(multiActorAck, 'ACK Replier', multiActorAck.TransactionHash), true);
  assert.equal(replierValidator.validateSignature(twoActorAck, 'ACK', '00'.repeat(32)), false);
});
