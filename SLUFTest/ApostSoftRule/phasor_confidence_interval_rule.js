'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const RECORD_PREFIXES = {
  'Transaction:': 'Transaction',
  'ACK:': 'ACK'
};

const PHASOR_FIELDS = [
  { name: 'phasor1.real', read: (sample) => sample.phasors.phasor1.real },
  { name: 'phasor1.imag', read: (sample) => sample.phasors.phasor1.imag },
  { name: 'phasor2.real', read: (sample) => sample.phasors.phasor2.real },
  { name: 'phasor2.imag', read: (sample) => sample.phasors.phasor2.imag }
];

const MAX_REPORTED_SKIPPED_GROUPS = 20;
const MAX_REPORTED_WARNINGS = 20;
const DEFAULT_METRICS_FILE_PATH = path.join(
  __dirname,
  'phasor_confidence_interval_metrics.jsonl'
);
const DISCARD_FIRST_DURATION_VALUES = 5;

function groupKey(requester, timestamp) {
  return String(requester) + '\u0000' + String(timestamp);
}

function decodeRecordLine(line, lineNumber) {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return { type: 'empty' };
  }

  for (const [prefix, type] of Object.entries(RECORD_PREFIXES)) {
    if (trimmed.startsWith(prefix) === false) {
      continue;
    }

    const jsonText = trimmed.slice(prefix.length).trim();
    try {
      return {
        type,
        message: JSON.parse(jsonText),
        lineNumber
      };
    } catch (error) {
      return {
        type: 'malformed',
        lineNumber,
        reason: 'invalid_json',
        detail: error.message
      };
    }
  }

  return {
    type: 'malformed',
    lineNumber,
    reason: 'unknown_prefix'
  };
}

function decodeFrame(data) {
  if (Buffer.isBuffer(data)) {
    return Buffer.from(data);
  }
  if (data instanceof Uint8Array) {
    return Buffer.from(data);
  }
  if (typeof data !== 'string' || data.length === 0) {
    return undefined;
  }
  return Buffer.from(data, 'base64');
}

function extractFixedPhasors(data) {
  const frame = decodeFrame(data);
  if (frame == undefined || frame.length < 2) {
    return { usable: false, reason: 'missing_or_empty_data' };
  }

  const sync = frame.subarray(0, 2).toString('hex').toLowerCase();
  if (sync !== 'aa01') {
    return { usable: false, reason: 'non_data_frame', sync };
  }

  if (frame.length < 24) {
    return { usable: false, reason: 'data_frame_too_short', sync, frameBytes: frame.length };
  }

  const declaredFrameBytes = frame.readUInt16BE(2);
  if (declaredFrameBytes !== frame.length) {
    return {
      usable: false,
      reason: 'declared_size_mismatch',
      sync,
      declaredFrameBytes,
      frameBytes: frame.length
    };
  }

  return {
    usable: true,
    sync,
    frameBytes: frame.length,
    idcode: frame.readUInt16BE(4),
    phasors: {
      phasor1: {
        real: frame.readInt16BE(16),
        imag: frame.readInt16BE(18)
      },
      phasor2: {
        real: frame.readInt16BE(20),
        imag: frame.readInt16BE(22)
      }
    }
  };
}

function phasorSignature(phasors) {
  return [
    phasors.phasor1.real,
    phasors.phasor1.imag,
    phasors.phasor2.real,
    phasors.phasor2.imag
  ].join('|');
}

function addLimited(target, item, limit) {
  if (target.length < limit) {
    target.push(item);
  }
}

function createEmptySummary() {
  return {
    recordsRead: 0,
    transactionsRead: 0,
    acksRead: 0,
    malformedLines: 0,
    usableDataRecords: 0,
    nonDataRecords: 0,
    invalidDataRecords: 0,
    groupsSeen: 0,
    groupsChecked: 0,
    groupsSkipped: 0,
    outliersFound: 0,
    duplicateActorConflicts: 0
  };
}

function ensureGroup(groups, requester, timestamp) {
  const key = groupKey(requester, timestamp);
  let group = groups.get(key);
  if (group == undefined) {
    group = {
      requester: String(requester),
      timestamp: String(timestamp),
      transactionCount: 0,
      ackCount: 0,
      usableSamplesByActor: new Map(),
      skippedRecords: [],
      duplicateActorConflicts: []
    };
    groups.set(key, group);
  }
  return group;
}

function addSampleToGroup(group, sample) {
  const existing = group.usableSamplesByActor.get(sample.actor);
  if (existing == undefined) {
    group.usableSamplesByActor.set(sample.actor, sample);
    return;
  }

  if (existing.signature === sample.signature) {
    existing.duplicateLines.push(sample.lineNumber);
    return;
  }

  group.duplicateActorConflicts.push({
    actor: sample.actor,
    firstLine: existing.lineNumber,
    conflictingLine: sample.lineNumber
  });
}

