const events = require('events');

const applieStandardDev = require('./standard_dev');

class StandardDeviationRuleRunner {
  constructor(machineIDS) {
    this.machineIDS = machineIDS;
  }

  async run(lines) {
    const chunkedLines = StandardDeviationRuleRunner.splitByData(lines);
    return new Promise((resolve) => {
      const processEventEmitter = new events.EventEmitter();
      processEventEmitter.once('StandardDevExamDone', (orderedArray) => {
        resolve(orderedArray);
      });
      applieStandardDev(chunkedLines, processEventEmitter, this.machineIDS);
    });
  }

  static splitByData(arr) {
    const groups = arr.reduce((acc, obj) => {
      const data = obj.Timestamp;
      if (!acc[data]) {
        acc[data] = [];
      }
      acc[data].push(obj);
      return acc;
    }, {});

    return Object.values(groups);
  }
}

module.exports = StandardDeviationRuleRunner;
