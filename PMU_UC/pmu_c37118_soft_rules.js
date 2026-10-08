'use strict';

const {
  createFrameValidator
} = require('./c37-118-frame-plugin/src/validator');

const default_config = require('./pmu_c37118_soft_rules.config.json');

function decode_frame(data) {
  if (Buffer.isBuffer(data)) {
    return Buffer.from(data);
  }
  if (data instanceof Uint8Array) {
    return Buffer.from(data);
  }
  if (typeof data !== 'string' || data.length === 0) {
    return undefined;
  }
  return Buffer.from(data, 'base64');
}

function is_aa41_frame(frame) {
  return frame.length >= 2 && frame[0] === 0xaa && frame[1] === 0x41;
}

function createValidator(config) {
  const policy =
    config != undefined &&
    typeof config === 'object' &&
    config.rules != undefined &&
    config.acceptedCfg2Profile != undefined
      ? config
      : default_config;
  const validate_frame = createFrameValidator(policy);

  return (data) => {
    const frame = decode_frame(data);
    if (frame == undefined) {
      return false;
    }
    if (is_aa41_frame(frame)) {
      return true;
    }
    return validate_frame(frame);
  };
}

module.exports = {
  createValidator
};
