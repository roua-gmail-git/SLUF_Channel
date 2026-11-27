'use strict';

const { fork } = require('child_process');

class ProcessTaskPool {
    constructor(workerPath, workerData, size) {
        this.workerPath = workerPath;
        this.workerData = workerData;
        this.size = Math.max(1, Number(size) || 1);
        this.nextId = 1;
        this.queue = [];
        this.idleWorkers = [];
        this.workers = new Set();
        this.callbacks = new Map();
        this.closed = false;

        for (let index = 0; index < this.size; index += 1) {
            this.createWorker();
        }
    }

    createWorker() {
        const worker = fork(this.workerPath, [], {
            env: Object.assign({}, process.env, {
                WORKER_TASK_DATA: JSON.stringify(this.workerData)
            }),
            stdio: ['ignore', 'inherit', 'inherit', 'ipc']
        });
        worker.currentTaskId = undefined;
        this.workers.add(worker);

        worker.on('message', (message) => {
            const taskId = message?.id ?? worker.currentTaskId;
            const callback = this.callbacks.get(taskId);
            this.callbacks.delete(taskId);
            worker.currentTaskId = undefined;
            if (this.closed === false && worker.connected === true) {
                this.idleWorkers.push(worker);
            }
            if (callback != undefined) {
                if (message.ok === true) {
                    callback.resolve(message.result);
                } else {
                    callback.reject(new Error(message.error || 'worker task failed'));
                }
            }
            this.drain();
        });

        worker.on('error', (error) => {
            this.rejectCurrent(worker, error);
            if (this.closed === false) {
                this.createWorker();
            }
        });

        worker.on('exit', (code) => {
            this.workers.delete(worker);
            this.idleWorkers = this.idleWorkers.filter((item) => item !== worker);
            this.rejectCurrent(worker, new Error(`worker process exited with code ${code}`));
            if (this.closed === false && code !== 0) {
                this.createWorker();
            }
        });

        this.idleWorkers.push(worker);
    }

    rejectCurrent(worker, error) {
        const taskId = worker.currentTaskId;
        if (taskId == undefined) {
            return;
        }
        const callback = this.callbacks.get(taskId);
        this.callbacks.delete(taskId);
        worker.currentTaskId = undefined;
        if (callback != undefined) {
            callback.reject(error);
        }
    }

    run(payload) {
        if (this.closed === true) {
            return Promise.reject(new Error('worker pool is closed'));
        }
        const id = this.nextId;
        this.nextId += 1;
        return new Promise((resolve, reject) => {
            this.queue.push({ id, payload, resolve, reject });
            this.drain();
        });
    }

    drain() {
        while (this.queue.length > 0 && this.idleWorkers.length > 0 && this.closed === false) {
            const worker = this.idleWorkers.shift();
            if (worker.connected !== true) {
                continue;
            }
            const task = this.queue.shift();
            worker.currentTaskId = task.id;
            this.callbacks.set(task.id, {
                resolve: task.resolve,
                reject: task.reject
            });
            worker.send({
                id: task.id,
                payload: task.payload
            });
        }
    }

    close() {
        this.closed = true;
        for (const worker of this.workers) {
            worker.kill();
        }
        this.idleWorkers.splice(0, this.idleWorkers.length);
        for (const callback of this.callbacks.values()) {
            callback.reject(new Error('worker pool closed'));
        }
        this.callbacks.clear();
        for (const task of this.queue.splice(0, this.queue.length)) {
            task.reject(new Error('worker pool closed'));
        }
    }
}

module.exports = ProcessTaskPool;
