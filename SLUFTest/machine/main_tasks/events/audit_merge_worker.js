const events = require('events');
const { parentPort } = require('./task_worker_runtime');

const mergingFiles = require('../../3rd_Process/merging');
const {
    collectAuditLineDifferences,
    formatAuditLineDifferenceSummary
} = require('../../3rd_Process/AuditLineDifferences');

let task_queue = Promise.resolve();

function fileHandle(fileInfo) {
    return {
        name: fileInfo.name,
        path: fileInfo.path,
        endId: fileInfo.endId
    };
}

async function collectAudit(payload) {
    const report = await collectAuditLineDifferences(payload.sources);
    return {
        report,
        summaryText: formatAuditLineDifferenceSummary(report)
    };
}

async function mergeRemoteFiles(payload) {
    const eventEmitter = new events.EventEmitter();
    const mergedFile = fileHandle(payload.mergedFile);
    const localMasterFile = fileHandle(payload.localMasterFile);

    await mergingFiles(
        mergedFile,
        eventEmitter,
        payload.filePathsArray,
        localMasterFile
    );

    return {
        mergedFile
    };
}

async function handleMessage(message) {
    if (message == undefined || typeof message !== 'object') {
        return;
    }

    try {
        let result;
        if (message.type === 'collect_audit_line_differences') {
            result = await collectAudit(message.payload);
        } else if (message.type === 'merge_remote_files') {
            result = await mergeRemoteFiles(message.payload);
        } else {
            throw new Error(`Unsupported worker task type: ${message.type}`);
        }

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
