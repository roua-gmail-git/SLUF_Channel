const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TempDirectory = require('./TempDirectory');
const cleanUpTempFiles = require('./clean');
const JsonLineFile = require('./JsonLineFile');
const { compareTimestamps } = require('../timestamp_utils');

class TimestampGroupedReader {
  constructor(filePath, keyField) {
    this.iterator = JsonLineFile.readNonEmptyLines(filePath)[Symbol.asyncIterator]();
    this.keyField = keyField;
    this.bufferedLine = undefined;
    this.done = false;
  }

  async nextGroup() {
    if (this.done === true) {
      return undefined;
    }

    let timestampKey;
    const linesByKey = new Map();

    while (true) {
      const line = await this.nextLine();
      if (line === undefined) {
        this.done = true;
        break;
      }

      const parsedLine = JSON.parse(line);
      const lineTimestampKey = String(parsedLine.Timestamp);

      if (timestampKey === undefined) {
        timestampKey = lineTimestampKey;
      }

      if (lineTimestampKey !== timestampKey) {
        this.bufferedLine = line;
        break;
      }

      linesByKey.set(parsedLine[this.keyField], line);
    }

    if (timestampKey === undefined) {
      return undefined;
    }

    return {
      timestampKey,
      linesByKey
    };
  }

  async nextLine() {
    if (this.bufferedLine !== undefined) {
      const line = this.bufferedLine;
      this.bufferedLine = undefined;
      return line;
    }

    const next = await this.iterator.next();
    return next.done === true ? undefined : next.value;
  }
}

class TransactionAckMerger {
  async merge(transFileName, ackFileName, outputFile, eventEmitter, transDirName, ackDirName, machineIDS) {
    const transTempDir = TempDirectory.ensure(transDirName);
    const ackTempDir = TempDirectory.ensure(ackDirName);
    const transFile = path.join(transTempDir, transFileName);
    const ackFile = path.join(ackTempDir, ackFileName);
    const writeStream = fs.createWriteStream(outputFile, { flags: 'a' });
    const hash = crypto.createHash('sha256');
    const ackReader = new TimestampGroupedReader(ackFile, 'Replier');
    let ackGroup = await ackReader.nextGroup();

    try {
      for await (const line of JsonLineFile.readNonEmptyLines(transFile)) {
        const transaction = JSON.parse(line);
        const transactionTimestampKey = String(transaction.Timestamp);

        while (ackGroup !== undefined && compareTimestamps(ackGroup.timestampKey, transactionTimestampKey) < 0) {
          ackGroup = await ackReader.nextGroup();
        }

        if (ackGroup === undefined || ackGroup.timestampKey !== transactionTimestampKey) {
          continue;
        }

        await this.writeTransactionWithAcks(writeStream, hash, transaction, ackGroup.linesByKey, machineIDS);
      }

      const fileHash = hash.digest('hex');
      const hashReadyNs = process.hrtime.bigint();
      await JsonLineFile.endStream(writeStream);
      cleanUpTempFiles(transTempDir);
      cleanUpTempFiles(ackTempDir);
      eventEmitter.emit('mergingTransAckDone', {
        fileHash,
        hashReadyNs
      });
    } catch (err) {
      console.error('Error merging transaction and ACK files:', err);
      writeStream.destroy();
    }
  }

  async writeTransactionWithAcks(writeStream, hash, transaction, ackLinesByReplier, machineIDS) {
    let wroteTransaction = false;

    for (let i = 0; i < machineIDS.length; i += 1) {
      const machineID = machineIDS[i];
      if (machineID === transaction.Requester) {
        continue;
      }

      const ackLine = ackLinesByReplier.get(machineID);
      if (ackLine === undefined) {
        continue;
      }

      if (wroteTransaction === false) {
        await this.writeHashedLine(writeStream, hash, JSON.stringify(transaction));
        wroteTransaction = true;
      }
      await this.writeHashedLine(writeStream, hash, ackLine);
    }
  }

  async writeHashedLine(writeStream, hash, line) {
    hash.update(line + '\n', 'utf8');
    await JsonLineFile.writeLine(writeStream, line);
  }
}

async function merging(transFileName, ackFileName, outputFile, eventEmitter, transDirName, ackDirName, machineIDS) {
  const merger = new TransactionAckMerger();
  await merger.merge(transFileName, ackFileName, outputFile, eventEmitter, transDirName, ackDirName, machineIDS);
}

module.exports = merging;
module.exports.TransactionAckMerger = TransactionAckMerger;
