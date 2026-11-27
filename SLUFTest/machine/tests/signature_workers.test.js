'use strict';

const assert = require('node:assert/strict');
const { fork, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const test = require('node:test');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sluf-worker-test-'));
process.env.SLUF_RESULT_FILE = path.join(scratch, 'metrics.txt');
process.env.MACHINE_QUGRIDS_SKIP_SIGNATURES = '0';
process.env.MACHINE_QUGRIDS_TMP_DIR = path.join(scratch, 'tmp');
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const secp256k1 = require('../signature/secp256k1');
const Transaction = require('../transaction_creator');
const Replie = require('../create_Replie');
const metadataHash = require('../metadata_creator');
const { create_private_key, create_public_key } = require('../keys/key_creator');
const machineDir = path.resolve(__dirname, '..');
const metadata = require('../metadata.json');
const actors = Object.values(metadata).filter((actor) => actor.ID);
const hash = metadataHash(Object.values(metadata));
const privateKey = (index) => create_private_key(path.join(machineDir, 'keys', `private${index}.pem`));
const publicKeys = Object.fromEntries(actors.map((actor) => [actor.ID, create_public_key(actor.PublicKey).toString('hex')]));

function workerClient(t, filename, data, child = false) {
  const filenamePath = path.join(machineDir, 'main_tasks', 'events', filename);
  const worker = child
    ? fork(filenamePath, [], {
      env: { ...process.env, MACHINE_QUGRIDS_PROCESS_WORKER_DATA: JSON.stringify(data) },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc']
    })
    : new Worker(filenamePath, { workerData: data });
  const pending = new Map();
  const notifications = [];
  let nextId = 0;
  worker.on('message', (message) => {
    const request = pending.get(message.id);
    if (!request) {
      notifications.push(message);
      return;
    }
    pending.delete(message.id);
    if (message.ok) request.resolve(message.result);
    else request.reject(new Error(message.error));
  });
  worker.on('error', (error) => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  });
  worker.on('exit', (code) => {
    for (const request of pending.values()) request.reject(new Error(`worker exited: ${code}`));
    pending.clear();
  });
  t.after(async () => {
    if (!child) {
      await worker.terminate();
    } else if (worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, 'exit');
      worker.kill();
      await exited;
    }
  });
  return {
    notifications,
    run(type, payload) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        if (child) worker.send({ id, type, payload });
        else worker.postMessage({ id, type, payload });
      });
    }
  };
}

for (const count of [2, 3]) {
  test(`${count}-machine workers sign transactions and ACKs and reject tampering`, { timeout: 15000 }, async (t) => {
    const outgoing = workerClient(t, 'outgoing_transaction_worker.js', {
      senderId: 'machine2', senderPrivateKeyHex: privateKey(2).toString('hex'),
      metadataHash: hash, streaming: false, softRulesConfig: { enabled: false }
    });
    const incoming = workerClient(t, 'transaction_processor_worker.js', {
      replierId: 'machine1', replierPrivateKeyHex: privateKey(1).toString('hex'),
      requesterPublicKeysById: { machine2: publicKeys.machine2 },
      metadataHash: hash, requestersCount: count - 1, streaming: false,
      softRulesConfig: { enabled: false }
    });
    const acknowledgements = workerClient(t, 'ack_processor_worker.js', {
      replierPublicKeysById: { machine1: publicKeys.machine1 },
      requestersCount: count - 1, streaming: false, softRulesConfig: { enabled: false }
    });
    const payload = Buffer.from('aa0100204bef', 'hex');
    const outgoingResult = await outgoing.run('process_outgoing_transaction', {
      data: { DataSource: 'PMU', payload }, timestamp: String(Date.now()), remoteIds: ['machine1']
    });
    assert.equal(outgoingResult.transactionRulesOk, true);
    const incomingResult = await incoming.run('process_transaction', { data: outgoingResult.wires[0].wireTransaction });
    assert.equal(incomingResult.transactionRulesOk, true);
    assert.equal(incomingResult.transactionSignatureOk, true);
    assert.equal(incomingResult.ackRulesOk, true);
    assert.ok(incoming.notifications.some((message) => message.type === 'validated_transaction_metric'));
    const ackResult = await acknowledgements.run('process_ack', {
      recieved_data: incomingResult.ackString,
      transaction: { transaction: outgoingResult.transaction, payloadForLocalActor: payload }
    });
    assert.equal(ackResult.ackRulesOk, true);
    assert.equal(ackResult.ackSignatureOk, true);

    const tampered = JSON.parse(outgoingResult.wires[0].wireTransaction);
    tampered.transaction.Data = 'AAAA';
    const rejected = await incoming.run('process_transaction', { data: JSON.stringify(tampered) });
    assert.equal(rejected.transactionSignatureOk, false);
    const badAck = JSON.parse(incomingResult.ackString);
    badAck.Signature = Buffer.from('invalid signature').toString('base64');
    const rejectedAck = await acknowledgements.run('process_ack', {
      recieved_data: badAck,
      transaction: { transaction: outgoingResult.transaction, payloadForLocalActor: payload }
    });
    assert.equal(rejectedAck.ackSignatureOk, false);
    if (count === 3) {
      const forwarded = await acknowledgements.run('validate_ack', { rawData: incomingResult.ackString });
      assert.equal(forwarded.ackSignatureOk, true);
    }
    const metrics = fs.readFileSync(process.env.SLUF_RESULT_FILE, 'utf8');
    for (const name of ['transaction_creation_ms', 'transaction_validation_ms', 'ack_creation_ms']) {
      assert.match(metrics, new RegExp(name + ' '));
    }
  });
}

