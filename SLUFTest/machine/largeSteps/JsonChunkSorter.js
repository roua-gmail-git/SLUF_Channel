const path = require('path');
const os = require('os');

const TempDirectory = require('./TempDirectory');
const JsonLineFile = require('./JsonLineFile');
const { compareTimestamps } = require('../timestamp_utils');

class JsonChunkSorter {
  constructor(
    chunkSize = Number(process.env.MACHINE_QUGRIDS_CHUNK_SIZE),
    maxChunkBytes = Number(process.env.MACHINE_QUGRIDS_CHUNK_BYTES)
  ) {
    this.chunkSize = Number.isInteger(chunkSize) && chunkSize > 0
      ? chunkSize
      : 10000;
    this.maxChunkBytes = Number.isFinite(maxChunkBytes) && maxChunkBytes > 0
      ? maxChunkBytes
      : this.defaultMaxChunkBytes();
  }

  defaultMaxChunkBytes() {
    return os.totalmem() <= 1536 * 1024 * 1024
      ? 1 * 1024 * 1024
      : 16 * 1024 * 1024;
  }

  async sortAndWriteChunks(readStream, tempDirectoryName, eventEmitter) {
    const tempDirectory = TempDirectory.create(tempDirectoryName);
    const tempDir = tempDirectory.path;
    let chunkIndex = 0;
    let rows = [];
    let chunkBytes = 0;

    for await (const line of JsonLineFile.readNonEmptyLines(readStream)) {
      const row = this.parseLine(line);
      const lastRow = rows[rows.length - 1];
      const shouldFlush =
        (rows.length >= this.chunkSize || chunkBytes >= this.maxChunkBytes) &&
        lastRow !== undefined &&
        lastRow.timestampKey !== row.timestampKey;

      if (shouldFlush) {
        await this.writeSortedChunk(tempDir, chunkIndex, rows);
        chunkIndex += 1;
        rows = [];
        chunkBytes = 0;
      }

      rows.push(row);
      chunkBytes += Buffer.byteLength(line) + 1;
    }

    if (rows.length > 0) {
      await this.writeSortedChunk(tempDir, chunkIndex, rows);
    }

    eventEmitter.emit('ChunkedAndSorted', tempDirectory.name);
  }

  parseLine(line) {
    const parsed = JSON.parse(line);
    return {
      line,
      timestampKey: String(parsed.Timestamp)
    };
  }

  async writeSortedChunk(tempDir, chunkIndex, rows) {
    rows.sort((a, b) => compareTimestamps(a.timestampKey, b.timestampKey));
    await JsonLineFile.writeLines(
      path.join(tempDir, `chunk_${chunkIndex}.json`),
      rows.map((row) => row.line)
    );
  }
}

module.exports = JsonChunkSorter;
