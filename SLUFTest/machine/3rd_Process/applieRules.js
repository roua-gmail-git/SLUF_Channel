const events = require('events');

const ChunkDirectoryProcessor = require('../largeSteps/ChunkDirectoryProcessor');

class JudgeChunkRulesProcessor {
  constructor(tmpFilePath, judgeObject) {
    this.tmpFilePath = tmpFilePath;
    this.judgeObject = judgeObject;
    this.outputDirectoryName = 'output_' + tmpFilePath;
  }

  async run() {
    const processor = new ChunkDirectoryProcessor({
      sourceDirectoryName: this.tmpFilePath,
	      outputDirectoryName: this.outputDirectoryName,
	      eventEmitter: this.judgeObject.Judge_evenEmitter,
	      processChunk: (lines) => this.processChunk(lines),
	      emitWhenEmpty: true
	    });

    await processor.run();
  }

  async processChunk(lines) {
    const transAckArray = await this.judgeObject.AllRules(lines);
    const orderedArray = await this.applySoftRules(transAckArray);
    const orderedSet = new Set(orderedArray);
    const missingFromRealArray = transAckArray.filter((val) => orderedSet.has(val) === false);

    this.judgeObject.append_errors_to_File(missingFromRealArray, 'Standard Deviation Exam: ');
    return orderedArray.map((item) => JSON.stringify(item));
  }

  applySoftRules(transAckArray) {
    return new Promise((resolve) => {
      const processEventEmitter = new events.EventEmitter();
      processEventEmitter.once('start_Writing', (orderedArray) => {
        resolve(orderedArray);
      });
      this.judgeObject.applie_APOSTERIORI_SoftRules(transAckArray, processEventEmitter);
    });
  }
}

async function applyRulesONchunks(tmpFilePath, judgeObject) {
  try {
    const processor = new JudgeChunkRulesProcessor(tmpFilePath, judgeObject);
    await processor.run();
  } catch (error) {
    console.error('Error processing chunk files:', error);
  }
}

module.exports = applyRulesONchunks;
module.exports.JudgeChunkRulesProcessor = JudgeChunkRulesProcessor;
