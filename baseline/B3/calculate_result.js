'use strict';

const fs = require('fs');
const path = require('path');

const RESULT_DIR = process.env.B3_RESULT_DIR || path.join(__dirname, 'result');
const OUTPUT_FILE = path.join(RESULT_DIR, 'summary.txt');
const configuredExcludeFirst = Number(process.env.B3_EXCLUDE_FIRST);
const EXCLUDE_FIRST = Number.isInteger(configuredExcludeFirst) && configuredExcludeFirst >= 0
    ? configuredExcludeFirst
    : 100;

const FILES = [
    {
        name: 'machine2',
        path: path.join(RESULT_DIR, 'machine2_results.txt'),
        metrics: [
            { label: 'transaction_sent_bytes', unit: 'bytes', excludeWarmup: true },
            { label: 'ack_validation_ms', unit: 'ms', excludeWarmup: true },
            { label: 'machine2_transaction_ready_ms', unit: 'ms', excludeWarmup: true }
        ]
    },
    {
        name: 'machine1',
        path: path.join(RESULT_DIR, 'machine1_results.txt'),
        metrics: [
            { label: 'machine1_validated_transactions_per_second', unit: 'transactions/s', excludeWarmup: true },
            { label: 'machine1_state_validation_ms', unit: 'ms', excludeWarmup: true },
            { label: 'machine1_state_ack_creation_ms', unit: 'ms', excludeWarmup: true },
            { label: 'machine1_dispute_resolution_ms', unit: 'ms', excludeWarmup: false },
            { label: 'machine1_dispute_batch_transaction_count', unit: 'transactions', excludeWarmup: false },
            { label: 'machine1_dispute_batch_ack_count', unit: 'acks', excludeWarmup: false }
        ]
    }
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
        'metric\tvalue_count\tunit\tmean\tsample_stddev\texcluded_records',
        ...rows.map((row) => [
            row.metric,
            row.valueCount,
            row.unit,
            formatValue(row.mean),
            formatValue(row.sampleStddev),
            row.excludedRecords
        ].join('\t'))
    ].join('\n');
}

function calculate() {
    const rows = [];

    for (const file of FILES) {
        for (const metric of file.metrics) {
            const values = readMetricValues(file.path, metric.label);
            const excludedRecords = metric.excludeWarmup === true
                ? Math.min(EXCLUDE_FIRST, values.length)
                : 0;
            const usedValues = metric.excludeWarmup === true
                ? values.slice(EXCLUDE_FIRST)
                : values;
            const stats = sampleStats(usedValues);
            rows.push({
                file: file.name,
                metric: metric.label,
                unit: metric.unit,
                records: values.length,
                excludedRecords,
                usedRecords: usedValues.length,
                valueCount: stats.count,
                mean: round(stats.mean),
                sampleStddev: round(stats.stddev)
            });
        }
    }

    fs.mkdirSync(RESULT_DIR, { recursive: true });
    const summaryText = formatSummary(rows);
    fs.writeFileSync(OUTPUT_FILE, `${summaryText}\n`);

    process.stdout.write(`${summaryText}\nsummary written to ${OUTPUT_FILE}\n`);
}

calculate();
