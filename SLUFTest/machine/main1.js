const { startMachine } = require('./MachineRuntime');
const configFile = require('./ConfigFile1.json');

startMachine(configFile, {
  bootLabel: 'main1',
  privateKeyPath: 'keys/private1.pem',
  startReplierImmediately: true,
  requesterDelayMs: 1000
});
