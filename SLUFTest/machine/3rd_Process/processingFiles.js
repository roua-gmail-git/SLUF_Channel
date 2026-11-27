const fs = require('fs');
const path = require('path');

const TempDirectory = require('../largeSteps/TempDirectory');
const JsonLineFile = require('../largeSteps/JsonLineFile');

class ChunkDifferenceProcessor {
  async process(outputFile, myTempDirName, otherTempDirName, eventEmitter) {
    const file1ChunksDir = TempDirectory.pathFor(myTempDirName);
    const file2ChunksDir = TempDirectory.pathFor(otherTempDirName);
    const file1Chunks = this.listChunkFiles(file1ChunksDir);
    const file2Chunks = this.listChunkFiles(file2ChunksDir);
    const resultStream = fs.createWriteStream(outputFile, { flags: 'a' });

    try {
      const minChunks = Math.min(file1Chunks.length, file2Chunks.length);
      for (let i = 0; i < minChunks; i += 1) {
        await this.compareChunks(file1Chunks[i], file2Chunks[i], resultStream);
      }
      for (let i = file1Chunks.length; i < file2Chunks.length; i += 1) {
        await this.appendExtraChunk(file2Chunks[i], resultStream);
      }
      await JsonLineFile.endStream(resultStream);
      eventEmitter.emit('mergingISdone');
    } catch (error) {
      console.error('Error processing chunks:', error);
      resultStream.destroy();
    }
  }

  listChunkFiles(tempDir) {
    if (!fs.existsSync(tempDir)) {
      return [];
    }

    return fs
      .readdirSync(tempDir)
      .sort((a, b) => this.chunkIndex(a) - this.chunkIndex(b))
      .map((file) => path.join(tempDir, file));
  }

  chunkIndex(fileName) {
    const match = fileName.match(/chunk_(\d+)\.json$/);
    return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]);
  }

  async compareChunks(file1ChunkPath, file2ChunkPath, resultStream) {
    const file1Lines = new Set();

    for await (const line of JsonLineFile.readNonEmptyLines(file1ChunkPath)) {
      file1Lines.add(line);
    }

    for await (const line of JsonLineFile.readNonEmptyLines(file2ChunkPath)) {
      if (file1Lines.has(line) === false) {
        await JsonLineFile.writeLine(resultStream, line);
      }
    }
  }

  async appendExtraChunk(file2ChunkPath, resultStream) {
    for await (const line of JsonLineFile.readNonEmptyLines(file2ChunkPath)) {
      await JsonLineFile.writeLine(resultStream, line);
    }
  }
}

async function processChunks(outputFile, myTempDir, otherTempDir, eventEmitter) {
  const processor = new ChunkDifferenceProcessor();
  await processor.process(outputFile, myTempDir, otherTempDir, eventEmitter);
}

module.exports = processChunks;
module.exports.ChunkDifferenceProcessor = ChunkDifferenceProcessor;
