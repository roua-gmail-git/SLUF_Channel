const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { StringDecoder } = require('string_decoder');

function streamNewLinesPathFor(filePath) {
  return filePath + '.stream-new-lines';
}

async function finalizeForRead(file) {
  if (file != undefined && typeof file.finalize_for_read === 'function') {
    await file.finalize_for_read();
    return;
  }
  if (file != undefined && typeof file.wait_for_flush === 'function') {
    await file.wait_for_flush();
  }
}

async function ensureFileExists(filePath) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const handle = await fs.promises.open(filePath, 'a');
  await handle.close();
}

async function ensureTrailingNewline(filePath) {
  await ensureFileExists(filePath);

  const handle = await fs.promises.open(filePath, 'r+');
  try {
    const stats = await handle.stat();
    if (stats.size === 0) {
      return;
    }

    const lastByte = Buffer.alloc(1);
    await handle.read(lastByte, 0, 1, stats.size - 1);
    if (lastByte[0] !== 10) {
      await handle.write(Buffer.from('\n'), 0, 1, stats.size);
    }
  } finally {
    await handle.close();
  }
}

async function prepareMergedFileForStreaming(localMasterFile, mergedFile) {
  await finalizeForRead(localMasterFile);
  await fs.promises.mkdir(path.dirname(mergedFile.path), { recursive: true });
  await fs.promises.copyFile(localMasterFile.path, mergedFile.path);
  await ensureTrailingNewline(mergedFile.path);
  mergedFile.trustedBaseFilePath = localMasterFile.path;
  mergedFile.streamNewLinesPath = streamNewLinesPathFor(mergedFile.path);
  await fs.promises.writeFile(mergedFile.streamNewLinesPath, '');
}

function normalizeLine(line) {
  return String(line ?? '').replace(/\r$/, '');
}

async function seedSeenLinesFromFile(filePath, seenLines) {
  await ensureFileExists(filePath);

  const reader = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity
  });

  for await (const line of reader) {
    const normalizedLine = normalizeLine(line);
    if (normalizedLine !== '') {
      seenLines.add(normalizedLine);
    }
  }
}

async function loadTrustedBaseLines(filePath) {
  const lines = new Set();
  let lineCount = 0;

  if (filePath == undefined) {
    return {
      lines,
      lineCount
    };
  }

  await ensureFileExists(filePath);
  const reader = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity
  });

  for await (const line of reader) {
    const normalizedLine = normalizeLine(line);
    if (normalizedLine === '') {
      continue;
    }
    lineCount += 1;
    lines.add(normalizedLine);
  }

  return {
    lines,
    lineCount
  };
}

function decodedStream(readable, contentEncoding) {
  const encoding = String(contentEncoding ?? '').toLowerCase();
  if (encoding.includes('gzip') === true) {
    return readable.pipe(zlib.createGunzip());
  }
  return readable;
}

class AuditLineDifferenceTransform extends Transform {
  constructor(trustedBaseLines, trustedBaseLineCount) {
    super();
    this.trustedBaseLines = new Set(trustedBaseLines);
    this.missingFromRemote = new Set(trustedBaseLines);
    this.extraLines = [];
    this.extraLineLookup = new Set();
    this.decoder = new StringDecoder('utf8');
    this.pending = '';
    this.trustedBaseLineCount = trustedBaseLineCount;
    this.remoteLineCount = 0;
  }

  _transform(chunk, encoding, callback) {
    try {
      this.consumeText(this.decoder.write(chunk));
      callback(undefined, chunk);
    } catch (error) {
      callback(error);
    }
  }

  _flush(callback) {
    try {
      this.consumeText(this.decoder.end());
      if (this.pending !== '') {
        this.consumeLine(this.pending);
        this.pending = '';
      }
      callback();
    } catch (error) {
      callback(error);
    }
  }

  consumeText(text) {
    if (text === '') {
      return;
    }

    this.pending += text;
    const lines = this.pending.split('\n');
    this.pending = lines.pop() ?? '';
    lines.forEach((line) => this.consumeLine(line));
  }

  consumeLine(line) {
    const normalizedLine = normalizeLine(line);
    if (normalizedLine === '') {
      return;
    }

    this.remoteLineCount += 1;
    if (this.trustedBaseLines.has(normalizedLine) === true) {
      this.missingFromRemote.delete(normalizedLine);
      return;
    }

    if (this.extraLineLookup.has(normalizedLine) === false) {
      this.extraLineLookup.add(normalizedLine);
      this.extraLines.push(normalizedLine);
    }
  }

