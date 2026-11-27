'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');

test('three HTTPS machines process PMU windows and recover from missing signed records', { timeout: 40000 }, async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sluf-runtime-test-'));
  const metadata = structuredClone(require('../metadata.json'));
  for (let index = 1; index <= 3; index += 1) {
    metadata[`DataActor${index}`].IP = `127.89.${process.pid % 200}.${index}`;
  }
  const metadataPath = path.join(scratch, 'metadata.json');
  fs.writeFileSync(metadataPath, JSON.stringify(metadata));
  const messages = [];
  const children = [];
  const logs = [];
  t.after(async () => {
    await Promise.all(children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      process.kill(-child.pid, 'SIGTERM');
      await exited;
    }));
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  for (let index = 1; index <= 3; index += 1) {
    const cwd = path.join(scratch, `machine${index}`);
    fs.mkdirSync(cwd);
    const child = fork(path.join(__dirname, 'fixtures', 'runtime_machine.js'), [String(index)], {
      cwd, detached: true,
      env: { ...process.env,
        SLUF_SMOKE_METADATA: metadataPath,
        SLUF_RESULT_FILE: path.join(cwd, 'metrics.txt'),
        MACHINE_QUGRIDS_TMP_DIR: path.join(cwd, 'tmp'),
        MACHINE_QUGRIDS_SKIP_SIGNATURES: '0',
        MACHINE_QUGRIDS_WORKER_POOL_SIZE: '1',
        MACHINE_QUGRIDS_AFFINITY_WARNINGS: '0',
        MACHINE_QUGRIDS_LARGEDATA_BYTES_PER_SEC: '0',
        MACHINE_QUGRIDS_LARGEDATA_GZIP: '0',
        SOFT_RULES_LOG_REJECTIONS: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });
    children.push(child);
    child.on('message', (message) => messages.push(message));
    child.stdout.on('data', (chunk) => logs.push(String(chunk)));
    child.stderr.on('data', (chunk) => logs.push(String(chunk)));
  }
  async function until(predicate, description) {
    const deadline = Date.now() + 12000;
    while (!predicate()) {
      assert.ok(children.every((child) => child.exitCode === null && child.signalCode === null), logs.join(''));
      assert.ok(Date.now() < deadline, description + '\n' + JSON.stringify(messages) + '\n' + logs.join(''));
      await delay(20);
    }
  }
  await until(() => messages.filter((message) => message.event === 'ready').length === 3, 'machines did not start');
  const metricFile = (index) => path.join(scratch, `machine${index}`, 'metrics.txt');
  const countAcks = () => fs.existsSync(metricFile(1))
    ? fs.readFileSync(metricFile(1), 'utf8').split('\n').filter((line) => line.startsWith('ack_creation_ms ')).length
    : 0;

  children[1].send({ command: 'feed' });
  await until(() => countAcks() >= 8, 'first window transactions did not reach machine1');
  await delay(400);
  children[1].send({ command: 'end' });
  await until(() => messages.filter((message) => message.event === 'hash').length >= 3, 'first window did not produce hashes');
  const first = messages.filter((message) => message.event === 'hash').slice(0, 3);
  assert.equal(new Set(first.map((message) => message.endId)).size, 1);
  // Initial logs may differ while ACKs are reconciled; every machine must
  // finish with the same closed records, through either matching hashes or audit.
  await until(() => children.every((_, offset) => fs.readdirSync(path.join(scratch, `machine${offset + 1}/Files/Closed/masterFiles`)).length >= 1),
    'first window was not closed on every machine');
  const closedHash = (index) => {
    const folder = path.join(scratch, `machine${index}/Files/Closed/fileHashes`);
    return fs.readdirSync(folder).map((name) => fs.readFileSync(path.join(folder, name), 'utf8'));
  };
  assert.equal(new Set([1, 2, 3].map((index) => closedHash(index)[0])).size, 1);

  children[1].send({ command: 'feed' });
  await until(() => countAcks() >= 16, 'second window transactions did not reach machine1');
  await delay(400);
  children[2].send({ command: 'damage' });
  await until(() => messages.some((message) => message.event === 'damage-ready'), 'fault injection was not armed');
  children[1].send({ command: 'end' });
  await until(() => messages.some((message) => message.event === 'fault-injected'), 'missing-record fault was not injected');
  const secondId = messages.find((message) => message.event === 'fault-injected').endId;
  await until(() => messages.filter((message) => message.event === 'audited' && message.endId === secondId).length === 3,
    'all machines must complete the internal audit');
  const audited = messages.filter((message) => message.event === 'audited' && message.endId === secondId);
  assert.equal(new Set(audited.map((message) => message.fileHash)).size, 1);
  await until(() => children.every((_, offset) => fs.readdirSync(path.join(scratch, `machine${offset + 1}/Files/Closed/masterFiles`)).length >= 2),
    'audited window did not close on every machine');
  for (let index = 1; index <= 3; index += 1) {
    const summaries = path.join(scratch, `machine${index}/Files/Auditor_Files/Summaries`);
    const files = fs.readdirSync(summaries).filter((name) => name.endsWith('.txt'));
    const summary = files.map((name) => fs.readFileSync(path.join(summaries, name), 'utf8')).join('\n');
    for (const machine of ['machine1', 'machine2', 'machine3']) {
      assert.ok(summary.includes(`Internal Judge Line Differences (${machine})`), `machine${index} lost ${machine}'s report`);
    }
  }
  assert.doesNotMatch(logs.join(''), /worker error|MODULE_NOT_FOUND|EADDRINUSE|rejected by|Unhandled|TypeError|ReferenceError/i);
});
