const events = require('events');

const Sorting = require('../largeSteps/sortChunks');
const sortDeleteMergeChunks = require('../largeSteps/mergeChunks');
const cleanUpTempFiles = require('../largeSteps/clean');
const mergingFiles = require('../largeSteps/order_merge');

class PostEndRulesPipeline {
  constructor(streaming) {
    this.streaming = streaming;
  }

  run(transFile, ackFile, tempDir, secondProcessEventEmitter, masterFile, machineIDS) {
    const eventEmitter = new events.EventEmitter();
    const transSortBaseName = masterFile.name + 'transaction_tmp';
    const ackSortBaseName = masterFile.name + 'ACK_tmp';
    const sortedDirectoryNames = {};

    eventEmitter.on('ChunkedAndSorted', (directoryName) => {
      if (this.matchesBaseName(directoryName, transSortBaseName)) {
        sortedDirectoryNames.transaction = directoryName;
      } else if (this.matchesBaseName(directoryName, ackSortBaseName)) {
        sortedDirectoryNames.ack = directoryName;
      }

      if (sortedDirectoryNames.transaction !== undefined && sortedDirectoryNames.ack !== undefined) {
        this.mergeSortedChunks(
          eventEmitter,
          tempDir,
          secondProcessEventEmitter,
          masterFile,
          machineIDS,
          sortedDirectoryNames
        );
      }
    });

    Sorting(transFile, transSortBaseName, eventEmitter);
    Sorting(ackFile, ackSortBaseName, eventEmitter);
  }

  mergeSortedChunks(eventEmitter, tempDir, secondProcessEventEmitter, masterFile, machineIDS, sortedDirectoryNames) {
    const transMergedBaseName = masterFile.name + 'merged_transaction_tmp';
    const ackMergedBaseName = masterFile.name + 'merged_ACK_tmp';
    const mergedDirectoryNames = {};
    let startedFinalMerge = false;

    eventEmitter.on('ChunksSorted_duplicatesRemoved_Merged', (directoryName) => {
      if (this.matchesBaseName(directoryName, transMergedBaseName)) {
        mergedDirectoryNames.transaction = directoryName;
      } else if (this.matchesBaseName(directoryName, ackMergedBaseName)) {
        mergedDirectoryNames.ack = directoryName;
      }

      if (
        startedFinalMerge === false &&
        mergedDirectoryNames.transaction !== undefined &&
        mergedDirectoryNames.ack !== undefined
      ) {
        startedFinalMerge = true;
        cleanUpTempFiles(tempDir);
        this.mergeTransactionAckFiles(
          eventEmitter,
          secondProcessEventEmitter,
          masterFile,
          machineIDS,
          mergedDirectoryNames
        );
      }
    });

    sortDeleteMergeChunks(
      'trans.txt',
      sortedDirectoryNames.transaction,
      transMergedBaseName,
      eventEmitter
    );
    sortDeleteMergeChunks(
      'ACK.txt',
      sortedDirectoryNames.ack,
      ackMergedBaseName,
      eventEmitter
    );
  }

  mergeTransactionAckFiles(eventEmitter, secondProcessEventEmitter, masterFile, machineIDS, mergedDirectoryNames) {
    eventEmitter.once('mergingTransAckDone', (hashResult) => {
      const fileHash = typeof hashResult === 'object' ? hashResult.fileHash : hashResult;
      const hashReadyNs = typeof hashResult === 'object' ? hashResult.hashReadyNs : undefined;
      secondProcessEventEmitter.emit('WritingDataISdone', masterFile, fileHash, hashReadyNs);
    });

    mergingFiles(
      'trans.txt',
      'ACK.txt',
      masterFile.path,
      eventEmitter,
      mergedDirectoryNames.transaction,
      mergedDirectoryNames.ack,
      machineIDS
    ).catch((error) => {
      console.error('Error merging transaction and ACK files:', error);
    });
  }

  matchesBaseName(directoryName, baseName) {
    const leafName = String(directoryName).split('/').pop();
    return leafName === baseName || leafName.startsWith(baseName + '__');
  }
}

module.exports = PostEndRulesPipeline;
