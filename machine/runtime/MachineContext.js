const fs = require('fs');
const moment = require('moment');

const File = require('../File_Management');
const { createRequestersLog, create_machineIDS } = require('../actorsLog.js');
const { resolveCommunicationMode, createConfiguredRequesterClass } = require('../communication_modes');
const metadata_hash = require('../metadata_creator');
const { create_public_key, create_private_key } = require('../keys/key_creator');
const Replier = require('../https_connection/https_server.js');
const HttpsRequester = require('../https_connection/https_client');
const ProcessFiles = require('../process_Files.js');
const END_event = require('../2nd_Process/End_Event');
const createTransaction = require('../transaction_creator');
const Rules = require('../Rules/Rules');
const Signature_Validator = require('../signature_validator');
const create_Replie = require('../create_Replie');
const SecondProcess = require('../2nd_Process/second_process');
const ClientOFlargeData = require('../https_connection/client_largeData.js');
const ServerOFlargeData = require('../https_connection/server_largeData.js');
const ExternalJudge = require('../external_judge');
const Judge = require('../3rd_Process/judge');
const {
  createBackgroundEventBus,
  createMachineEventBus
} = require('../main_tasks/events/PriorityEventBus');

class MachineContext {
  constructor(configFile, options = {}) {
    this.configFile = configFile;
    this.options = options;
    this.metadataPath = options.metadataPath || 'metadata.json';
    this.privateKeyPath = options.privateKeyPath || this.resolvePrivateKeyPath(configFile.myID);
  }

  create() {
    this.loadMetadata();
    this.createCommunication();
    this.createEventEmitters();
    this.createRulesAndOptionalReplyServer();
    this.createIdentity();
    this.createProcesses();
    return this;
  }

  loadMetadata() {
    this.metadataFile = JSON.parse(fs.readFileSync(this.metadataPath, 'utf8'));
    this.metadataFileLog = Object.values(this.metadataFile);
    this.metadataFileLog.shift();
    this.metadataHash = metadata_hash(Object.values(this.metadataFile));
    this.machineIDS = create_machineIDS(this.metadataFileLog);
    this.myDataActor = this.metadataFileLog.find((item) => item.ID === this.configFile.myID);

    if (this.myDataActor === undefined) {
      throw new Error('Machine ID "' + this.configFile.myID + '" was not found in ' + this.metadataPath);
    }
  }

  createCommunication() {
    this.communicationMode = resolveCommunicationMode(this.configFile);
    this.Requester = createConfiguredRequesterClass(HttpsRequester, this.communicationMode);
  }

  createEventEmitters() {
    this.ReplierEventEmitter = createMachineEventBus('replier-events');
    this.RequesterEventEmitter = createMachineEventBus('requester-events');
    this.ReplierEventEmitter.on('ACK_channel_data', (ackPacket) => {
      this.RequesterEventEmitter.emit('ASYNC_ACK_data', ackPacket);
    });
    this.ReplierEventEmitter.on('got_ReplierFileHash', (fileHashPacket) => {
      this.RequesterEventEmitter.emit('got_ReplierFileHash', fileHashPacket);
    });
  }

  createRulesAndOptionalReplyServer() {
    this.RulesObject = new Rules(this.configFile.streaming, this.configFile);
  }

  createIdentity() {
    this.privateKey = create_private_key(this.privateKeyPath);
    this.myPublicKey = create_public_key(this.myDataActor.PublicKey);
    this.httpsReplier = undefined;
    if (this.options.createHttpsReplier !== false) {
      this.httpsReplier = new Replier(
        this.myDataActor.Port,
        this.ReplierEventEmitter,
        this.myDataActor.IP,
        this.myPublicKey,
        this.communicationMode
      );
    }
  }

  createProcesses() {
    this.processFiles = new ProcessFiles(File, this.configFile.myID);
    this.processFiles.create_masterfile_under_modifications();
    this.endEvent = new END_event(
      this.configFile.End_Event[this.configFile.EndRule_index],
      this.configFile,
      this.RequesterEventEmitter,
      Date.now(),
      0,
      moment().format().split('T')[0]
    );
    this.transactionCreator = new createTransaction(
      this.configFile.myID,
      this.privateKey,
      this.metadataHash,
      this.myPublicKey
    );
    this.replieCreator = new create_Replie(this.privateKey, this.configFile.myID);
    this.secondProcess = new SecondProcess(
      this.RulesObject,
      this.machineIDS,
      this.RequesterEventEmitter,
      this.metadataHash
    );
    this.clientLargeData = new ClientOFlargeData(this.RequesterEventEmitter, this.communicationMode);
    this.serverLargeData = new ServerOFlargeData(
      this.configFile.largeDataPort,
      this.myDataActor.IP,
      this.ReplierEventEmitter,
      this.communicationMode
    );
    this.createJudgeObjects();
    this.requestersLog = createRequestersLog(
      this.metadataFileLog,
      this.configFile.myID,
      create_public_key,
      this.Requester,
      this.configFile.largeDataPort
    );
    this.qkdSecurity = this.communicationMode.qkdSecurity;
  }

  createJudgeObjects() {
    this.judgeEventEmitter = createBackgroundEventBus('judge-events');
    this.judgeObject = new Judge(
      this.metadataHash,
      this.machineIDS,
      this.RulesObject,
      this.judgeEventEmitter,
      this.configFile.myID,
      this.transactionCreator,
      this.metadataFileLog,
      Signature_Validator,
      create_public_key
    );
    this.externalJudge = new ExternalJudge(this.configFile.externalJudgeIP, this.configFile.externalJudgePort);
  }

  resolvePrivateKeyPath(machineID) {
    const match = String(machineID || '').match(/(\d+)$/);
    if (match === null) {
      return 'keys/private1.pem';
    }
    return 'keys/private' + match[1] + '.pem';
  }
}

module.exports = MachineContext;
