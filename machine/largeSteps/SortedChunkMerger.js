const fs = require('fs');
const path = require('path');
const os = require('os');

const TempDirectory = require('./TempDirectory');
const MinHeap = require('./minHeap');
const cleanUpTempFiles = require('./clean');
const JsonLineFile = require('./JsonLineFile');

class SortedChunkMerger {
  constructor(options = {}) {
    this.mergeFanIn = this.normalizeMergeFanIn(options.mergeFanIn ?? process.env.MACHINE_QUGRIDS_MERGE_FAN_IN);
  }

  normalizeMergeFanIn(value) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 1) {
      return parsed;
    }
    return os.totalmem() <= 1536 * 1024 * 1024 ? 16 : 32;
  }

  async merge(outputFileName, tempDirectoryName, outputDirectoryName, eventEmitter) {
    const tempDir = TempDirectory.ensure(tempDirectoryName);
    const outputDirectory = TempDirectory.create(outputDirectoryName);
    const outputTempDir = outputDirectory.path;
    const outputFile = path.join(outputTempDir, outputFileName);
    let intermediateDirs = [];

    try {
      let currentFiles = this.listChunkFiles(tempDir);
      let passIndex = 0;

      if (currentFiles.length === 0) {
        await JsonLineFile.endStream(fs.createWriteStream(outputFile));
      } else {
        while (currentFiles.length > this.mergeFanIn) {
          const passDir = path.join(outputTempDir, `merge_pass_${passIndex}`);
          fs.mkdirSync(passDir, { recursive: true });
          const nextFiles = [];

          for (let index = 0; index < currentFiles.length; index += this.mergeFanIn) {
            const batch = currentFiles.slice(index, index + this.mergeFanIn);
            const batchOutputFile = path.join(passDir, `chunk_${nextFiles.length}.json`);
            await this.mergeFiles(batch, batchOutputFile);
            nextFiles.push(batchOutputFile);
          }

          intermediateDirs.forEach((dir) => cleanUpTempFiles(dir));
          intermediateDirs = [passDir];
          currentFiles = nextFiles;
          passIndex += 1;
        }

        if (currentFiles.length === 1) {
          await this.moveOrCopy(currentFiles[0], outputFile);
        } else {
          await this.mergeFiles(currentFiles, outputFile);
        }
      }

      intermediateDirs.forEach((dir) => cleanUpTempFiles(dir));
      eventEmitter.emit('ChunksSorted_duplicatesRemoved_Merged', outputDirectory.name);
      cleanUpTempFiles(tempDir);
    } catch (err) {
      intermediateDirs.forEach((dir) => cleanUpTempFiles(dir));
      console.error('Error processing chunks:', err);
    }
  }

  listChunkFiles(tempDir) {
    return fs
      .readdirSync(tempDir)
      .sort((left, right) => this.chunkIndex(left) - this.chunkIndex(right))
      .map((file) => path.join(tempDir, file));
  }

  chunkIndex(fileName) {
    const match = fileName.match(/chunk_(\d+)\.json$/);
    return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]);
  }

  async mergeFiles(chunkFiles, outputFile) {
    const writeStream = fs.createWriteStream(outputFile);
    try {
      const streams = chunkFiles.map((file) => {
        return JsonLineFile.readNonEmptyLines(file)[Symbol.asyncIterator]();
      });
      const minHeap = new MinHeap();

      for (let i = 0; i < streams.length; i += 1) {
        await this.pushNextLine(streams, i, minHeap);
      }

      let currentTimestampKey;
      let linesSeenAtTimestamp = new Set();

      while (minHeap.size() > 0) {
        const { line, timestampKey, streamIndex } = minHeap.extractMin();

        if (timestampKey !== currentTimestampKey) {
          currentTimestampKey = timestampKey;
          linesSeenAtTimestamp = new Set();
        }

        if (linesSeenAtTimestamp.has(line) === false) {
          linesSeenAtTimestamp.add(line);
          await JsonLineFile.writeLine(writeStream, line);
        }

        await this.pushNextLine(streams, streamIndex, minHeap);
      }

      await JsonLineFile.endStream(writeStream);
    } catch (err) {
      writeStream.destroy();
      throw err;
    }
  }

  async moveOrCopy(sourceFile, outputFile) {
    try {
      await fs.promises.rename(sourceFile, outputFile);
    } catch (error) {
      if (error.code !== 'EXDEV') {
        throw error;
      }
      await fs.promises.copyFile(sourceFile, outputFile);
      await fs.promises.unlink(sourceFile);
    }
  }

  async pushNextLine(streams, streamIndex, minHeap) {
    const next = await streams[streamIndex].next();
    if (next.done === true) {
      return;
    }

    const parsedLine = JSON.parse(next.value);
    minHeap.insert({
      line: next.value,
      timestampKey: String(parsedLine.Timestamp),
      streamIndex
    });
  }
}

module.exports = SortedChunkMerger;
