'use strict';

const fs = require('fs');
const path = require('path');

const RESULT_DIR = process.env.SLUF_RESULT_DIR || path.join(__dirname, 'result');
const RESULT_FILE = process.env.SLUF_RESULT_FILE || path.join(RESULT_DIR, 'sluf_results.txt');
const OUTPUT_FILE = path.join(RESULT_DIR, 'summary.txt');
const configuredExcludeFirst = Number(process.env.SLUF_EXCLUDE_FIRST);
const EXCLUDE_FIRST = Number.isInteger(configuredExcludeFirst) && configuredExcludeFirst >= 0
    ? configuredExcludeFirst
    : 100;

const METRICS = [
    { label: 'machine1_validated_transactions_per_second', excludeWarmup: true },
    { label: 'transaction_creation_ms', excludeWarmup: true },
    { label: 'transaction_validation_ms', excludeWarmup: true },
    { label: 'ack_creation_ms', excludeWarmup: true },
    { label: 'second_process_duration_ms', excludeWarmup: false },
    { label: 'third_process_dispute_resolution_ms', excludeWarmup: false }
];

function readMetricValues(filePath, metric) {
    if (fs.existsSync(filePath) === false) {
        return [];
    }
    return fs.readFileSync(filePath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .map((line) => line.split(/\s+/))
        .filter((parts) => parts[0] === metric)
        .map((parts) => Number(parts[1]))
        .filter((value) => Number.isFinite(value));
}

function sampleStats(values) {
    if (values.length === 0) {
        return { count: 0, mean: null, stddev: null };
    }
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.length > 1
        ? values.reduce((sum, value) => sum + ((value - mean) ** 2), 0) / (values.length - 1)
        : 0;
    return {
        count: values.length,
        mean,
        stddev: Math.sqrt(variance)
    };
}

function round(value) {
    if (value == undefined) {
        return null;
    }
    return Math.round(value * 1000000) / 1000000;
}

function formatValue(value) {
    return value == undefined ? '' : String(value);
}

function formatSummary(rows) {
    return [
        'metric\tvalue_count\tmean_ms\tsample_stddev_ms\texcluded_records',
        ...rows.map((row) => [
            row.metric,
            row.valueCount,
            formatValue(row.meanMs),
            formatValue(row.sampleStddevMs),
            row.excludedRecords
        ].join('\t'))
    ].join('\n');
}

function calculate() {
    const rows = [];

    for (const metric of METRICS) {
        const values = readMetricValues(RESULT_FILE, metric.label);
        const usedValues = metric.excludeWarmup === true
            ? values.slice(EXCLUDE_FIRST)
            : values;
        const excludedRecords = metric.excludeWarmup === true
            ? Math.min(EXCLUDE_FIRST, values.length)
            : 0;
        const stats = sampleStats(usedValues);
        rows.push({
            metric: metric.label,
            rawRecords: values.length,
            excludedRecords,
            usedRecords: usedValues.length,
            valueCount: stats.count,
            meanMs: round(stats.mean),
            sampleStddevMs: round(stats.stddev)
        });
    }

    fs.mkdirSync(RESULT_DIR, { recursive: true });
    const summaryText = formatSummary(rows);
    fs.writeFileSync(OUTPUT_FILE, `${summaryText}\n`);

// console.log(summaryText);
// console.log(`summary written to ${OUTPUT_FILE}`);
}

calculate();