function sampleStdDev(values, mean) {
  if (values.length < 2) {
    return 0;
  }
  const squaredDistance = values.reduce((sum, value) => {
    const delta = value - mean;
    return sum + (delta * delta);
  }, 0);
  return Math.sqrt(squaredDistance / (values.length - 1));
}

function durationMs(durationNs) {
  return Number(durationNs) / 1_000_000;
}

function mean(values) {
  if (values.length === 0) {
    return 0;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function durationStats(durationValues) {
  const values = durationValues.slice(DISCARD_FIRST_DURATION_VALUES);
  const average = mean(values);
  return {
    durationsRecorded: durationValues.length,
    discardedFirstDurations: Math.min(DISCARD_FIRST_DURATION_VALUES, durationValues.length),
    durationsUsed: values.length,
    meanDurationMs: average,
    standardDevDurationMs: sampleStdDev(values, average)
  };
}

function checkOneField(group, samples, field) {
  const outliers = [];

  for (const candidate of samples) {
    const comparisonSamples = samples.filter((sample) => sample !== candidate);
    if (comparisonSamples.length !== 2) {
      continue;
    }

    const comparisonValues = comparisonSamples.map((sample) => field.read(sample));
    const mean = comparisonValues.reduce((sum, value) => sum + value, 0) / comparisonValues.length;
    const stdDev = sampleStdDev(comparisonValues, mean);
    const lower = mean - (4 * stdDev);
    const upper = mean + (4 * stdDev);
    const candidateValue = field.read(candidate);

    if (candidateValue < lower || candidateValue > upper) {
      outliers.push({
        requester: group.requester,
        timestamp: group.timestamp,
        field: field.name,
        outlierActor: candidate.actor,
        outlierType: candidate.recordType,
        outlierLine: candidate.lineNumber,
        value: candidateValue,
        basis: comparisonSamples.map((sample, index) => ({
          actor: sample.actor,
          type: sample.recordType,
          line: sample.lineNumber,
          value: comparisonValues[index]
        })),
        mean,
        sampleStdDev: stdDev,
        lower,
        upper
      });
    }
  }

  return outliers;
}

function checkGroup(group) {
  if (group.transactionCount === 0) {
    return { checked: false, reason: 'missing_transaction' };
  }
  if (group.ackCount === 0) {
    return { checked: false, reason: 'missing_ack' };
  }
  if (group.duplicateActorConflicts.length > 0) {
    return {
      checked: false,
      reason: 'duplicate_actor_conflict',
      duplicateActorConflicts: group.duplicateActorConflicts
    };
  }

  const samples = Array.from(group.usableSamplesByActor.values());
  if (samples.length !== 3) {
    return {
      checked: false,
      reason: 'expected_three_unique_actors',
      usableActorCount: samples.length,
      actors: samples.map((sample) => sample.actor)
    };
  }

  const metricStartedNs = process.hrtime.bigint();
  const outliers = PHASOR_FIELDS.flatMap((field) => checkOneField(group, samples, field));
  const metricDurationNs = process.hrtime.bigint() - metricStartedNs;

  return {
    checked: true,
    actors: samples.map((sample) => sample.actor),
    outliers,
    metric: {
      durationMs: durationMs(metricDurationNs)
    }
  };
}

function writeMetricsFile(metricsFilePath, metricRecords) {
  if (metricRecords.length === 0) {
    return;
  }
  const output = metricRecords.map((record) => JSON.stringify(record)).join('\n') + '\n';
  fs.appendFileSync(metricsFilePath, output);
}

async function runPhasorConfidenceIntervalRule(filePath, options = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new Error('A master file path is required.');
  }

  const metricsFilePath = options.metricsFilePath || DEFAULT_METRICS_FILE_PATH;
  const groups = new Map();
  const summary = createEmptySummary();
  const warnings = [];

  const reader = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity
  });

  let lineNumber = 0;
  for await (const line of reader) {
    lineNumber++;
    const record = decodeRecordLine(line, lineNumber);

    if (record.type === 'empty') {
      continue;
    }

    summary.recordsRead++;

    if (record.type === 'malformed') {
      summary.malformedLines++;
      addLimited(warnings, record, MAX_REPORTED_WARNINGS);
      continue;
    }

    const message = record.message;
    const requester = message?.Requester;
    const timestamp = message?.Timestamp;
    if (requester == undefined || timestamp == undefined) {
      summary.malformedLines++;
      addLimited(warnings, {
        type: 'malformed',
        lineNumber,
        reason: 'missing_requester_or_timestamp'
      }, MAX_REPORTED_WARNINGS);
      continue;
    }

    const group = ensureGroup(groups, requester, timestamp);
    const actor = record.type === 'Transaction' ? message.Requester : message.Replier;

    if (record.type === 'Transaction') {
      group.transactionCount++;
      summary.transactionsRead++;
    } else {
      group.ackCount++;
      summary.acksRead++;
    }

    if (actor == undefined) {
      summary.malformedLines++;
      addLimited(warnings, {
        type: 'malformed',
        lineNumber,
        reason: 'missing_actor',
        recordType: record.type
      }, MAX_REPORTED_WARNINGS);
      continue;
    }

    const extracted = extractFixedPhasors(message.Data);
    if (extracted.usable !== true) {
      if (extracted.reason === 'non_data_frame') {
        summary.nonDataRecords++;
      } else {
        summary.invalidDataRecords++;
      }
      addLimited(group.skippedRecords, {
        lineNumber,
        recordType: record.type,
        actor: String(actor),
        reason: extracted.reason,
        sync: extracted.sync
      }, MAX_REPORTED_WARNINGS);
      continue;
    }

    summary.usableDataRecords++;
    addSampleToGroup(group, {
      actor: String(actor),
      requester: String(requester),
      timestamp: String(timestamp),
      recordType: record.type,
      lineNumber,
      duplicateLines: [],
      phasors: extracted.phasors,
      signature: phasorSignature(extracted.phasors),
      frameBytes: extracted.frameBytes,
      idcode: extracted.idcode
    });
  }

  summary.groupsSeen = groups.size;

  const outliers = [];
  const skippedGroups = [];
  const skippedGroupsByReason = {};
  const metricRecords = [];
  const durationValues = [];

  for (const group of groups.values()) {
    const result = checkGroup(group);
    if (result.checked === true) {
      summary.groupsChecked++;
      outliers.push(...result.outliers);
      durationValues.push(result.metric.durationMs);
      metricRecords.push({ durationMs: result.metric.durationMs });
      continue;
    }

    summary.groupsSkipped++;
    skippedGroupsByReason[result.reason] = (skippedGroupsByReason[result.reason] || 0) + 1;
    addLimited(skippedGroups, {
      requester: group.requester,
      timestamp: group.timestamp,
      reason: result.reason,
      usableActorCount: result.usableActorCount,
      actors: result.actors,
      transactionCount: group.transactionCount,
      ackCount: group.ackCount,
      skippedRecords: group.skippedRecords,
      duplicateActorConflicts: result.duplicateActorConflicts
    }, MAX_REPORTED_SKIPPED_GROUPS);
  }

  summary.outliersFound = outliers.length;
  summary.duplicateActorConflicts = Array.from(groups.values())
    .reduce((count, group) => count + group.duplicateActorConflicts.length, 0);

  const stats = durationStats(durationValues);
  const metricsSummary = {
    metricsFilePath,
    groupsMeasured: summary.groupsChecked,
    durationsRecorded: stats.durationsRecorded,
    discardedFirstDurations: stats.discardedFirstDurations,
    durationsUsed: stats.durationsUsed,
    meanDurationMs: stats.meanDurationMs,
    standardDevDurationMs: stats.standardDevDurationMs
  };

  metricRecords.push({
    meanDurationMs: metricsSummary.meanDurationMs,
    standardDevDurationMs: metricsSummary.standardDevDurationMs,
    discardedFirstDurations: metricsSummary.discardedFirstDurations,
    durationsUsed: metricsSummary.durationsUsed
  });
  writeMetricsFile(metricsFilePath, metricRecords);

  return {
    passed: outliers.length === 0,
    filePath,
    metricsFilePath,
    checkedFields: PHASOR_FIELDS.map((field) => field.name),
    rule: 'For each Requester+Timestamp group with exactly three unique AA01 DATA samples, each actor value is checked against mean +/- 4 sampleStdDev computed from the other two actor values.',
    summary,
    metricsSummary,
    skippedGroupsByReason,
    outliers,
    skippedGroups,
    warnings
  };
}

async function main() {
  const filePath = process.argv[2];
  if (filePath == undefined) {
    console.error('Usage: node phasor_confidence_interval_rule.js <master-file-path>');
    process.exitCode = 2;
    return;
  }

  try {
    const result = await runPhasorConfidenceIntervalRule(filePath);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.passed === true ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  runPhasorConfidenceIntervalRule,
  extractFixedPhasors,
  DEFAULT_METRICS_FILE_PATH
};
