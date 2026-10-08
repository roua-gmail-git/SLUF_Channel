const fs = require('fs');
const path = require('path');

class EnvLoader {
  static load(envPath = path.join(__dirname, '..', '.env')) {
    if (!fs.existsSync(envPath)) {
      return;
    }

    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    lines.forEach((line) => {
      const trimmedLine = line.trim();
      if (trimmedLine.length === 0 || trimmedLine.startsWith('#')) {
        return;
      }

      const separatorIndex = trimmedLine.indexOf('=');
      if (separatorIndex <= 0) {
        return;
      }

      const key = trimmedLine.slice(0, separatorIndex).trim();
      const value = EnvLoader.cleanValue(trimmedLine.slice(separatorIndex + 1).trim());
      if (process.env[key] == undefined) {
        process.env[key] = value;
      }
    });
  }

  static cleanValue(value) {
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      return value.slice(1, -1);
    }
    return value;
  }
}

module.exports = EnvLoader;
