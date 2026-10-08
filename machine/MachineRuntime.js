const events = require('events');
events.defaultMaxListeners = 0;

require('./runtime/EnvLoader').load();

const REQUESTER = require('./main_tasks/main_requester');
const REPLIER = require('./main_tasks/main_replier');
const Signature_Validator = require('./signature_validator');
const MachineContext = require('./runtime/MachineContext');
const RequiredFolders = require('./runtime/RequiredFolders');
const LocalActorConnectionResolver = require('./runtime/LocalActorConnectionResolver');
const TempDirectory = require('./largeSteps/TempDirectory');
const CpuAffinity = require('./runtime/CpuAffinity');

class MachineRuntime {
  constructor(configFile, options = {}) {
    this.options = {
      requesterDelayMs: Number(options.requesterDelayMs ?? 1000),
      startReplierImmediately: options.startReplierImmediately !== false
    };
    this.context = new MachineContext(configFile, options);
  }

  start() {
    CpuAffinity.applyForegroundProcess();
    RequiredFolders.ensureAll();
    TempDirectory.cleanupStaleForDeadProcesses();
    this.context.create();
    this.createLocalActorAndStartFlows();
  }

  createLocalActorAndStartFlows() {
    if (this.options.startReplierImmediately === true) {
      this.createLocalActorConnection();
      this.startReplier();
      setTimeout(() => this.startRequester(), this.options.requesterDelayMs);
      return;
    }

    setTimeout(() => {
      this.createLocalActorConnection();
      this.startReplier();
      this.startRequester();
    }, this.options.requesterDelayMs);
  }

  createLocalActorConnection() {
    const c = this.context;
    const LocalActorConnectionClass = LocalActorConnectionResolver.resolve(c.configFile);
    c.localActorConnection = new LocalActorConnectionClass(
      c.configFile.Actor_Connection[c.configFile.Connection_index],
      c.configFile,
      c.RequesterEventEmitter,
      c.myDataActor.IP,
      c.configFile.streaming
    );
  }

  startReplier() {
    const c = this.context;
    REPLIER(
      c.configFile,
      c.judgeObject,
      c.serverLargeData,
      c.secondProcess,
      c.endEvent,
      c.httpsReplier,
      c.ReplierEventEmitter,
      c.replieCreator,
      c.requestersLog,
      c.processFiles,
      c.RulesObject,
      Signature_Validator,
      c.metadataHash,
      c.localActorConnection,
      c.qkdSecurity
    );
  }

  startRequester() {
    const c = this.context;
    REQUESTER(
      c.externalJudge,
      c.judgeObject,
      c.configFile.largeDataPort,
      c.clientLargeData,
      c.secondProcess,
      c.RequesterEventEmitter,
      c.endEvent,
      c.transactionCreator,
      c.processFiles,
      c.localActorConnection,
      c.requestersLog,
      c.RulesObject,
      Signature_Validator,
      c.metadataHash,
      c.qkdSecurity
    );
  }
}

function startMachine(configFile, options) {
  const runtime = new MachineRuntime(configFile, options);
  runtime.start();
  return runtime;
}

module.exports = {
  MachineRuntime,
  startMachine
};