test('parallel judge processes keep hashes, findings, and signed records in the right windows', { timeout: 15000 }, async (t) => {
  function fixture(label) {
    const tx = new Transaction('machine2', privateKey(2), hash);
    const acks = [new Replie(privateKey(1), 'machine1'), new Replie(privateKey(3), 'machine3')];
    const records = (offset) => {
      const transaction = JSON.parse(tx.transaction(`${Date.now() - 1000}-${offset}`, Buffer.from(label + offset)));
      return [transaction, ...acks.map((ack) => ack.Replie(transaction, { length: 2 })[2])];
    };
    const trusted = records(1);
    const fresh = records(2);
    const bad = { ...records(3)[0], Data: Buffer.from('tampered-' + label).toString('base64') };
    const file = (suffix, contents = '') => {
      const filename = path.join(scratch, label + '-' + suffix + '.txt');
      fs.writeFileSync(filename, contents);
      return { name: label + '-' + suffix, path: filename };
    };
    const lines = (items) => items.map((item) => JSON.stringify(item)).join('\n') + '\n';
    const base = file('trusted', lines(trusted));
    const newLines = file('new', lines([...fresh, bad]));
    return {
      expected: trusted.concat(fresh),
      payload: {
        endId: label,
        mergedFile: { ...file('merged'), trustedBaseFilePath: base.path, streamNewLinesPath: newLines.path },
        auditorFile: file('auditor'),
        summaryFile: file('summary', label + ' earlier report\n')
      }
    };
  }
  const fixtures = [fixture('window-A'), fixture('window-B')];
  const data = { metadataHash: hash, machineIDS: actors.map((actor) => actor.ID),
    metadataFileLog: actors, streaming: false, softRulesConfig: { enabled: false }, myID: 'machine1' };
  const workers = fixtures.map(() => workerClient(t, 'internal_judge_worker.js', data, true));
  const results = await Promise.all(workers.map((worker, index) => worker.run('run_internal_judge', fixtures[index].payload)));
  for (let index = 0; index < fixtures.length; index += 1) {
    const { payload, expected } = fixtures[index];
    const output = fs.readFileSync(payload.auditorFile.path, 'utf8');
    assert.equal(results[index].endId, payload.endId);
    assert.equal(results[index].fileHash, secp256k1.sha256Hex(output));
    assert.deepEqual(output.trim().split('\n').map(JSON.parse), expected);
    const summary = fs.readFileSync(payload.summaryFile.path, 'utf8');
    assert.match(summary, new RegExp(payload.endId + ' earlier report'));
    assert.match(summary, /Signature_errors:/);
    assert.doesNotMatch(summary, new RegExp(fixtures[1 - index].payload.endId + ' earlier report'));
  }
  assert.match(fs.readFileSync(process.env.SLUF_RESULT_FILE, 'utf8'), /third_process_dispute_resolution_ms /);
});

test('a missing native addon fails explicitly instead of falling back to OpenSSL', () => {
  const missing = path.join(scratch, 'missing-addon');
  fs.mkdirSync(missing);
  fs.copyFileSync(path.join(machineDir, 'signature', 'secp256k1.js'), path.join(missing, 'secp256k1.js'));
  const result = spawnSync(process.execPath, ['-e', 'require(process.argv[1])', path.join(missing, 'secp256k1.js')], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /libsecp256k1 addon could not be loaded/);
  assert.match(result.stderr, /There is no fallback/);
});
