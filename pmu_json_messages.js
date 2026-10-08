// PMU measurement messages in JSON, shared by the local test actors
// (local_TCPserver_PMU_JSON.js and local_MQTT_PMU_JSON.js).
//
// Every message carries the mandatory fields (device_id, timestamp, and for each phasor
// value_id, frequency, magnitude, phase). The optional fields (location, unit,
// reference_frame) are sometimes there and sometimes not, except in the SMU-like
// messages, which always carry every field like the real SMU does.
'use strict';

function round(value, digits) {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

/**
 * Returns next_message(), which builds the next message.
 *   deviceMode           'coms' (single phasor), 'rwth' (one to three phasors) or 'mixed' (alternating)
 *   optionalProbability  chance that each optional field is included
 *   intervalMs           send interval, used to make the values drift over time
 */
function createPmuJsonMessageGenerator({ deviceMode = 'mixed', optionalProbability = 0.5, intervalMs = 20 } = {}) {
    let sequence = 0;
    const sometimes = () => Math.random() < optionalProbability;

    function phasor(mandatory, optional) {
        const value = Object.assign({}, mandatory);
        for (const [name, optionalValue] of Object.entries(optional)) {
            if (sometimes()) {
                value[name] = optionalValue;
            }
        }
        return value;
    }

    // Single-phasor device, like "coms_pmu1".
    function coms_pmu_message(step, timestamp) {
        const elapsed_seconds = step * (intervalMs / 1000);
        const message = { device_id: 'coms_pmu1' };
        if (sometimes()) message.location = 'substation-A';
        message.timestamp = timestamp;
        message.phasors = [
            phasor(
                {
                    value_id: 'V1',
                    frequency: 0,
                    magnitude: round(0.23 + 0.005 * Math.sin(elapsed_seconds / 4), 8),
                    phase: 0
                },
                { unit: 'V' }
            )
        ];
        return message;
    }

    // Harmonic PMU with a DC part and several frequency components, like "rwth_hpmu1".
    function rwth_hpmu_message(step, timestamp) {
        const elapsed_seconds = step * (intervalMs / 1000);
        const components = [
            { value_id: 'V1.dc', frequency: 0, magnitude: 0.00996887, phase: 0 },
            {
                value_id: 'V1.p1',
                frequency: round(50 + 0.0003 * Math.sin(elapsed_seconds / 6), 4),
                magnitude: round(3.56 + 0.01 * Math.sin(elapsed_seconds / 8), 5),
                phase: round(-0.0554043 + 0.01 * Math.sin(elapsed_seconds / 3), 7)
            },
            {
                value_id: 'V1.p2',
                frequency: round(150 + 0.001 * Math.sin(elapsed_seconds / 5), 3),
                magnitude: round(1.1873 + 0.005 * Math.sin(elapsed_seconds / 7), 4),
                phase: round(-2.26513 + 0.01 * Math.sin(elapsed_seconds / 2), 5)
            }
        ];
        const count = 1 + (step % components.length);
        const message = { device_id: 'rwth_hpmu1' };
        if (sometimes()) message.location = 'substation-A';
        message.timestamp = timestamp;
        message.phasors = components.slice(0, count).map((component) => phasor(
            component,
            { unit: 'kV', reference_frame: 'line_ground' }
        ));
        return message;
    }

    return function next_message() {
        const step = sequence++;
        const timestamp = new Date().toISOString();
        if (deviceMode === 'coms') return coms_pmu_message(step, timestamp);
        if (deviceMode === 'rwth') return rwth_hpmu_message(step, timestamp);
        return step % 2 === 0
            ? coms_pmu_message(step, timestamp)
            : rwth_hpmu_message(step, timestamp);
    };
}

// The eight channels of the real SMU (smuSVC with dsp_i-ip-dft): three-phase voltages and
// currents plus neutral, as base magnitude and phase angle.
const SMU_CHANNELS = [
    { name: 'V1', unit: 'V', magnitude: 3.56, phase: 0 },
    { name: 'V2', unit: 'V', magnitude: 3.56, phase: -2.0944 },
    { name: 'V3', unit: 'V', magnitude: 3.56, phase: 2.0944 },
    { name: 'V4', unit: 'V', magnitude: 0.0105, phase: 0.6 },
    { name: 'I1', unit: 'A', magnitude: 1.18, phase: -0.35 },
    { name: 'I2', unit: 'A', magnitude: 1.18, phase: -2.4444 },
    { name: 'I3', unit: 'A', magnitude: 1.18, phase: 1.7444 },
    { name: 'I4', unit: 'A', magnitude: 0.0042, phase: 0.25 }
];

// smuSVC prints its doubles with six significant digits.
function significant(value) {
    return Number(value.toPrecision(6));
}

/**
 * Returns next_message(measuredMs), which builds the next message shaped like the ones the
 * real SMU publishes: all eight channels, every field present, one report per second.
 *   deviceId   device_id of the mock SMU
 *   location   location field
 * measuredMs is the measurement time; the real SMU stamps each report at .500 of the second.
 */
function createSmuJsonMessageGenerator({ deviceId = 'smu2-asm-mock', location = 'substation-A' } = {}) {
    let sequence = 0;

    return function next_message(measuredMs) {
        const elapsed_seconds = sequence++;
        const frequency = 50 + 0.01 * Math.sin(elapsed_seconds / 20);
        const rocof = 0.0005 * Math.cos(elapsed_seconds / 20);
        return {
            device_id: deviceId,
            location: location,
            timestamp: new Date(measuredMs).toISOString(),
            phasors: SMU_CHANNELS.map((channel, index) => ({
                value_id: channel.name + '.fundamental',
                frequency: significant(frequency + 0.0005 * Math.sin(elapsed_seconds / 2 + index)),
                magnitude: significant(channel.magnitude * (1 + 0.002 * Math.sin(elapsed_seconds / 8 + index))),
                phase: significant(channel.phase + 0.01 * Math.sin(elapsed_seconds / 3 + index)),
                rocof: significant(rocof),
                unit: channel.unit,
                reference_frame: 'line_ground',
                stat: {
                    data_error: 'reporting rate out of standard',
                    pmu_sync: true,
                    pmu_time_quality: '<100ns',
                    unlocked_time: '<10'
                }
            }))
        };
    };
}

// Message settings from the environment, the same for every test actor.
function generatorOptionsFromEnv(intervalMs) {
    const probability = Number(process.env.JSON_OPTIONAL_PROBABILITY);
    return {
        deviceMode: String(process.env.JSON_DEVICE ?? 'mixed').trim().toLowerCase(),
        optionalProbability: Number.isFinite(probability) ? probability : 0.5,
        intervalMs
    };
}

module.exports = {
    createPmuJsonMessageGenerator,
    createSmuJsonMessageGenerator,
    generatorOptionsFromEnv
};
