const events = require('events');
const fs = require('fs');
const path = require('path');

const Sorting = require('../largeSteps/sortChunks');
const sortDeleteMergeChunks = require('../largeSteps/mergeChunks');
const splitbothFiles = require('./splitfile');
const processFiles = require('./processingFiles');
const TempDirectory = require('../largeSteps/TempDirectory');
const cleanUpTempFiles = require('../largeSteps/clean');

class RemoteFilesMerger {
  constructor(mergedFile, eventEmitter, filePathsArray, myfile) {
    this.mergedFile = mergedFile;
    this.eventEmitter = eventEmitter;
    this.filePathsArray = filePathsArray;
    this.myfile = myfile;
    this.namespaceName = TempDirectory.uniqueName(myfile.name.slice(0, 8));
    this.dirname = this.namespaceName + '/';
  }

  async run() {
    this.myTempDir = TempDirectory.ensure(this.namespaceName);
    await this.copyBaseFile();
    for (let i = 0; i < this.filePathsArray.length; i += 1) {
      await this.processRemoteFile(this.filePathsArray[i]);
    }
    cleanUpTempFiles(this.myTempDir);
    this.eventEmitter.emit('mergingISdone', this.mergedFile);
  }

  async copyBaseFile() {
    if (this.myfile != undefined && typeof this.myfile.finalize_for_read === 'function') {
      await this.myfile.finalize_for_read();
    } else if (this.myfile != undefined && typeof this.myfile.wait_for_flush === 'function') {
      await this.myfile.wait_for_flush();
    }
    await fs.promises.copyFile(this.myfile.path, this.mergedFile.path);
  }

	  resolveRemoteDataPath(remoteFilePath) {
	    const candidates = [
	      remoteFilePath + '.txt.gz',
	      remoteFilePath + '.gz',
	      remoteFilePath + '.txt',
	      remoteFilePath
	    ];
	    const resolvedPath = candidates.find((candidate) => fs.existsSync(candidate) === true);
	    if (resolvedPath == undefined) {
	      throw new Error('Remote file data not found for ' + remoteFilePath);
	    }
	    return resolvedPath;
	  }

	  processRemoteFile(othersFilePath) {
	    return new Promise((resolve, reject) => {
	      const remoteFilePath = typeof othersFilePath === 'string' ? othersFilePath : othersFilePath?.filePath;
	      let remoteDataPath;
	      try {
	        remoteDataPath = this.resolveRemoteDataPath(remoteFilePath);
	      } catch (error) {
	        reject(error);
	        return;
	      }
	      const remoteEventEmitter = new events.EventEmitter();

      remoteEventEmitter.once('mergingISdone', resolve);
      remoteEventEmitter.on('ChunksSorted_duplicatesRemoved_Merged', async (mergingTempDirName) => {
        try {
          const myChunksDir = this.dirname + 'myfileChunks_' + this.myfile.name.slice(0, 8);
          const otherChunksDir = this.dirname + 'othersfileChunks_' + path.posix.basename(mergingTempDirName);
          const splitResult = await splitbothFiles(
            this.mergedFile.path,
            mergingTempDirName + '/sorted_others_file.txt',
            myChunksDir,
            otherChunksDir
          );
          if (splitResult === undefined) {
            throw new Error('Unable to split files before merging remote data');
          }
          await processFiles(
            this.mergedFile.path,
            splitResult.myDirName,
            splitResult.otherDirName,
            remoteEventEmitter
          );
        } catch (error) {
          reject(error);
        }
      });

      remoteEventEmitter.on('ChunkedAndSorted', (sortingTempDirName) => {
        const mergingTempDirName = this.dirname + 'merging_after_' + path.posix.basename(sortingTempDirName);
        sortDeleteMergeChunks(
          'sorted_others_file.txt',
          sortingTempDirName,
          mergingTempDirName,
          remoteEventEmitter
        );
      });

	      const sortingTempDirName =
	        this.dirname + 'sorting_' + this.myfile.name.slice(0, 8) + '_' + remoteFilePath.slice(-8);
	      Sorting(remoteDataPath, sortingTempDirName, remoteEventEmitter);
	    });
	  }

}

async function mergingFiles(mergedFile, eventEmitter, filePathsArray, myfile) {
  const merger = new RemoteFilesMerger(mergedFile, eventEmitter, filePathsArray, myfile);
  return merger.run().catch((error) => {
    console.error('Error merging remote files:', error);
  });
}

module.exports = mergingFiles;
module.exports.RemoteFilesMerger = RemoteFilesMerger;
