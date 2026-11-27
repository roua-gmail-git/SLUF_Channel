const SortedChunkMerger = require('./SortedChunkMerger');

async function sortDeleteMergeChunks(outputFileName, tempDirectoryName, outputDirectoryName, eventEmitter) {
  const merger = new SortedChunkMerger();
  await merger.merge(outputFileName, tempDirectoryName, outputDirectoryName, eventEmitter);
}

module.exports = sortDeleteMergeChunks;
module.exports.SortedChunkMerger = SortedChunkMerger;
