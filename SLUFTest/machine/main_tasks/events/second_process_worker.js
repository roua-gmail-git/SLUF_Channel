const events = require('events');
const crypto = require('crypto');
const fs = require('fs');
const readline = require('readline');
const { finished } = require('stream/promises');
const { parentPort, workerData } = require('./task_worker_runtime');

const TransactionAckSplitter = require('../../2nd_Process/TransactionAckSplitter');
const Rules = require('../../Rules/Rules');
const { compareTimestamps } = require('../../timestamp_utils');
const { elapsedMs, nowNs, recordMetric } = require('../../metrics_recorder');

let task_queue = Promise.resolve();

function log_end_flow(...args) {
    // console.log(new Date().toISOString(), '[END_FLOW][second_process_worker]', ...args);
}

function fileHandle(fileInfo) {
    return {
        name: fileInfo.name,
        path: fileInfo.path,
        endId: fileInfo.endId
    };
}

function fastPathMaxBytes() {
    const configured = Number(process.env.MACHINE_QUGRIDS_SECOND_PROCESS_FAST_MAX_BYTES);
    if (Number.isFinite(configured) && configured >= 0) {
        return configured;
    }
    return 64 * 1024 * 1024;
}

async function shouldUseFastPath(filePath) {
    const maxBytes = fastPathMaxBytes();
    if (maxBytes === 0) {
        return false;
    }
    const stats = await fs.promises.stat(filePath);
    return stats.size <= maxBytes;
}

function lineEntry(line) {
    const jsonStart = line.indexOf('{');
    if (jsonStart === -1) {
        return undefined;
    }
    const prefix = line.slice(0, jsonStart);
    const type = prefix === 'Transaction: '
        ? 'Transaction'
        : prefix === 'ACK: '
            ? 'ACK'
            : undefined;
    if (type === undefined) {
        return undefined;
    }
    const json = line.slice(jsonStart);
    return {
        type,
        json,
        parsed: JSON.parse(json)
    };
}

function ackLookupKey(timestamp, replier) {
    return String(timestamp) + '|' + String(replier);
}

async function readTransactionAckLog(filePath) {
    const transactions = [];
    const seenTransactions = new Set();
    const acksByTimestampReplier = new Map();
    const input = fs.createReadStream(filePath, { encoding: 'utf8' });
    const reader = readline.createInterface({
        input,
        crlfDelay: Infinity
    });

    for await (const line of reader) {
        if (line === '') {
            continue;
        }
        const entry = lineEntry(line);
        if (entry === undefined) {
            continue;
        }
        if (entry.type === 'Transaction') {
            if (seenTransactions.has(entry.json) === true) {
                continue;
            }
            seenTransactions.add(entry.json);
            transactions.push(entry);
            continue;
        }
        acksByTimestampReplier.set(
            ackLookupKey(entry.parsed.Timestamp, entry.parsed.Replier),
            entry.json
        );
    }

    return {
        transactions,
        acksByTimestampReplier
    };
}

async function writeLine(writeStream, line, hash) {
    const chunk = line + '\n';
    if (hash != undefined) {
        hash.update(chunk, 'utf8');
    }
    if (writeStream.write(chunk) === true) {
        return;
    }
    await new Promise((resolve) => writeStream.once('drain', resolve));
}