  result() {
    return {
      localLineCount: this.trustedBaseLineCount,
      remoteLineCount: this.remoteLineCount,
      missingFromLocal: this.extraLines,
      missingFromRemote: Array.from(this.missingFromRemote)
    };
  }
}

async function auditTransformForTrustedBase(filePath) {
  if (filePath == undefined) {
    return undefined;
  }

  const trustedBase = await loadTrustedBaseLines(filePath);
  return new AuditLineDifferenceTransform(
    trustedBase.lines,
    trustedBase.lineCount
  );
}

class UniqueLineTransform extends Transform {
  constructor(seenLines) {
    super();
    this.seenLines = seenLines;
    this.decoder = new StringDecoder('utf8');
    this.pending = '';
    this.writtenLines = 0;
    this.skippedDuplicateLines = 0;
  }

  _transform(chunk, encoding, callback) {
    try {
      this.consumeText(this.decoder.write(chunk));
      callback();
    } catch (error) {
      callback(error);
    }
  }

  _flush(callback) {
    try {
      this.consumeText(this.decoder.end());
      if (this.pending !== '') {
        this.consumeLine(this.pending);
        this.pending = '';
      }
      callback();
    } catch (error) {
      callback(error);
    }
  }

  consumeText(text) {
    if (text === '') {
      return;
    }

    this.pending += text;
    const lines = this.pending.split('\n');
    this.pending = lines.pop() ?? '';
    lines.forEach((line) => this.consumeLine(line));
  }

  consumeLine(line) {
    const normalizedLine = normalizeLine(line);
    if (normalizedLine === '') {
      return;
    }

    if (this.seenLines.has(normalizedLine) === true) {
      this.skippedDuplicateLines += 1;
      return;
    }

    this.seenLines.add(normalizedLine);
    this.writtenLines += 1;
    this.push(normalizedLine + '\n');
  }
}

class TeeWriteTransform extends Transform {
  constructor(filePath) {
    super();
    this.writeStream = fs.createWriteStream(filePath, {
      flags: 'a',
      encoding: 'utf8'
    });
    this.writeStream.on('error', (error) => this.destroy(error));
  }

  _transform(chunk, encoding, callback) {
    const done = (error) => {
      if (error != undefined) {
        callback(error);
        return;
      }
      callback(undefined, chunk);
    };

    if (this.writeStream.write(chunk, encoding) === false) {
      this.writeStream.once('drain', done);
      return;
    }
    done();
  }

  _flush(callback) {
    this.writeStream.end(callback);
  }

  _destroy(error, callback) {
    if (error != undefined) {
      this.writeStream.destroy();
    }
    callback(error);
  }
}

async function appendDecodedStreamToFile(readable, outputFilePath, options = {}) {
  await ensureTrailingNewline(outputFilePath);
  const uniqueLines = new UniqueLineTransform(options.seenLines ?? new Set());
  const auditTransform = await auditTransformForTrustedBase(options.trustedBaseFilePath);
  const transforms = [decodedStream(readable, options.contentEncoding)];
  if (auditTransform != undefined) {
    transforms.push(auditTransform);
  }
  transforms.push(uniqueLines);
  if (options.newLinesFilePath != undefined) {
    transforms.push(new TeeWriteTransform(options.newLinesFilePath));
  }
  await pipeline(
    ...transforms,
    fs.createWriteStream(outputFilePath, { flags: 'a' })
  );
  await ensureTrailingNewline(outputFilePath);
  return {
    writtenLines: uniqueLines.writtenLines,
    skippedDuplicateLines: uniqueLines.skippedDuplicateLines,
    auditLineDifference: auditTransform?.result()
  };
}

class SerialStreamAppender {
  constructor(outputFilePath) {
    this.outputFilePath = outputFilePath;
    this.queue = Promise.resolve();
    this.seenLines = new Set();
    this.seenLinesLoaded = false;
  }

  async loadSeenLines() {
    if (this.seenLinesLoaded === true) {
      return;
    }
    await seedSeenLinesFromFile(this.outputFilePath, this.seenLines);
    this.seenLinesLoaded = true;
  }

  append(readable, options = {}) {
    if (typeof readable.pause === 'function') {
      readable.pause();
    }

    const task = this.queue.then(async () => {
      await this.loadSeenLines();
      return appendDecodedStreamToFile(readable, this.outputFilePath, {
        ...options,
        seenLines: this.seenLines,
        trustedBaseFilePath: options.trustedBaseFilePath
      });
    });

    this.queue = task.catch(() => {});
    return task;
  }
}

module.exports = {
  appendDecodedStreamToFile,
  ensureTrailingNewline,
  prepareMergedFileForStreaming,
  SerialStreamAppender,
  streamNewLinesPathFor,
  UniqueLineTransform
};
