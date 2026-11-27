const path = require('path');

const TempDirectory = require('../largeSteps/TempDirectory');
const JsonLineFile = require('../largeSteps/JsonLineFile');
const { compareTimestamps } = require('../timestamp_utils');

const linesPerChunk = Number(process.env.MACHINE_QUGRIDS_CHUNK_SIZE) || 10000;

class AlignedFileSplitter {
  constructor(chunkSize = linesPerChunk) {
    this.chunkSize = chunkSize;
  }

  async splitBothFiles(myFilePath, othersFilePath, myDirName, otherDirName) {
    const mySplit = await this.splitMyFile(myFilePath, myDirName);
    const otherDir = await this.splitOthersFile(othersFilePath, mySplit.lastElements, otherDirName);

    return {
      myDirName: mySplit.directoryName,
      otherDirName: otherDir.directoryName
    };
  }

  async splitMyFile(myFilePath, myDirName) {
    const tempDirectory = TempDirectory.create(myDirName);
    const tempDir = tempDirectory.path;
    let chunkIndex = 0;
    let chunkLines = [];
    const lastElements = [];

    for await (const line of JsonLineFile.readNonEmptyLines(myFilePath)) {
      const shouldFlush =
        chunkLines.length >= this.chunkSize &&
        this.timestamp(chunkLines[chunkLines.length - 1]) !== this.timestamp(line);

      if (shouldFlush) {
        await this.writeChunkFile(chunkIndex, chunkLines, tempDir);
        chunkIndex += 1;
        lastElements.push(chunkLines[chunkLines.length - 1]);
        chunkLines = [];
      }

      chunkLines.push(line);
    }

    if (chunkLines.length > 0) {
      await this.writeChunkFile(chunkIndex, chunkLines, tempDir);
      lastElements.push(chunkLines[chunkLines.length - 1]);
    }

    return {
      lastElements,
      directoryName: tempDirectory.name
    };
  }

  async splitOthersFile(othersFilePath, lastElements, dirname) {
    const tempDirectory = TempDirectory.create(dirname);
    const tempDir = tempDirectory.path;
    const othersTempFile = TempDirectory.pathFor(othersFilePath);
    let chunkIndex = 0;
    let chunkLines = [];

    for await (const line of JsonLineFile.readNonEmptyLines(othersTempFile)) {
      const lastElement = lastElements[chunkIndex];
      if (lastElement !== undefined && compareTimestamps(this.timestamp(line), this.timestamp(lastElement)) > 0) {
        await this.writeChunkFile(chunkIndex, chunkLines, tempDir);
        chunkIndex += 1;
        chunkLines = [];
      }
      chunkLines.push(line);
    }

    if (chunkLines.length > 0) {
      await this.writeChunkFile(chunkIndex, chunkLines, tempDir);
    }

    return {
      directoryName: tempDirectory.name
    };
  }

  async writeChunkFile(index, lines, tempDir) {
    await JsonLineFile.writeLines(path.join(tempDir, `chunk_${index}.json`), lines);
  }

  timestamp(line) {
    return String(JSON.parse(line).Timestamp);
  }
}

async function splitbothFiles(myfile, othersfile, myDirName, otherDirName) {
  try {
    const splitter = new AlignedFileSplitter();
    return await splitter.splitBothFiles(myfile, othersfile, myDirName, otherDirName);
  } catch (err) {
    console.error('Error processing files:', err);
    return undefined;
  }
}

module.exports = splitbothFiles;
module.exports.AlignedFileSplitter = AlignedFileSplitter;
