const fs = require('fs');
const path = require('path');
const os = require('os');

class TempDirectory {
  static counter = 0;
  static activePaths = new Set();
  static exitCleanupRegistered = false;

  static projectRoot() {
    return path.resolve(__dirname, '..');
  }

  static root() {
    const configuredTempDir = process.env.MACHINE_QUGRIDS_TMP_DIR;

    if (configuredTempDir !== undefined && configuredTempDir.trim() !== '') {
      const trimmedTempDir = configuredTempDir.trim();
      return path.isAbsolute(trimmedTempDir)
        ? trimmedTempDir
        : path.resolve(TempDirectory.projectRoot(), trimmedTempDir);
    }

    return os.tmpdir();
  }

  static pathFor(name) {
    return path.join(TempDirectory.root(), name);
  }

  static uniqueName(baseName) {
    const cleanBaseName = String(baseName || 'tmp')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');
    const parentName = path.posix.dirname(cleanBaseName);
    const leafName = path.posix.basename(cleanBaseName);
    const token = [
      Date.now().toString(36),
      process.pid,
      ++TempDirectory.counter,
      Math.random().toString(36).slice(2, 8)
    ].join('-');
    const uniqueLeafName = `${leafName}__${token}`;

    return parentName === '.' ? uniqueLeafName : `${parentName}/${uniqueLeafName}`;
  }

  static create(baseName) {
    TempDirectory.registerExitCleanup();

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const name = TempDirectory.uniqueName(baseName);
      const dir = TempDirectory.pathFor(name);
      fs.mkdirSync(path.dirname(dir), { recursive: true });

      try {
        fs.mkdirSync(dir);
        TempDirectory.activePaths.add(dir);
        return {
          name,
          path: dir
        };
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw error;
        }
      }
    }

    throw new Error('Unable to create a unique temporary directory');
  }

  static cleanupActivePaths() {
    for (const dir of TempDirectory.activePaths) {
      TempDirectory.cleanupPath(dir);
    }
    TempDirectory.activePaths.clear();
  }

  static cleanupPath(dir) {
    fs.rmSync(dir, {
      recursive: true,
      force: true
    });
  }

  static cleanupStaleForDeadProcesses() {
    const root = TempDirectory.root();
    if (fs.existsSync(root) === false) {
      return;
    }

    for (const entry of fs.readdirSync(root)) {
      const dir = path.join(root, entry);
      if (fs.lstatSync(dir).isDirectory() === false) {
        continue;
      }

      const ownerPid = TempDirectory.pidFromName(entry);
      if (
        ownerPid !== undefined &&
        ownerPid !== process.pid &&
        TempDirectory.processExists(ownerPid) === false
      ) {
        TempDirectory.cleanupPath(dir);
      }
    }
  }

  static pidFromName(name) {
    const match = String(name).match(/__[^-]+-(\d+)-\d+-[^-]+$/);
    return match === null ? undefined : Number(match[1]);
  }

  static processExists(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === 'EPERM';
    }
  }

  static registerExitCleanup() {
    if (TempDirectory.exitCleanupRegistered === true) {
      return;
    }

    TempDirectory.exitCleanupRegistered = true;
    process.once('exit', () => {
      TempDirectory.cleanupActivePaths();
    });
    process.once('SIGINT', () => {
      TempDirectory.cleanupActivePaths();
      process.exit(130);
    });
    process.once('SIGTERM', () => {
      TempDirectory.cleanupActivePaths();
      process.exit(143);
    });
  }

  static ensure(name) {
    const dir = TempDirectory.pathFor(name);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  static ensureEmpty(name) {
    return TempDirectory.create(name).path;
  }
}

module.exports = TempDirectory;
