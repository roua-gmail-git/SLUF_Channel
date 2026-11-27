'use strict';

const DEFAULT_CONFIG = {
  alwaysAccept: false,
  acceptedCommandSyncWords: [0xaa41],
  acceptedFrameSizes: [32, 128, 132],
  timeBase: 1000000,
  maxFrameAgeMs: 5000,
  voltagePu: {
    min: 0.9,
    max: 1.1,
    maxJump: 0.15
  },
  frequencyHz: {
    min: 49.5,
    max: 50.5,
    maxJump: 0.5
  },
  rocofHzPerSecond: {
    min: -2,
    max: 2
  },
  payloadLayout: {
    formatType: 'villasC37118Int16',
    phasorRealOffset: 16,
    phasorImagOffset: 18,
    phasorScale: 0.00004,
    analogCount: 1,
    frequencyOffset: 'auto',
    nominalFrequencyHz: 50,
    frequencyScale: 0.001,
    rocofOffset: 'auto',
    rocofScale: 0.01
  }
};

function merge_object(base, override) {
  const result = Object.assign({}, base);
  for (const [key, value] of Object.entries(override ?? {})) {
    if (
      value != undefined &&
      Array.isArray(value) === false &&
      typeof value === 'object' &&
      Array.isArray(base[key]) === false &&
      typeof base[key] === 'object'
    ) {
      result[key] = merge_object(base[key], value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function decode_base64_payload(data) {
  if (Buffer.isBuffer(data)) {
    return Buffer.from(data);
  }
  if (typeof data !== 'string' || data.length === 0) {
    return undefined;
  }
  return Buffer.from(data, 'base64');
}

function c37118_timestamp_ms(soc, fracsec, time_base) {
  const fraction = fracsec & 0x00ffffff;
  const divisor = Number.isFinite(Number(time_base)) && Number(time_base) > 0
    ? Number(time_base)
    : 1000000;
  return (soc * 1000) + Math.floor((fraction * 1000) / divisor);
}

function accepted_command_sync_word(sync_word, config) {
  return (
    Array.isArray(config.acceptedCommandSyncWords) &&
    config.acceptedCommandSyncWords.includes(sync_word)
  );
}

function finite_number_or_undefined(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function mapped_number_for_frame_size(map, frame_size) {
  if (map == undefined || typeof map !== 'object' || Array.isArray(map) === true) {
    return undefined;
  }
  return finite_number_or_undefined(map[String(frame_size)]);
}

function frame_size_is_accepted(frame_size, config) {
  return (
    Array.isArray(config.acceptedFrameSizes) === false ||
    config.acceptedFrameSizes.length === 0 ||
    config.acceptedFrameSizes.includes(frame_size)
  );
}

function resolve_villas_int16_offsets(frame, layout) {
  const frame_size = frame.length;
  const phasor_real_offset = finite_number_or_undefined(layout.phasorRealOffset) ?? 16;
  const phasor_imag_offset = finite_number_or_undefined(layout.phasorImagOffset) ?? 18;
  const analog_count = finite_number_or_undefined(layout.analogCount) ?? 1;
  const mapped_phasor_count = mapped_number_for_frame_size(layout.phasorCountByFrameSize, frame_size);
  const derived_phasor_count = (frame_size - 22 - (2 * analog_count)) / 4;
  const phasor_count = mapped_phasor_count ?? derived_phasor_count;

  let frequency_offset = mapped_number_for_frame_size(layout.frequencyOffsetByFrameSize, frame_size);
  let rocof_offset = mapped_number_for_frame_size(layout.rocofOffsetByFrameSize, frame_size);

  if (frequency_offset == undefined) {
    frequency_offset = finite_number_or_undefined(layout.frequencyOffset);
  }
  if (rocof_offset == undefined) {
    rocof_offset = finite_number_or_undefined(layout.rocofOffset);
  }

  if (frequency_offset == undefined) {
    if (Number.isInteger(phasor_count) === false || phasor_count < 1) {
      return {
        ok: false,
        reason: 'C37.118 PMU frame size does not match the VILLAS int16 layout'
      };
    }
    frequency_offset = 16 + (phasor_count * 4);
  }
  if (rocof_offset == undefined) {
    rocof_offset = frequency_offset + 2;
  }

  return {
    ok: true,
    layout: Object.assign({}, layout, {
      phasorRealOffset: phasor_real_offset,
      phasorImagOffset: phasor_imag_offset,
      frequencyOffset: frequency_offset,
      rocofOffset: rocof_offset
    })
  };
}

function villas_int16_required_payload_length(layout) {
  return Math.max(
    14,
    Number(layout.phasorRealOffset) + 2,
    Number(layout.phasorImagOffset) + 2,
    Number(layout.frequencyOffset) + 2,
    Number(layout.rocofOffset) + 2
  );
}

function mock_int32_required_payload_length(layout) {
  return Math.max(
    14,
    Number(layout.voltageMilliPuOffset) + 4,
    Number(layout.frequencyMilliHzOffset) + 4,
    Number(layout.rocofMilliHzPerSecondOffset) + 4
  );
}

function resolve_payload_layout(frame, layout) {
  if (layout.formatType === 'mockInt32') {
    return {
      ok: true,
      layout,
      minimumLength: mock_int32_required_payload_length(layout)
    };
  }

  const resolved = resolve_villas_int16_offsets(frame, layout);
  if (resolved.ok !== true) {
    return resolved;
  }

  return {
    ok: true,
    layout: resolved.layout,
    minimumLength: villas_int16_required_payload_length(resolved.layout)
  };
}

function read_villas_int16_measurements(frame, layout) {
  const phasor_real = frame.readInt16BE(layout.phasorRealOffset);
  const phasor_imag = frame.readInt16BE(layout.phasorImagOffset);
  const phasor_scale = Number.isFinite(Number(layout.phasorScale))
    ? Number(layout.phasorScale)
    : 0.00004;
  const frequency_raw = frame.readInt16BE(layout.frequencyOffset);
  const frequency_scale = Number.isFinite(Number(layout.frequencyScale))
    ? Number(layout.frequencyScale)
    : 0.001;
  const nominal_frequency_hz = Number.isFinite(Number(layout.nominalFrequencyHz))
    ? Number(layout.nominalFrequencyHz)
    : 50;
  const rocof_raw = frame.readInt16BE(layout.rocofOffset);
  const rocof_scale = Number.isFinite(Number(layout.rocofScale))
    ? Number(layout.rocofScale)
    : 0.01;

  return {
    voltagePu: Math.hypot(phasor_real, phasor_imag) * phasor_scale,
    frequencyHz: nominal_frequency_hz + (frequency_raw * frequency_scale),
    rocofHzPerSecond: rocof_raw * rocof_scale,
    voltagePhasorReal: phasor_real,
    voltagePhasorImag: phasor_imag,
    frequencyRaw: frequency_raw,
    rocofRaw: rocof_raw
  };
}

function read_mock_int32_measurements(frame, layout) {
  return {
    voltagePu: frame.readInt32BE(layout.voltageMilliPuOffset) / 1000,
    frequencyHz: frame.readInt32BE(layout.frequencyMilliHzOffset) / 1000,
    rocofHzPerSecond: frame.readInt32BE(layout.rocofMilliHzPerSecondOffset) / 1000
  };
}

function read_measurements(frame, layout) {
  if (layout.formatType === 'mockInt32') {
    return read_mock_int32_measurements(frame, layout);
  }
  return read_villas_int16_measurements(frame, layout);
}

function parse_frame(data, config) {
  const frame = decode_base64_payload(data);
  if (frame == undefined || frame.length < 2) {
    return {
      ok: false,
      reason: 'C37.118 frame cannot be decoded'
    };
  }

  const sync_word = frame.readUInt16BE(0);
  if (accepted_command_sync_word(sync_word, config) === true) {
    return {
      ok: true,
      frame,
      command: 'C37118_COMMAND_FRAME',
      syncWord: sync_word,
      bypassSoftRules: true
    };
  }

  if (frame.length < 14) {
    return {
      ok: false,
      reason: 'C37.118 frame cannot be decoded'
    };
  }

  const id_code = frame.readUInt16BE(4);
  const soc = frame.readUInt32BE(6);
  const fracsec = frame.readUInt32BE(10);

  if (frame_size_is_accepted(frame.length, config) !== true) {
    return {
      ok: false,
      reason: 'C37.118 PMU frame size is not supported'
    };
  }

  const resolved_layout = resolve_payload_layout(frame, config.payloadLayout);
  if (resolved_layout.ok !== true) {
    return {
      ok: false,
      reason: resolved_layout.reason
    };
  }

  if (frame.length < resolved_layout.minimumLength) {
    return {
      ok: false,
      reason: 'C37.118 PMU payload is too short'
    };
  }

  const measurements = read_measurements(frame, resolved_layout.layout);

  return {
    ok: true,
    frame,
    command: 'PMU_FRAME',
    idCode: id_code,
    soc,
    fracsec,
    timestampMs: c37118_timestamp_ms(soc, fracsec, config.timeBase),
    voltagePu: measurements.voltagePu,
    frequencyHz: measurements.frequencyHz,
    rocofHzPerSecond: measurements.rocofHzPerSecond,
    voltagePhasorReal: measurements.voltagePhasorReal,
    voltagePhasorImag: measurements.voltagePhasorImag,
    frequencyRaw: measurements.frequencyRaw,
    rocofRaw: measurements.rocofRaw
  };
}

function range_reason(label, value, range) {
  if (Number.isFinite(value) === false) {
    return label + ' is not numeric';
  }
  if (Number.isFinite(range?.min) && value < range.min) {
    return label + ' is below ' + range.min;
  }
  if (Number.isFinite(range?.max) && value > range.max) {
    return label + ' is above ' + range.max;
  }
  return undefined;
}

function jump_reason(label, value, previous_value, max_jump) {
  if (Number.isFinite(max_jump) === false || previous_value == undefined) {
    return undefined;
  }
  const jump = Math.abs(value - previous_value);
  if (jump > max_jump) {
    return label + ' jump is ' + jump.toFixed(3) + ', allowed ' + max_jump;
  }
  return undefined;
}

class PmuC37118SoftRules {
  constructor(config) {
    this.config = merge_object(DEFAULT_CONFIG, config);
    this.previousByIdCode = new Map();
  }

  validate(data, message, options = {}) {
    if (this.config.alwaysAccept === true) {
      return {
        valid: true,
        reasons: [],
        decoded: {
          command: 'SOFT_RULES_DISABLED'
        }
      };
    }

    const parsed = parse_frame(data, this.config);
    if (parsed.ok !== true) {
      return {
        valid: false,
        reasons: [parsed.reason]
      };
    }

    if (parsed.bypassSoftRules === true) {
      return {
        valid: true,
        reasons: [],
        decoded: {
          command: parsed.command,
          syncWord: parsed.syncWord
        }
      };
    }

    const is_ack = message != undefined && message.Replier != undefined;
    const reasons = this.validateParsedFrame(parsed, Object.assign({}, options, {
      skipStatefulChecks: is_ack === true || options.skipStatefulChecks === true
    }));

    if (is_ack !== true && reasons.length === 0) {
      this.previousByIdCode.set(parsed.idCode, parsed);
    }

    return {
      valid: reasons.length === 0,
      reasons,
      decoded: {
        command: parsed.command,
        idCode: parsed.idCode,
        timestampMs: parsed.timestampMs,
        voltagePu: parsed.voltagePu,
        frequencyHz: parsed.frequencyHz,
        rocofHzPerSecond: parsed.rocofHzPerSecond,
        voltagePhasorReal: parsed.voltagePhasorReal,
        voltagePhasorImag: parsed.voltagePhasorImag,
        frequencyRaw: parsed.frequencyRaw,
        rocofRaw: parsed.rocofRaw
      }
    };
  }

  validateParsedFrame(parsed, options = {}) {
    const reasons = [];
    const config = this.config;
    const now_ms = Number.isFinite(Number(options.referenceTimeMs))
      ? Number(options.referenceTimeMs)
      : Date.now();
    const previous = this.previousByIdCode.get(parsed.idCode);

    if (options.checkMaxAge !== false && Number.isFinite(config.maxFrameAgeMs) && now_ms - parsed.timestampMs > config.maxFrameAgeMs) {
      reasons.push('PMU timestamp is too old');
    }

    [
      range_reason('Voltage', parsed.voltagePu, config.voltagePu),
      range_reason('Frequency', parsed.frequencyHz, config.frequencyHz),
      range_reason('ROCOF', parsed.rocofHzPerSecond, config.rocofHzPerSecond),
      options.skipStatefulChecks === true ? undefined : jump_reason('Voltage', parsed.voltagePu, previous?.voltagePu, config.voltagePu?.maxJump),
      options.skipStatefulChecks === true ? undefined : jump_reason('Frequency', parsed.frequencyHz, previous?.frequencyHz, config.frequencyHz?.maxJump)
    ].forEach((reason) => {
      if (reason != undefined) {
        reasons.push(reason);
      }
    });

    return reasons;
  }
}

function createValidator(config) {
  const validator = new PmuC37118SoftRules(config);
  return (data, message, options) => validator.validate(data, message, options);
}

module.exports = {
  createValidator,
  PmuC37118SoftRules
};
