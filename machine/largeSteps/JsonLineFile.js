const fs = require('fs');
const readline = require('readline');
const { finished } = require('stream/promises');

class JsonLineFile {
  static createLineReader(input) {
    return readline.createInterface({
      input,
      crlfDelay: Infinity
    });
  }

  static async *readNonEmptyLines(input) {
    const stream = typeof input === 'string'
      ? fs.createReadStream(input, { encoding: 'utf8' })
      : input;
    const reader = JsonLineFile.createLineReader(stream);
    let lineCount = 0;

    for await (const line of reader) {
      if (line !== '') {
        yield line;
        lineCount += 1;
        await JsonLineFile.backgroundYield(lineCount);
      }
    }
  }

  static async writeLines(filePath, lines, flags = 'w') {
    return new Promise((resolve, reject) => {
      const writeStream = fs.createWriteStream(filePath, {
        flags,
        encoding: 'utf8'
      });
      let index = 0;

      writeStream.on('error', reject);
      writeStream.on('finish', resolve);

      const writeNext = () => {
        while (index < lines.length) {
          const canContinue = writeStream.write(lines[index] + '\n');
          index += 1;
          if (JsonLineFile.shouldBackgroundYield(index) === true) {
            setTimeout(writeNext, JsonLineFile.backgroundYieldMs());
            return;
          }
          if (canContinue === false) {
            writeStream.once('drain', writeNext);
            return;
          }
        }
        writeStream.end();
      };

      writeNext();
    });
  }

  static async writeLine(writeStream, line) {
    if (writeStream.write(line + '\n') === true) {
      await JsonLineFile.backgroundYield();
      return;
    }
    await new Promise((resolve) => writeStream.once('drain', resolve));
    await JsonLineFile.backgroundYield();
  }

  static endStream(writeStream) {
    writeStream.end();
    return finished(writeStream);
  }

  static backgroundEnabled() {
    return process.env.MACHINE_QUGRIDS_BACKGROUND_TASK === '1';
  }

  static backgroundYieldEvery() {
    if (process.env.MACHINE_QUGRIDS_BACKGROUND_YIELD_LINES === '0') {
      return 0;
    }
    const parsed = Number(process.env.MACHINE_QUGRIDS_BACKGROUND_YIELD_LINES);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 64;
  }

  static backgroundYieldMs() {
    const parsed = Number(process.env.MACHINE_QUGRIDS_BACKGROUND_YIELD_MS);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 5;
  }

  static shouldBackgroundYield(count) {
    if (JsonLineFile.backgroundEnabled() !== true) {
      return false;
    }
    const yieldEvery = JsonLineFile.backgroundYieldEvery();
    if (yieldEvery <= 0) {
      return false;
    }
    return count % yieldEvery === 0;
  }

  static async backgroundYield(count = ++JsonLineFile.backgroundCounter) {
    if (JsonLineFile.shouldBackgroundYield(count) !== true) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, JsonLineFile.backgroundYieldMs()));
  }
}

JsonLineFile.backgroundCounter = 0;

module.exports = JsonLineFile;
