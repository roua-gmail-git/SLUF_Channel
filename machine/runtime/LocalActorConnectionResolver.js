class LocalActorConnectionResolver {
  static resolve(configFile) {
    // With MQTT the machine is a broker client whatever localActorType says.
    if (LocalActorConnectionResolver.selectedConnection(configFile) === 'MQTT') {
      if (LocalActorConnectionResolver.selectedInput(configFile) !== 'JSON') {
        throw new Error('Actor_Connection "MQTT" needs LocalActorInputData "JSON"');
      }
      return require('../Actor_Connection/localActorTypeServer/local_connectionJSON');
    }
    if (configFile.localActorType_index === 0) {
      return LocalActorConnectionResolver.resolveServerConnection(configFile);
    }
    return require('../Actor_Connection/localActorTypeClient/local_connection');
  }

  static selectedConnection(configFile) {
    const connections = Array.isArray(configFile.Actor_Connection) ? configFile.Actor_Connection : [];
    return String(connections[Number(configFile.Connection_index ?? 0)] ?? '');
  }

  static selectedInput(configFile) {
    const localActorInputTypes = Array.isArray(configFile.LocalActorInputData)
      ? configFile.LocalActorInputData
      : [];
    const localActorInputIndex = Number(configFile.LocalActorInputData_index ?? 0);
    return Number.isInteger(localActorInputIndex) &&
      localActorInputIndex >= 0 &&
      localActorInputIndex < localActorInputTypes.length
      ? String(localActorInputTypes[localActorInputIndex])
      : String(localActorInputTypes[0] ?? 'SMU');
  }

  static resolveServerConnection(configFile) {
    const selectedLocalActorInput = LocalActorConnectionResolver.selectedInput(configFile);

    if (selectedLocalActorInput === 'JSON') {
      return require('../Actor_Connection/localActorTypeServer/local_connectionJSON');
    }
    if (selectedLocalActorInput === 'PMU+SMU') {
      return require('../Actor_Connection/localActorTypeServer/local_connectionPMU_SMU');
    }
    if (selectedLocalActorInput === 'SMU') {
      return require('../Actor_Connection/localActorTypeServer/local_connectionSMU');
    }
    return require('../Actor_Connection/localActorTypeServer/local_connectionPMU');
  }
}

module.exports = LocalActorConnectionResolver;
