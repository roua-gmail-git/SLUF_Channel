const childProcess = require('child_process');
const os = require('os');

let parentPort;
let workerData = {};
let processWorker = false;

try {
    const workerThreads = require('worker_threads');
    if (workerThreads.parentPort != undefined) {
        parentPort = workerThreads.parentPort;
        workerData = workerThreads.workerData ?? {};
    }
} catch (error) {
}

if (parentPort == undefined && typeof process.send === 'function') {
    processWorker = true;
    try {
        workerData = JSON.parse(process.env.MACHINE_QUGRIDS_PROCESS_WORKER_DATA ?? '{}');
    } catch (error) {
        workerData = {};
    }

    parentPort = {
        on(eventName, handler) {
            if (eventName === 'message') {
                process.on('message', handler);
            }
        },
        postMessage(message) {
            if (typeof process.send === 'function') {
                process.send(message);
            }
        }
    };
}

function lowerProcessPriority() {
    if (processWorker !== true) {
        return;
    }

    try {
        os.setPriority(process.pid, Number(process.env.MACHINE_QUGRIDS_PROCESS_NICE) || 19);
    } catch (error) {
    }

    lowerIoPriority();
}

function lowerIoPriority() {
    const ionice_class = String(process.env.MACHINE_QUGRIDS_PROCESS_IONICE_CLASS ?? '3');
    if (ionice_class === '0' || ionice_class.toLowerCase() === 'none') {
        return;
    }

    const args = ['-c', ionice_class];
    const ionice_priority = process.env.MACHINE_QUGRIDS_PROCESS_IONICE_PRIORITY;
    if (ionice_priority != undefined && ionice_class !== '3') {
        args.push('-n', String(ionice_priority));
    }
    args.push('-p', String(process.pid));

    try {
        childProcess.spawn('ionice', args, {
            stdio: 'ignore',
            detached: true
        }).unref();
    } catch (error) {
    }
}

lowerProcessPriority();

module.exports = {
    parentPort,
    workerData
};
