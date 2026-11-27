const fs = require('fs');
const zlib = require('zlib');

const JsonLineFile = require('../largeSteps/JsonLineFile');
const { compareTimestamps } = require('../timestamp_utils');

function readStreamFor(filePath) {
  if (filePath.endsWith('.gz') === true) {
    return fs.createReadStream(filePath).pipe(zlib.createGunzip());
  }
  return fs.createReadStream(filePath, { encoding: 'utf8' });
}

function resolveExistingPath(filePath) {
  const candidates = [
    filePath,
    filePath + '.txt.gz',
    filePath + '.gz',
    filePath + '.txt'
  ];

  return candidates.find((candidate) => fs.existsSync(candidate) === true);
}

function normalizeJsonLine(line) {
  const jsonStart = line.indexOf('{');
  return jsonStart === -1 ? line : line.slice(jsonStart);
}

class TimestampGroupedSourceReader {
  constructor(source) {
    this.source = source;
    this.iterator = JsonLineFile.readNonEmptyLines(readStreamFor(source.path))[Symbol.asyncIterator]();
    this.bufferedLine = undefined;
    this.lineCount = 0;
    this.done = false;
  }

  async nextGroup() {
    if (this.done === true) {
      return undefined;
    }

    let timestampKey;
    const lines = new Set();

    while (true) {
      const rawLine = await this.nextLine();
      if (rawLine === undefined) {
        this.done = true;
        break;
      }

      this.lineCount += 1;
      const line = normalizeJsonLine(rawLine);
      const parsedLine = JSON.parse(line);
      const lineTimestampKey = String(parsedLine.Timestamp);

      if (timestampKey === undefined) {
        timestampKey = lineTimestampKey;
      }

      if (lineTimestampKey !== timestampKey) {
        this.bufferedLine = rawLine;
        this.lineCount -= 1;
        break;
      }

      lines.add(line);
    }

    if (timestampKey === undefined) {
      return undefined;
    }

    return {
      timestampKey,
      lines
    };
  }

  async nextLine() {
    if (this.bufferedLine !== undefined) {
      const line = this.bufferedLine;
      this.bufferedLine = undefined;
      return line;
    }

    const next = await this.iterator.next();
    return next.done === true ? undefined : next.value;
  }
}

function minTimestamp(groupsBySourceId) {
  let selectedTimestamp;

  for (const group of groupsBySourceId.values()) {
    if (group === undefined) {
      continue;
    }
    if (
      selectedTimestamp === undefined ||
      compareTimestamps(group.timestampKey, selectedTimestamp) < 0
    ) {
      selectedTimestamp = group.timestampKey;
    }
  }

  return selectedTimestamp;
}

function sourceIdsForLineAtTimestamp(sourceIds, groupsBySourceId, timestampKey, line) {
  const presentIn = [];

  for (const sourceId of sourceIds) {
    const group = groupsBySourceId.get(sourceId);
    if (
      group !== undefined &&
      group.timestampKey === timestampKey &&
      group.lines.has(line) === true
    ) {
      presentIn.push(sourceId);
    }
  }

  return presentIn;
}

async function collectAuditLineDifferences(sources) {
  const normalizedSources = sources
    .map((source) => {
      const resolvedPath = resolveExistingPath(source.path);
      if (resolvedPath === undefined) {
        return undefined;
      }
      return Object.assign({}, source, { path: resolvedPath });
    })
    .filter((source) => source !== undefined);
  const readers = new Map();
  const groupsBySourceId = new Map();
  const sourceIds = normalizedSources.map((source) => source.id);
  const missingBySource = {};

  for (const source of normalizedSources) {
    const reader = new TimestampGroupedSourceReader(source);
    readers.set(source.id, reader);
    groupsBySourceId.set(source.id, await reader.nextGroup());
    missingBySource[source.id] = [];
  }

  while (true) {
    const timestampKey = minTimestamp(groupsBySourceId);
    if (timestampKey === undefined) {
      break;
    }

    const unionLines = new Set();
    for (const group of groupsBySourceId.values()) {
      if (group !== undefined && group.timestampKey === timestampKey) {
        for (const line of group.lines) {
          unionLines.add(line);
        }
      }
    }

    for (const line of unionLines) {
      const presentIn = sourceIdsForLineAtTimestamp(sourceIds, groupsBySourceId, timestampKey, line);
      for (const sourceId of sourceIds) {
        if (presentIn.includes(sourceId) === false) {
          missingBySource[sourceId].push({
            line,
            presentIn
          });
        }
      }
    }

    for (const sourceId of sourceIds) {
      const group = groupsBySourceId.get(sourceId);
      if (group !== undefined && group.timestampKey === timestampKey) {
        const reader = readers.get(sourceId);
        groupsBySourceId.set(sourceId, await reader.nextGroup());
      }
    }
  }

  const sourceSummaries = normalizedSources.map((source) => {
    return {
      id: source.id,
      path: source.path,
      role: source.role,
      lineCount: readers.get(source.id)?.lineCount ?? 0
    };
  });
  const hasDifferences = Object.values(missingBySource).some((items) => items.length > 0);
  const lineCounts = new Set(sourceSummaries.map((source) => source.lineCount));

  return {
    sources: sourceSummaries,
    missingBySource,
    hasDifferences,
    lineCountsDiffer: lineCounts.size > 1
  };
}

function formatAuditLineDifferenceSummary(report) {
  if (
    report == undefined ||
    (report.hasDifferences !== true && report.lineCountsDiffer !== true)
  ) {
    return '';
  }

  const sections = ['Internal Judge Line Differences:', '', 'File line counts:'];
  for (const source of report.sources) {
    sections.push(`${source.id}: ${source.lineCount} lines (${source.path})`);
  }

  for (const source of report.sources) {
    const missingItems = report.missingBySource[source.id] ?? [];
    if (missingItems.length === 0) {
      continue;
    }

    sections.push('');
    sections.push(`Lines missing from ${source.id} but present in another machine file:`);
    for (const item of missingItems) {
      sections.push(`Present in: ${item.presentIn.join(', ')}`);
      sections.push(item.line);
    }
  }

  return sections.join('\n');
}

function missingLinesForSource(report, sourceId) {
  return (report?.missingBySource?.[sourceId] ?? []).map((item) => item.line);
}

module.exports = {
  collectAuditLineDifferences,
  formatAuditLineDifferenceSummary,
  missingLinesForSource,
  resolveExistingPath
};
