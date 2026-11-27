const { EventEmitter } = require('events');
const { performance } = require('perf_hooks');

const LIVE_EVENTS = new Set([
  'LocalActor_data',
  'Stream_Actor_data',
  'hashingdataISdone',
  'TRACK_TRANSACTION',
  'ASYNC_ACK_data',
  'ACK_data',
  'transaction_data',
  'ACK_channel_data',
  'ReplierTOreplier_ACK',
  'localReplie',
  'error'
]);

const BACKGROUND_EVENTS = new Set([
  'END',
  'StartSecondProcess',
  'FileHashCreated',
  'got_ReplierFileHash',
  'got_RequesterFileHash',
  'FilehashCollectISdone',
  'Got_fileData',
  'GotStreamData',
  'FileDataCollectISdone',
  'mergingISdone',
  'SendingFileData',
  'LargeDataReceiveError',
  'CloseFile',
  'Start_external_Auditor',
  'AuditLineExclusions',
  'auditor_Filehash',
  'Auditor_fileHash',
  'got_Replier_Filehash',
  'JUDGE_FilehashCollectISdone',
  'START_JUDGE'
]);

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

class PriorityEventBus {
  constructor(name, options = {}) {
    this.name = name || 'priority-event-bus';
    this.liveEmitter = new EventEmitter();
    this.backgroundEmitter = new EventEmitter();
    this.liveEvents = new Set(options.liveEvents ?? LIVE_EVENTS);
    this.backgroundEvents = new Set(options.backgroundEvents ?? BACKGROUND_EVENTS);
    this.defaultLane = options.defaultLane || 'live';
    this.backgroundQueue = [];
    this.backgroundScheduled = false;
    this.liveQueueChecks = [];
    this.liveEventSequence = 0;
    this.maxBackgroundSliceMs = positiveNumber(
      options.maxBackgroundSliceMs ?? process.env.MACHINE_QUGRIDS_BACKGROUND_EVENT_SLICE_MS,
      5
    );
    this.maxBackgroundEventsPerSlice = positiveInteger(
      options.maxBackgroundEventsPerSlice ?? process.env.MACHINE_QUGRIDS_BACKGROUND_EVENT_MAX_EVENTS,
      4
    );
    this.backgroundLiveRetryMs = positiveNumber(
      options.backgroundLiveRetryMs ?? process.env.MACHINE_QUGRIDS_BACKGROUND_EVENT_LIVE_RETRY_MS,
      2
    );
  }

  laneFor(eventName) {
    const event = String(eventName);
    if (this.liveEvents.has(event) === true) {
      return 'live';
    }
    if (this.backgroundEvents.has(event) === true) {
      return 'background';
    }
    return this.defaultLane;
  }

  emitterFor(eventName) {
    return this.laneFor(eventName) === 'background'
      ? this.backgroundEmitter
      : this.liveEmitter;
  }

  on(eventName, listener) {
    this.emitterFor(eventName).on(eventName, listener);
    return this;
  }

  addListener(eventName, listener) {
    return this.on(eventName, listener);
  }

  once(eventName, listener) {
    this.emitterFor(eventName).once(eventName, listener);
    return this;
  }

  prependListener(eventName, listener) {
    this.emitterFor(eventName).prependListener(eventName, listener);
    return this;
  }

  prependOnceListener(eventName, listener) {
    this.emitterFor(eventName).prependOnceListener(eventName, listener);
    return this;
  }

  off(eventName, listener) {
    return this.removeListener(eventName, listener);
  }

  removeListener(eventName, listener) {
    this.emitterFor(eventName).removeListener(eventName, listener);
    return this;
  }

  removeAllListeners(eventName) {
    if (eventName == undefined) {
      this.liveEmitter.removeAllListeners();
      this.backgroundEmitter.removeAllListeners();
      return this;
    }
    this.emitterFor(eventName).removeAllListeners(eventName);
    return this;
  }

