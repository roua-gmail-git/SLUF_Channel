const { decodeMessagePayload } = require('../../payload_codec');
const { extract_transaction } = require('./event_utils');

class PendingTransactionStore {
  constructor(transactionCreator) {
    this.transactionCreator = transactionCreator;
    this.byHash = new Map();
    this.byTimestamp = new Map();
  }

  track(transaction, remoteId, outputFile, transactionRulesOk) {
    let parsedTransaction;
    try {
      parsedTransaction = extract_transaction(transaction, { throwOnFailure: true });
    } catch (error) {
      return;
    }

    const transactionHash = this.transactionCreator.transaction_hash(parsedTransaction);
    const timestampKey = this.timestampKey(remoteId, parsedTransaction.Timestamp);
    const pendingTransaction = {
      transaction,
      remoteId,
      transactionHash,
      transactionRulesOk,
      timestampKey,
      payloadForLocalActor: decodeMessagePayload(parsedTransaction),
      outputFile
    };

    this.byHash.set(transactionHash, pendingTransaction);
    this.byTimestamp.set(timestampKey, pendingTransaction);
  }

  takeForAck(ackObject, remoteId) {
    let pendingTransaction;
    if (ackObject.TransactionHash != undefined) {
      pendingTransaction = this.byHash.get(ackObject.TransactionHash);
    }
    if (pendingTransaction == undefined) {
      pendingTransaction = this.byTimestamp.get(
        this.timestampKey(ackObject.Replier ?? remoteId ?? 'unknown', ackObject.Timestamp)
      );
    }
    if (pendingTransaction == undefined) {
      return undefined;
    }

    if (pendingTransaction.transactionHash != undefined) {
      this.byHash.delete(pendingTransaction.transactionHash);
    }
    if (pendingTransaction.timestampKey != undefined) {
      this.byTimestamp.delete(pendingTransaction.timestampKey);
    }
    return pendingTransaction;
  }

  timestampKey(remoteId, timestamp) {
    return String(remoteId ?? 'unknown') + ':' + String(timestamp ?? 'unknown');
  }
}

module.exports = PendingTransactionStore;