async function runFastSecondProcess(sourceFile, masterFile) {
    const { transactions, acksByTimestampReplier } = await readTransactionAckLog(sourceFile.path);
    const metricStartNs = nowNs();
    transactions.sort((left, right) => {
        const timestampCompare = compareTimestamps(left.parsed.Timestamp, right.parsed.Timestamp);
        if (timestampCompare !== 0) {
            return timestampCompare;
        }
        return String(left.parsed.Requester).localeCompare(String(right.parsed.Requester));
    });
    const writeStream = fs.createWriteStream(masterFile.path, {
        flags: 'w',
        encoding: 'utf8'
    });
    const hash = crypto.createHash('sha256');

    try {
        for (const transaction of transactions) {
            let wroteTransaction = false;
            for (const machineId of workerData.machineIDS ?? []) {
                if (machineId === transaction.parsed.Requester) {
                    continue;
                }
                const ackLine = acksByTimestampReplier.get(
                    ackLookupKey(transaction.parsed.Timestamp, machineId)
                );
                if (ackLine === undefined) {
                    continue;
                }
                if (wroteTransaction === false) {
                    await writeLine(writeStream, transaction.json, hash);
                    wroteTransaction = true;
                }
                await writeLine(writeStream, ackLine, hash);
            }
        }
        const fileHash = hash.digest('hex');
        const hashReadyNs = nowNs();
        recordMetric('second_process_duration_ms', elapsedMs(metricStartNs, hashReadyNs), {
            endId: masterFile.endId,
            fileHash,
            masterFile: masterFile.path
        });
        const flushPromise = finished(writeStream);
        writeStream.end();
        await flushPromise;
        return {
            fileHash,
            fileName: masterFile.name,
            endId: masterFile.endId,
            masterFile
        };
    } catch (error) {
        writeStream.destroy();
        throw error;
    }
}

async function runSecondProcess(payload) {
    const sourceFile = fileHandle(payload.file);
    const masterFile = fileHandle(payload.masterFile);
    if (await shouldUseFastPath(sourceFile.path) === true) {
        return runFastSecondProcess(sourceFile, masterFile);
    }

    const splitter = new TransactionAckSplitter(log_end_flow);
    const rules = new Rules(workerData.streaming);
    const secondProcessEventEmitter = new events.EventEmitter();
    let metricStartNs;

    return new Promise(async (resolve, reject) => {
        secondProcessEventEmitter.once('WritingDataISdone', async (file, fileHash, hashReadyNs) => {
            try {
                log_end_flow('post-END rules wrote output', 'file=', file?.name, 'path=', file?.path);
                if (typeof fileHash !== 'string' || fileHash === '') {
                    throw new Error('Second process finished without an output hash');
                }
                if (metricStartNs != undefined) {
                    recordMetric('second_process_duration_ms', elapsedMs(metricStartNs, hashReadyNs), {
                        endId: masterFile.endId,
                        fileHash,
                        masterFile: masterFile.path
                    });
                }
                resolve({
                    fileHash,
                    fileName: masterFile.name,
                    endId: masterFile.endId,
                    masterFile
                });
            } catch (error) {
                reject(error);
            }
        });

        try {
            log_end_flow(
                'rules_process started',
                'sourceFile=', sourceFile.name,
                'sourcePath=', sourceFile.path,
                'outputFile=', masterFile.name,
                'outputPath=', masterFile.path
            );
            const [transFile, ackFile, tempDir] = await splitter.split(sourceFile);
            log_end_flow('finished separating transactions and ACKs', 'transactionFile=', transFile, 'ackFile=', ackFile);
            metricStartNs = nowNs();
            rules.largeFile_Rules(
                transFile,
                ackFile,
                tempDir,
                secondProcessEventEmitter,
                masterFile,
                workerData.machineIDS
            );
        } catch (error) {
            reject(error);
        }
    });
}

async function handleMessage(message) {
    if (message == undefined || typeof message !== 'object') {
        return;
    }

    try {
        if (message.type !== 'run_second_process') {
            throw new Error(`Unsupported worker task type: ${message.type}`);
        }

        const result = await runSecondProcess(message.payload);
        parentPort.postMessage({
            id: message.id,
            ok: true,
            result
        });
    } catch (error) {
        parentPort.postMessage({
            id: message.id,
            ok: false,
            error: error.message
        });
    }
}

parentPort.on('message', (message) => {
    task_queue = task_queue
        .then(() => handleMessage(message))
        .catch((error) => {
            parentPort.postMessage({
                id: message?.id,
                ok: false,
                error: error.message
            });
        });
});
