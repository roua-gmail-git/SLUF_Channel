class LocalActorConnectionResolver {
  static resolve(configFile) {
    if (configFile.localActorType_index === 0) {
      return LocalActorConnectionResolver.resolveServerConnection(configFile);
    }
    return require('../Actor_Connection/localActorTypeClient/local_connection');
  }

  static resolveServerConnection(configFile) {
    const localActorInputTypes = Array.isArray(configFile.LocalActorInputData)
      ? configFile.LocalActorInputData
      : [];
    const localActorInputIndex = Number(configFile.LocalActorInputData_index ?? 0);
    const selectedLocalActorInput =
      Number.isInteger(localActorInputIndex) &&
      localActorInputIndex >= 0 &&
      localActorInputIndex < localActorInputTypes.length
        ? String(localActorInputTypes[localActorInputIndex])
        : String(localActorInputTypes[0] ?? 'SMU');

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
