'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');

const File = require('../File_Management');
const ProcessFiles = require('../process_Files');
const RequiredFolders = require('../runtime/RequiredFolders');
const { handling_FileHash_events } = require('../main_tasks/events/requester_events');

const originalCwd = process.cwd();
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sluf-audit-test-'));
process.chdir(scratch);
RequiredFolders.ensureAll();
test.after(() => {
  process.chdir(originalCwd);
  fs.rmSync(scratch, { recursive: true, force: true });
});

function master(name, endId = name) {
  const file = new File('Ended', name);
  file.endId = endId;
  return file;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for the audit event');
    await delay(5);
  }
}

test('summaries retain earlier reports when reused, audited, or reopened', async () => {
  const files = new ProcessFiles(File, 'summary-test');
  const window = master('summary-window');
  const summary = files.create_summaryFileFor(window);
  summary.append_to_file('remote report');
  const audit = files.create_auditor_summaryFilesFor(window);
  assert.equal(audit.summaryFile, summary);
  audit.summaryFile.append_to_file('local report');
  await summary.finalize_for_read();

  const reopened = new ProcessFiles(File, 'summary-test').create_summaryFileFor(window);
  reopened.append_to_file('judge findings');
  await reopened.finalize_for_read();
  assert.equal(fs.readFileSync(summary.path, 'utf8'), 'remote report\nlocal report\njudge findings\n');
  assert.equal(reopened.endId, window.endId);
});

test('audit exclusions update the live file without rewriting ended or merged files', async () => {
  const files = new ProcessFiles(File, 'exclusion-test');
  files.create_masterfile_under_modifications();
  files.masterfile_after_END = master('excluded-ended');
  files.create_mergedFileFor(files.masterfile_after_END);
  const all = [files.masterfile_under_modifications, files.masterfile_after_END, files.mergedFile];
  for (const file of all) {
    file.append_to_file('remove-me');
    file.append_to_file('keep-me');
    await file.finalize_for_read();
  }
  await files.register_audit_line_exclusions(['remove-me']);
  assert.equal(fs.readFileSync(all[0].path, 'utf8'), 'keep-me\n');
  for (const file of all.slice(1)) {
    assert.equal(fs.readFileSync(file.path, 'utf8'), 'remove-me\nkeep-me\n');
  }
});

test('overlapping file collection keeps each window in its own merged file', { timeout: 10000 }, async () => {
  const files = new ProcessFiles(File, 'merge-test');
  const a = master('merge-A');
  const b = master('merge-B');
  fs.writeFileSync(a.path, '{"window":"A"}\n');
  fs.writeFileSync(b.path, '{"window":"B"}\n');
  const windows = new Map([[a.endId, a], [b.endId, b]]);
  const secondProcess = {
    get_filehash_packet: (endId) => ({ fileHash: 'local', masterFile: windows.get(endId) }),
    get_master_file_by_end_id: (endId) => windows.get(endId)
  };
  const requests = [];
  const client = { send_getlargeData: (...args) => requests.push({ endId: args[4], options: args[7] }) };
  const remotes = [{ replier_name: 'machine2', replierIP: '127.0.0.2', send_requests() {} }];
  const requester = new EventEmitter();
  const judge = new EventEmitter();
  handling_FileHash_events(judge, 7000, files, client, requester, remotes, secondProcess);

  const startedA = deferred();
  const releaseA = deferred();
  files.apply_audit_line_exclusions_to_file = async (file) => {
    if (file === a) {
      startedA.resolve();
      await releaseA.promise;
    }
  };
  requester.emit('FilehashCollectISdone', { hashes: ['remote'], endId: a.endId });
  await startedA.promise;
  requester.emit('FilehashCollectISdone', { hashes: ['remote'], endId: b.endId });
  await until(() => requests.length === 1);
  releaseA.resolve();
  await until(() => requests.length === 2);
  for (const request of requests) {
    const window = windows.get(request.endId);
    assert.ok(request.options.streamToFile.endsWith(window.name + '.txt'));
    assert.equal(fs.readFileSync(request.options.streamToFile, 'utf8'), fs.readFileSync(window.path, 'utf8'));
  }

  const audits = [];
  judge.on('START_JUDGE', (context) => audits.push(context));
  for (const window of [b, a]) {
    requester.emit('FileDataCollectISdone', { endId: window.endId, files: [{ streamedToFile: true }] });
  }
  await until(() => audits.length === 2);
  for (const audit of audits) {
    assert.equal(audit.mergedFile.endId, audit.auditorFile.endId);
    assert.equal(audit.mergedFile.endId, audit.summaryFile.endId);
  }
});

test('a delayed summary flush cannot switch an earlier audit to a later window', { timeout: 10000 }, async () => {
  const files = new ProcessFiles(File, 'judge-context-test');
  const a = master('judge-A');
  const b = master('judge-B');
  const mergedA = files.create_mergedFileFor(a);
  mergedA.auditLineDifferenceSummary = 'A findings';
  const mergedB = files.create_mergedFileFor(b);
  mergedB.auditLineDifferenceSummary = 'B findings';
  const windows = new Map([[a.endId, a], [b.endId, b]]);
  const secondProcess = { get_master_file_by_end_id: (endId) => windows.get(endId) };
  const summaryA = files.create_summaryFileFor(a);
  const startedA = deferred();
  const releaseA = deferred();
  const originalFlush = summaryA.wait_for_flush.bind(summaryA);
  summaryA.wait_for_flush = async () => {
    startedA.resolve();
    await releaseA.promise;
    await originalFlush();
  };
  const requester = new EventEmitter();
  const judge = new EventEmitter();
  handling_FileHash_events(judge, 7000, files, {}, requester, [], secondProcess);
  requester.emit('mergingISdone', mergedA);
  await startedA.promise;
  const readyB = once(judge, 'START_JUDGE');
  requester.emit('mergingISdone', mergedB);
  const [contextB] = await readyB;
  const readyA = once(judge, 'START_JUDGE');
  releaseA.resolve();
  const [contextA] = await readyA;
  for (const [context, window] of [[contextA, a], [contextB, b]]) {
    assert.equal(context.mergedFile.endId, window.endId);
    assert.equal(context.auditorFile.endId, window.endId);
    assert.equal(context.summaryFile.endId, window.endId);
    await context.summaryFile.finalize_for_read();
    const contents = fs.readFileSync(context.summaryFile.path, 'utf8');
    assert.match(contents, new RegExp(window === a ? 'A findings' : 'B findings'));
    assert.doesNotMatch(contents, new RegExp(window === a ? 'B findings' : 'A findings'));
  }
});
