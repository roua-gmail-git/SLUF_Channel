'use strict';

const fs = require('fs');
const path = require('path');

const RESULT_DIR = process.env.SLUF_RESULT_DIR || path.resolve(__dirname, '..', 'result');
const RESULT_FILE = process.env.SLUF_RESULT_FILE || path.join(RESULT_DIR, 'sluf_results.txt');

function nowNs() {
    return process.hrtime.bigint();
}

function elapsedMs(startNs, endNs = process.hrtime.bigint()) {
    return Number(endNs - startNs) / 1e6;
}

function roundMs(value) {
    if (value == undefined || Number.isFinite(value) !== true) {
        return null;
    }
    return Math.round(value * 1000000) / 1000000;
}

function recordMetric(metric, durationMs, details = {}) {
    const roundedDurationMs = roundMs(durationMs);
    if (Number.isFinite(roundedDurationMs) !== true) {
        return;
    }

    try {
        fs.mkdirSync(RESULT_DIR, { recursive: true });
        fs.appendFileSync(RESULT_FILE, `${metric} ${roundedDurationMs}\n`);
    } catch (_error) {
        // Metrics must never break the protocol path.
    }
}

module.exports = {
    RESULT_DIR,
    RESULT_FILE,
    elapsedMs,
    nowNs,
    recordMetric,
    roundMs
};
