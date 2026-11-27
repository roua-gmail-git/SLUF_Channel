const ChunkDirectoryProcessor = require('../largeSteps/ChunkDirectoryProcessor');
const StandardDeviationRuleRunner = require('./StandardDeviationRuleRunner');

class SoftRulesChunkProcessor {
  constructor(tmpFilePath, eventEmitter, machineIDS) {
    this.tmpFilePath = tmpFilePath;
    this.eventEmitter = eventEmitter;
    this.machineIDS = machineIDS;
    this.standardDeviationRunner = new StandardDeviationRuleRunner(machineIDS);
  }

  async run() {
    const processor = new ChunkDirectoryProcessor({
      sourceDirectoryName: this.tmpFilePath,
      outputDirectoryName: 'output_' + this.tmpFilePath,
      eventEmitter: this.eventEmitter,
      parseLine: (line) => JSON.parse(line),
      processChunk: (lines) => this.processChunk(lines)
    });

    await processor.run();
  }

  async processChunk(lines) {
    const orderedArray = await this.standardDeviationRunner.run(lines);
    return orderedArray.map((item) => JSON.stringify(item));
  }
}

async function aposteriori_SOFTRULES(tmpFilePath, eventEmitter, machineIDS) {
  try {
    const processor = new SoftRulesChunkProcessor(tmpFilePath, eventEmitter, machineIDS);
    await processor.run();
  } catch (error) {
    console.error('Error processing chunk files:', error);
  }
}

module.exports = {
  aposteriori_SOFTRULES,
  splitByData: StandardDeviationRuleRunner.splitByData,
  SoftRulesChunkProcessor
};
