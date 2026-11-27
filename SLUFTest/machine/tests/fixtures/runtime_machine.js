'use strict';

// This fixture runs the real runtime and transports; only the local PMU feed
// and END scheduling are controlled by the parent test.
const fs = require('node:fs');
const path = require('node:path');
const { MachineRuntime } = require('../../MachineRuntime');
const { crc16CcittFalse } = require('../../../PMU_UC/c37-118-frame-plugin/src/crc');

const index = Number(process.argv[2]);
const config = structuredClone(require(`../../ConfigFile${index}.json`));
config.Time_Window_InHours = 24;
config.EndRule_index = 0;
const runtime = new MachineRuntime(config, {
  metadataPath: process.env.SLUF_SMOKE_METADATA,
  privateKeyPath: path.resolve(__dirname, '..', '..', 'keys', `private${index}.pem`),
  requesterDelayMs: 50,
  startReplierImmediately: true
});
runtime.createLocalActorConnection = () => {
  runtime.context.localActorConnection = { localsocket: { write() {} } };
};
runtime.start();
const context = runtime.context;
const send = (message) => process.send?.({ machine: config.myID, ...message });
context.RequesterEventEmitter.on('FileHashCreated', (packet) => {
  send({ event: 'hash', endId: packet.endId, fileHash: packet.fileHash });
});
context.judgeEventEmitter.on('Auditor_fileHash', (packet) => {
  send({ event: 'audited', endId: packet.endId, fileHash: packet.fileHash });
});

let damageNextWindow = false;
const originalRulesProcess = context.secondProcess.rules_process.bind(context.secondProcess);
context.secondProcess.rules_process = async (source, output) => {
  if (damageNextWindow) {
    damageNextWindow = false;
    await source.finalize_for_read();
    const lines = fs.readFileSync(source.path, 'utf8').trim().split('\n');
    const parsed = lines.map((line) => JSON.parse(line.slice(line.indexOf('{'))));
    const timestamp = parsed.find((message) => !message.Replier)?.Timestamp;
    if (!timestamp) throw new Error('fault injection requires a recorded transaction');
    fs.writeFileSync(source.path, lines.filter((_, offset) => parsed[offset].Timestamp !== timestamp).join('\n') + '\n');
    send({ event: 'fault-injected', endId: output.endId });
  }
  originalRulesProcess(source, output);
};

function frame(sequence) {
  const data = Buffer.alloc(32);
  const now = Date.now();
  data.writeUInt16BE(0xaa01, 0);
  data.writeUInt16BE(data.length, 2);
  data.writeUInt16BE(48879, 4);
  data.writeUInt32BE(Math.floor(now / 1000), 6);
  data.writeUInt32BE((now % 1000) * 1000, 10);
  data.writeInt16BE(100 + sequence, 16);
  data.writeUInt16BE(crc16CcittFalse(data.subarray(0, -2)), data.length - 2);
  return data;
}

process.on('message', (message) => {
  if (message.command === 'feed') {
    for (let sequence = 0; sequence < 8; sequence += 1) {
      setTimeout(() => context.RequesterEventEmitter.emit('LocalActor_data', frame(sequence)), sequence * 60);
    }
  } else if (message.command === 'damage') {
    damageNextWindow = true;
    send({ event: 'damage-ready' });
  } else if (message.command === 'end') {
    context.RequesterEventEmitter.emit('END', context.processFiles.masterfile_under_modifications);
  }
});
setTimeout(() => send({ event: 'ready' }), 1000);
