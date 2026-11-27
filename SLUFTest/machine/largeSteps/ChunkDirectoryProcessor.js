const fs = require('fs');
const path = require('path');

const TempDirectory = require('./TempDirectory');
const cleanUpTempFiles = require('./clean');
const JsonLineFile = require('./JsonLineFile');

class ChunkDirectoryProcessor {
  constructor({
    sourceDirectoryName,
    outputDirectoryName,
    eventEmitter,
    parseLine = (line) => line,
    processChunk,
    emitWhenEmpty = false
  }) {
    this.sourceDirectoryName = sourceDirectoryName;
    this.outputDirectoryName = outputDirectoryName;
    this.eventEmitter = eventEmitter;
    this.parseLine = parseLine;
    this.processChunk = processChunk;
    this.emitWhenEmpty = emitWhenEmpty;
  }

  async run() {
    const sourceDir = TempDirectory.ensure(this.sourceDirectoryName);
    const destDirectory = TempDirectory.create(this.outputDirectoryName);
    const destDir = destDirectory.path;
    const sourceFiles = this.listChunkFiles(sourceDir);

    if (sourceFiles.length === 0) {
      cleanUpTempFiles(sourceDir);
      cleanUpTempFiles(destDir);
      if (this.emitWhenEmpty === true) {
        this.eventEmitter.emit('RulesApplied', destDirectory.name);
      }
      return;
    }

    for (let index = 0; index < sourceFiles.length; index += 1) {
      await this.processOneFile(sourceFiles[index], destDir, index, sourceFiles.length);
    }

    cleanUpTempFiles(sourceDir);
    this.eventEmitter.emit('RulesApplied', destDirectory.name);
  }

  listChunkFiles(sourceDir) {
    return fs
      .readdirSync(sourceDir)
      .sort((a, b) => this.chunkIndex(a) - this.chunkIndex(b))
      .map((file) => path.join(sourceDir, file));
  }

  chunkIndex(fileName) {
    const match = fileName.match(/chunk_(\d+)\.json$/);
    return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]);
  }

  async processOneFile(sourceFile, destDir, index, totalFiles) {
    const lines = [];
    for await (const line of JsonLineFile.readNonEmptyLines(sourceFile)) {
      lines.push(this.parseLine(line));
    }

    const outputLines = await this.processChunk(lines, {
      index,
      totalFiles,
      sourceFile
    });
    const destFile = path.join(destDir, path.basename(sourceFile));
    await JsonLineFile.writeLines(destFile, outputLines || []);
  }
}

module.exports = ChunkDirectoryProcessor;
