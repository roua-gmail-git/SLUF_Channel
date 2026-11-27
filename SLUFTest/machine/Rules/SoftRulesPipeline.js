const events = require('events');
const path = require('path');

const Sorting = require('../largeSteps/sortChunks');
const sortDeleteMergeChunks = require('../largeSteps/mergeChunks');
const cleanUpTempFiles = require('../largeSteps/clean');
const TempDirectory = require('../largeSteps/TempDirectory');
const { aposteriori_SOFTRULES } = require('./SOFT_on_chunks');

class SoftRulesPipeline {
  run(masterFile, secondProcessEventEmitter, machineIDS) {
    const eventEmitter = new events.EventEmitter();

    eventEmitter.on('ChunkedAndSorted', () => {
      aposteriori_SOFTRULES(masterFile.name + 'SoftRules', eventEmitter, machineIDS);
    });

    eventEmitter.on('RulesApplied', (dirname) => {
      sortDeleteMergeChunks(masterFile.name + '.txt', dirname, 'tmp_SoftRules' + masterFile.name, eventEmitter);
    });

    eventEmitter.on('ChunksSorted_duplicatesRemoved_Merged', async (outputFileDirname) => {
      const tempDir = TempDirectory.pathFor(outputFileDirname);
      const tempFilePath = path.join(tempDir, masterFile.name + '.txt');

      eventEmitter.once('FileCopied', () => {
        cleanUpTempFiles(tempDir);
        secondProcessEventEmitter.emit('WritingDataISdone', masterFile);
      });

      await masterFile.copyTempFile(tempFilePath, eventEmitter);
    });

    Sorting(masterFile.path, masterFile.name + 'SoftRules', eventEmitter);
  }
}

module.exports = SoftRulesPipeline;
