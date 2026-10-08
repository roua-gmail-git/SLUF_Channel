const fs = require('fs');

const REQUIRED_FOLDERS = [
  './Files',
  './Files/under_modification',
  './Files/Ended',
  './Files/Closed',
  './Files/Closed/fileHashes',
  './Files/Closed/masterFiles',
  './Files/Auditor_Files',
  './Files/Auditor_Files/beforeMerging',
  './Files/Auditor_Files/closed',
  './Files/Auditor_Files/Summaries',
  './Files/Auditor_Files/under_modifications'
];

class RequiredFolders {
  static ensureAll() {
    REQUIRED_FOLDERS.forEach((folder) => {
      if (!fs.existsSync(folder)) {
        fs.mkdirSync(folder, { recursive: true });
      }
    });
  }
}

module.exports = RequiredFolders;
