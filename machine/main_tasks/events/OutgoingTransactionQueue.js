const { continueTOappend } = require('./help_functions');
const WorkerTaskClient = require('./worker_task_client');
const { wrap_qkd_message } = require('./event_utils');

class OutgoingTransactionQueue {
  constructor({
    transactionCreator,
    requestersLog,
    requesterEventEmitter,
    processFiles,
    rulesObject,
    qkdSecurity,
    endEvent,
    onTransactionCommitted
  }) {
    this.transactionCreator = transactionCreator;
    this.requestersLog = requestersLog;
    this.requesterEventEmitter = requesterEventEmitter;
    this.processFiles = processFiles;
    this.qkdSecurity = qkdSecurity;
    this.endEvent = endEvent;
    this.onTransactionCommitted = onTransactionCommitted;
    this.pendingFrames = [];
    this.deferredPostEndSends = [];
    this.endBarrierFile = undefined;
    this.endBarrierActive = false;
    this.inFlightFrames = 0;
    this.lastTimestampMs = 0;
    this.timestampSequence = 0;
    this.worker = new WorkerTaskClient('outgoing_transaction_worker.js', {
      senderId: transactionCreator.senderID,
      senderPrivateKeyHex: transactionCreator.senderkey.toString('hex'),
      metadataHash: transactionCreator.metadataHash,
      streaming: rulesObject.streaming,
      softRulesConfig: rulesObject.softRulesConfig,
      qkdEnabled: qkdSecurity != undefined
    }, {
      poolSize: WorkerTaskClient.resolvePoolSize('MACHINE_QUGRIDS_OUTGOING_TX_WORKERS'),
      ordered: false
    });
    this.maxParallelFrames = this.worker.pool_size;
  }

  push(data) {
    this.pendingFrames.push({ data });
    this.drain();
  }

  hasPendingLiveWork() {
    return this.pendingFrames.length > 0;
  }

  beginEndBarrier(endingFile) {
    this.endBarrierFile = endingFile;
    this.endBarrierActive = true;
    let released = false;
    return () => {
      if (released === true) {
        return;
      }
      released = true;
      this.releaseEndBarrier();
    };
  }

  releaseEndBarrier() {
    this.endBarrierActive = false;
    this.endBarrierFile = undefined;
    const deferredSends = this.deferredPostEndSends.splice(0, this.deferredPostEndSends.length);
    deferredSends.forEach(({ result, targetFile }) => {
      this.sendTransactionToRepliers(result, targetFile);
    });
  }

  shouldDeferNetworkSend(targetFile) {
    return (
      this.endBarrierActive === true &&
      this.endBarrierFile != undefined &&
      targetFile !== this.endBarrierFile
    );
  }

  nextTimestamp() {
    const now = Date.now();
    if (now > this.lastTimestampMs) {
      this.lastTimestampMs = now;
      this.timestampSequence = 1;
    } else {
      this.timestampSequence += 1;
    }
    return this.lastTimestampMs + '-' + this.timestampSequence;
  }

  drain() {
    while (this.inFlightFrames < this.maxParallelFrames && this.pendingFrames.length > 0) {
      this.inFlightFrames += 1;
      const pendingFrame = this.pendingFrames.shift();
      setImmediate(() => this.processFrame(pendingFrame));
    }
  }

  processFrame(pendingFrame) {
    const timestamp = this.nextTimestamp();
    const targetFile = this.processFiles.masterfile_under_modifications;
    const releaseFileOperation =
      targetFile != undefined && typeof targetFile.begin_pending_operation === 'function'
        ? targetFile.begin_pending_operation()
        : () => {};
    this.worker.run('process_outgoing_transaction', {
      timestamp,
      data: pendingFrame.data,
      remoteIds: this.requestersLog.map((requester) => requester.replier_name)
    }).then((result) => {
      if (result == undefined) {
        return;
      }
      if (result.transactionRulesOk !== true) {
        if (process.env.SOFT_RULES_LOG_REJECTIONS === '1') {
          console.error('outgoing transaction rejected by message rules');
        }
        return;
      }
      if (this.shouldDeferNetworkSend(targetFile) === true) {
        this.deferredPostEndSends.push({ result, targetFile });
      } else {
        this.sendTransactionToRepliers(result, targetFile);
      }
      continueTOappend(
        result.transactionRulesOk,
        result.transaction,
        true,
        targetFile,
        'Transaction: '
      );
      this.endEvent.transaction_counter += 1;
      if (typeof this.onTransactionCommitted === 'function') {
        this.onTransactionCommitted(result);
      }
    }).catch((error) => {
      console.error('outgoing transaction worker error:', error.message);
    }).finally(() => {
      releaseFileOperation();
      this.inFlightFrames -= 1;
      if (this.pendingFrames.length > 0) {
        this.drain();
      }
    });
  }

  sendTransactionToRepliers(result, targetFile) {
    this.requestersLog.forEach((requester) => {
      const wire = result.wires.find((item) => item.remoteId === requester.replier_name);
      if (wire == undefined) {
        return;
      }
      this.requesterEventEmitter.emit('TRACK_TRANSACTION', {
        transaction: result.transaction,
        transactionRulesOk: result.transactionRulesOk,
        remoteId: requester.replier_name,
        outputFile: targetFile
      });
      const wireTransaction = wrap_qkd_message(this.qkdSecurity, requester.replier_name, wire.wireTransaction);
      requester.send_requests('transaction', wireTransaction, this.requesterEventEmitter, {
        transaction: result.transaction,
        remoteId: requester.replier_name
      });
    });
  }
}

module.exports = OutgoingTransactionQueue;
