const { startMachine } = require('./MachineRuntime');
const configFile = require('./ConfigFile3.json');

startMachine(configFile, {
  bootLabel: 'main3',
  privateKeyPath: 'keys/private3.pem',
  startReplierImmediately: false,
  requesterDelayMs: 1000
});
