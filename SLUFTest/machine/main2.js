const { startMachine } = require('./MachineRuntime');
const configFile = require('./ConfigFile2.json');

startMachine(configFile, {
  bootLabel: 'main2',
  privateKeyPath: 'keys/private2.pem',
  startReplierImmediately: false,
  requesterDelayMs: 1000
});