  listeners(eventName) {
    return this.emitterFor(eventName).listeners(eventName);
  }

  rawListeners(eventName) {
    return this.emitterFor(eventName).rawListeners(eventName);
  }

  listenerCount(eventName) {
    return this.emitterFor(eventName).listenerCount(eventName);
  }

  eventNames() {
    return Array.from(new Set([
      ...this.liveEmitter.eventNames(),
      ...this.backgroundEmitter.eventNames()
    ]));
  }

  setMaxListeners(count) {
    this.liveEmitter.setMaxListeners(count);
    this.backgroundEmitter.setMaxListeners(count);
    return this;
  }

  getMaxListeners() {
    return Math.max(
      this.liveEmitter.getMaxListeners(),
      this.backgroundEmitter.getMaxListeners()
    );
  }

  registerLiveQueue(checkLiveWork) {
    if (typeof checkLiveWork === 'function') {
      this.liveQueueChecks.push(checkLiveWork);
    }
    return this;
  }

  hasLiveWork() {
    return this.liveQueueChecks.some((checkLiveWork) => {
      try {
        return checkLiveWork() === true;
      } catch (error) {
        return false;
      }
    });
  }

  emit(eventName, ...args) {
    if (this.laneFor(eventName) === 'background') {
      this.backgroundQueue.push({ eventName, args });
      this.scheduleBackgroundWork();
      return this.backgroundEmitter.listenerCount(eventName) > 0;
    }

    this.liveEventSequence += 1;
    return this.liveEmitter.emit(eventName, ...args);
  }

  emitLive(eventName, ...args) {
    this.liveEventSequence += 1;
    return this.liveEmitter.emit(eventName, ...args);
  }

  emitBackground(eventName, ...args) {
    this.backgroundQueue.push({ eventName, args });
    this.scheduleBackgroundWork();
    return this.backgroundEmitter.listenerCount(eventName) > 0;
  }

  scheduleBackgroundWork(delayMs = 0) {
    if (this.backgroundScheduled === true) {
      return;
    }
    this.backgroundScheduled = true;
    if (delayMs > 0) {
      setTimeout(() => this.runBackgroundSlice(), delayMs);
      return;
    }
    setImmediate(() => this.runBackgroundSlice());
  }

  runBackgroundSlice() {
    this.backgroundScheduled = false;
    const start = performance.now();
    let processed = 0;
    let pausedForLiveWork = false;

    while (
      this.backgroundQueue.length > 0 &&
      processed < this.maxBackgroundEventsPerSlice &&
      performance.now() - start < this.maxBackgroundSliceMs
    ) {
      if (this.hasLiveWork() === true) {
        pausedForLiveWork = true;
        break;
      }

      const job = this.backgroundQueue.shift();
      const liveSequenceBeforeJob = this.liveEventSequence;
      try {
        this.backgroundEmitter.emit(job.eventName, ...job.args);
      } catch (error) {
        console.error(
          '[' + this.name + '] background event failed:',
          job.eventName,
          error.message
        );
      }
      processed += 1;

      if (
        this.hasLiveWork() === true ||
        this.liveEventSequence !== liveSequenceBeforeJob
      ) {
        pausedForLiveWork = this.hasLiveWork() === true;
        break;
      }
    }

    if (this.backgroundQueue.length > 0) {
      this.scheduleBackgroundWork(pausedForLiveWork === true ? this.backgroundLiveRetryMs : 0);
    }
  }
}

function createMachineEventBus(name, options = {}) {
  return new PriorityEventBus(name, options);
}

function createBackgroundEventBus(name, options = {}) {
  return new PriorityEventBus(name, Object.assign({}, options, {
    defaultLane: 'background'
  }));
}

module.exports = {
  PriorityEventBus,
  createMachineEventBus,
  createBackgroundEventBus,
  LIVE_EVENTS,
  BACKGROUND_EVENTS
};
