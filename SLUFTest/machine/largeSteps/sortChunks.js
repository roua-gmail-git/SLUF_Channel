const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const JsonChunkSorter = require('./JsonChunkSorter');

function createReadStream(inputFile) {
  const readStream = fs.createReadStream(inputFile);
  if (path.extname(inputFile) === '.gz') {
    return readStream.pipe(zlib.createGunzip());
  }
  return readStream;
}

function Sorting(inputFile, tmpDirectoryPath, eventEmitter) {
  const sorter = new JsonChunkSorter();
  sorter
    .sortAndWriteChunks(createReadStream(inputFile), tmpDirectoryPath, eventEmitter)
    .catch((err) => console.error('Error sorting chunks:', err));
}

module.exports = Sorting;
module.exports.JsonChunkSorter = JsonChunkSorter;
