const events = require('events');
const crypto = require('crypto');
const fs = require('fs');
const readline = require('readline');
const { finished } = require('stream/promises');
const { parentPort, workerData } = require('./task_worker_runtime');
const { elapsedMs, nowNs, recordMetric } = require('../../metrics_recorder');

if (process.env.MACHINE_QUGRIDS_CHUNK_SIZE == undefined) {
    process.env.MACHINE_QUGRIDS_CHUNK_SIZE = String(workerData.chunkSize || 2000);
}

const File = require('../../File_Management');
const Judge = require('../../3rd_Process/judge');
const Rules = require('../../Rules/Rules');
const Signature_Validator = require('../../signature_validator');
const { create_public_key } = require('../../keys/key_creator');

let task_queue = Promise.resolve();

function fileHandle(fileInfo) {
    const file = new File('', fileInfo.name, false);
    file.name = fileInfo.name;
    file.path = fileInfo.path;
    return file;
}

async function readNonEmptyLines(filePath) {
    const lines = [];
    const input = fs.createReadStream(filePath, { encoding: 'utf8' });
    const reader = readline.createInterface({
        input,
        crlfDelay: Infinity
    });
    for await (const line of reader) {
        if (line !== '') {
            lines.push(line);
        }
    }
    return lines;
}

async function readJsonItems(filePath) {
    if (filePath == undefined || fs.existsSync(filePath) === false) {
        return [];
    }
    const lines = await readNonEmptyLines(filePath);
    return lines.map((line) => JSON.parse(line));
}

async function writeJsonLines(filePath, items) {
    const writeStream = fs.createWriteStream(filePath, {
        flags: 'w',
        encoding: 'utf8'
    });
    const hash = crypto.createHash('sha256');
    try {
        for (const item of items) {
            const chunk = JSON.stringify(item) + '\n';
            hash.update(chunk, 'utf8');
            if (writeStream.write(chunk) === false) {
                await new Promise((resolve) => writeStream.once('drain', resolve));
            }
        }
        const fileHash = hash.digest('hex');
        const flushPromise = finished(writeStream);
        writeStream.end();
        return {
            fileHash,
            flushPromise
        };
    } catch (error) {
        writeStream.destroy();
        throw error;
    }
}

function logWorkerStep(payload, step, details = {}) {
    // console.log(
    //     new Date().toISOString(),
    //     '[PROCESS_END][internal_judge]',
    //     'status=', 'worker_step',
    //     'step=', step,
    //     'endId=', payload.endId,
    //     ...Object.entries(details).flatMap(([key, value]) => [key + '=', value])
    // );
}

function applyAposterioriSoftRules(judge, items, machineIds) {
    return new Promise((resolve) => {
        const eventEmitter = new events.EventEmitter();
        eventEmitter.once('start_Writing', (orderedArray) => {
            resolve(orderedArray);
        });
        judge.rules.start_SoftRules(items, machineIds, judge.Judge_evenEmitter, eventEmitter);
    });
}

function transactionLookupKey(item) {
    return String(item?.Timestamp) + '|' + String(item?.Requester);
}

