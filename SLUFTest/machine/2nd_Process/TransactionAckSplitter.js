const fs = require('fs');
const path = require('path');

const TempDirectory = require('../largeSteps/TempDirectory');
const JsonLineFile = require('../largeSteps/JsonLineFile');

class TransactionAckSplitter {
  constructor(logger = () => {}) {
    this.logger = logger;
  }

  async split(file) {
    const tempDirectory = TempDirectory.create(file.name + 'loopResult');
    const tempDir = tempDirectory.path;
    const transactionFile = path.join(tempDir, 'transactionFile.txt');
    const ackFile = path.join(tempDir, 'ACKFile.txt');
    const transactionWriteStream = fs.createWriteStream(transactionFile, { flags: 'a' });
    const ackWriteStream = fs.createWriteStream(ackFile, { flags: 'a' });

    this.logger(
      'separating transactions and ACKs',
      'sourceFile=', file?.name,
      'tempDir=', tempDir,
      'transactionFile=', transactionFile,
      'ackFile=', ackFile
    );

    try {
      for await (const line of JsonLineFile.readNonEmptyLines(file.path)) {
        const entry = this.extractEntry(line);
        if (entry.type === 'Transaction') {
          await JsonLineFile.writeLine(transactionWriteStream, entry.json);
        } else if (entry.type === 'ACK') {
          await JsonLineFile.writeLine(ackWriteStream, entry.json);
        }
      }

      await Promise.all([
        JsonLineFile.endStream(transactionWriteStream),
        JsonLineFile.endStream(ackWriteStream)
      ]);

      return [transactionFile, ackFile, tempDir];
    } catch (err) {
      transactionWriteStream.destroy();
      ackWriteStream.destroy();
      throw err;
    }
  }

  extractEntry(line) {
    const jsonStart = line.indexOf('{');
    if (jsonStart === -1) {
      return {
        type: undefined,
        json: undefined
      };
    }

    const prefix = line.slice(0, jsonStart);
    return {
      type: prefix === 'Transaction: ' ? 'Transaction' : prefix === 'ACK: ' ? 'ACK' : undefined,
      json: line.slice(jsonStart)
    };
  }
}

module.exports = TransactionAckSplitter;