async function runInternalJudgeTrustedStream(payload, judge) {
    const mergedFile = fileHandle(payload.mergedFile);
    const auditorFile = fileHandle(payload.auditorFile);
    const summaryFile = fileHandle(payload.summaryFile);
    const trustedBaseFilePath = payload.mergedFile?.trustedBaseFilePath;
    const newLinesFilePath = payload.mergedFile?.streamNewLinesPath;
    judge.summary_file = summaryFile;
    judge.auditor_file = auditorFile;

    const startedAt = Date.now();
    const [trustedItems, newItems] = await Promise.all([
        readJsonItems(trustedBaseFilePath),
        readJsonItems(newLinesFilePath)
    ]);
    logWorkerStep(payload, 'read_stream_merge_inputs', {
        trustedLines: trustedItems.length,
        newLines: newItems.length,
        ms: Date.now() - startedAt
    });
    const disputeMetricStartNs = nowNs();

    const newItemSet = new Set(newItems);
    const trustedItemSet = new Set(trustedItems);
    const orderedUniqueItems = judge.applie_APOSTERIORI_HardRules([
        ...trustedItems,
        ...newItems
    ]);
    logWorkerStep(payload, 'ordered_and_deduped', {
        outputLines: orderedUniqueItems.length,
        ms: Date.now() - startedAt
    });

    const trustedOrderedItems = [];
    const newOrderedItems = [];
    orderedUniqueItems.forEach((item) => {
        if (trustedItemSet.has(item) === true) {
            trustedOrderedItems.push(item);
            return;
        }
        if (newItemSet.has(item) === true) {
            newOrderedItems.push(item);
        }
    });

    const [trustedTransactions] = judge.split_array(trustedOrderedItems);
    const messageRuleOptions = {
        checkMaxAge: false,
        maxFutureSkewMs: 0
    };
    const validNewMessageItems = judge.applie_APRIORI_RULES(
        newOrderedItems,
        messageRuleOptions,
        'Message_rule_errors: '
    );
    const [newTransactions, newAcks] = judge.split_array(validNewMessageItems);
    const knownTransactionKeys = new Set(
        trustedTransactions
            .concat(newTransactions)
            .map((transaction) => transactionLookupKey(transaction))
    );
    const newAcksWithKnownTransaction = [];
    const orphanNewAcks = [];
    newAcks.forEach((ack) => {
        if (knownTransactionKeys.has(transactionLookupKey(ack)) === true) {
            newAcksWithKnownTransaction.push(ack);
        } else {
            orphanNewAcks.push(ack);
        }
    });
    judge.append_errors_to_File(orphanNewAcks, 'Orphan_ACK_errors: ');
    const [validNewTransactions, transactionErrors] = judge.validate_sig_transacions(newTransactions);
    const [validNewAcks, ackErrors] = judge.validate_sig_ACK(
        newAcksWithKnownTransaction,
        trustedTransactions.concat(newTransactions)
    );
    judge.append_errors_to_File(
        transactionErrors.concat(ackErrors),
        'Signature_errors: '
    );
    logWorkerStep(payload, 'validated_new_stream_lines', {
        newTransactions: newTransactions.length,
        newAcks: newAcksWithKnownTransaction.length,
        orphanNewAcks: orphanNewAcks.length,
        messageRuleRejected: newOrderedItems.length - validNewMessageItems.length,
        rejected: transactionErrors.length + ackErrors.length,
        ms: Date.now() - startedAt
    });

    const validNewItemSet = new Set(validNewTransactions.concat(validNewAcks));
    const validatedItems = orderedUniqueItems.filter((item) => {
        return trustedItemSet.has(item) === true || validNewItemSet.has(item) === true;
    });
    const [validatedTransactions, validatedAcks] = judge.split_array(validatedItems);

    const machineIds = workerData.machineIDS ?? [];
    if (machineIds.length > 2) {
        judge.rules.applie_summary_hardrules(validatedTransactions, summaryFile);
        judge.rules.applie_summary_hardrules(validatedAcks, summaryFile);
    }

    const pairedItems = await judge.rules.applieTransactionReplieOrder(
        validatedTransactions,
        validatedAcks,
        machineIds
    );
    const newPairedItems = pairedItems.filter((item) => {
        return validNewItemSet.has(item) === true;
    });
    const softCheckedNewItems = await applyAposterioriSoftRules(judge, newPairedItems, machineIds);
    const softCheckedNewItemSet = new Set(softCheckedNewItems);
    const orderedItems = pairedItems.filter((item) => {
        return trustedItemSet.has(item) === true || softCheckedNewItemSet.has(item) === true;
    });
    const {
        fileHash,
        flushPromise: auditorFlushPromise
    } = await writeJsonLines(auditorFile.path, orderedItems);
    recordMetric('third_process_dispute_resolution_ms', elapsedMs(disputeMetricStartNs), {
        endId: payload.endId,
        fileHash,
        auditorFile: auditorFile.path,
        summaryFile: summaryFile.path
    });
    logWorkerStep(payload, 'auditor_file_written', {
        auditorLines: orderedItems.length,
        ms: Date.now() - startedAt
    });
    await Promise.all([
        typeof summaryFile.finalize_for_read === 'function'
            ? summaryFile.finalize_for_read()
            : summaryFile.wait_for_flush(),
        auditorFlushPromise.then(() => {
            return typeof auditorFile.finalize_for_read === 'function'
                ? auditorFile.finalize_for_read()
                : auditorFile.wait_for_flush();
        })
    ]);
    logWorkerStep(payload, 'hash_ready', {
        ms: Date.now() - startedAt
    });
    return {
        fileHash,
        endId: payload.endId,
        auditorFile: auditorFile.path,
        summaryFile: summaryFile.path
    };
}

function runInternalJudge(payload) {
    return new Promise(async (resolve, reject) => {
        const judgeMainEmitter = new events.EventEmitter();
        const rules = new Rules(workerData.streaming, {
            SoftRules: workerData.softRulesConfig
        });
        const judge = new Judge(
            workerData.metadataHash,
            workerData.machineIDS,
            rules,
            judgeMainEmitter,
            workerData.myID,
            null,
            workerData.metadataFileLog,
            Signature_Validator,
            create_public_key
        );

	    try {
            if (
                payload.mergedFile?.trustedBaseFilePath == undefined ||
                payload.mergedFile?.streamNewLinesPath == undefined
            ) {
                throw new Error('Internal judge requires trustedBaseFilePath and streamNewLinesPath');
            }
            resolve(await runInternalJudgeTrustedStream(payload, judge));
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
        if (message.type !== 'run_internal_judge') {
            throw new Error(`Unsupported worker task type: ${message.type}`);
        }

        const result = await runInternalJudge(message.payload);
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
