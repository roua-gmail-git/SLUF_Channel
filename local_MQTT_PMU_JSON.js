// this is a mock MQTT local actor: it runs a small MQTT broker and publishes PMU
// measurements as JSON messages to a topic (the MQTT counterpart of local_TCPserver_PMU_JSON.js)
//
// The messages mimic the real SMU (smuSVC): one report per second, published just after each
// full second and stamped at .500 of the second it measured, eight channels (V1-V4, I1-I4)
// with rocof and a stat block, pretty-printed with tabs. The values are generated.

// node local_MQTT_PMU_JSON.js                                  broker on 127.0.0.2:1883, topic sluf/pmu/json
// MQTT_HOST=127.0.0.2 MQTT_PORT=1883 MQTT_TOPIC=sluf/pmu/json node local_MQTT_PMU_JSON.js
// MQTT_BROKER_URL=mqtt://host:1883 node local_MQTT_PMU_JSON.js publish to an existing broker
//                                                               (e.g. Mosquitto) instead of starting one
// JSON_DEVICE_ID=smu2-asm-mock sets device_id. Each MQTT message carries one JSON message.
'use strict';

require('./machine/runtime/EnvLoader').load();
require('./machine/runtime/CpuAffinity').applyForegroundProcess();

const net = require('net');
const path = require('path');
const { createRequire } = require('module');
const { createSmuJsonMessageGenerator } = require('./pmu_json_messages');

// mqtt and aedes are installed in the machine folder (aedes as a dev dependency).
const machineRequire = createRequire(path.join(__dirname, 'machine', 'package.json'));
const mqtt = machineRequire('mqtt');

const HOST = process.env.MQTT_HOST || '127.0.0.2';
const PORT = Number(process.env.MQTT_PORT) || 1883;
const TOPIC = process.env.MQTT_TOPIC || 'sluf/pmu/json';
const EXTERNAL_BROKER_URL = process.env.MQTT_BROKER_URL;
// The real SMU publishes a report about 20 ms after the second it measured has ended.
const PUBLISH_DELAY_MS = 20;
const next_message = createSmuJsonMessageGenerator({
    deviceId: process.env.JSON_DEVICE_ID || 'smu2-asm-mock'
});

function start_broker() {
    return new Promise((resolve) => {
        const broker = machineRequire('aedes')();
        const server = net.createServer(broker.handle);
        server.on('error', (error) => {
            console.error(`[PMU-JSON-MQTT] broker failed on ${HOST}:${PORT}: ${error.message}`);
            process.exit(1);
        });
        server.listen(PORT, HOST, () => resolve(`mqtt://${HOST}:${PORT}`));
    });
}

function start_publisher(broker_url) {
    const client = mqtt.connect(broker_url, {
        clientId: 'sluf-pmu-json-publisher-' + process.pid,
        reconnectPeriod: 1000
    });
    let started = false;
    // Wait for the next full second, then publish the report for the second that just ended.
    const publish_after_next_second = () => {
        const now = Date.now();
        const next_second = Math.floor(now / 1000) * 1000 + 1000;
        setTimeout(() => {
            const message = next_message(next_second - 500);
            client.publish(TOPIC, JSON.stringify(message, null, '\t'), { qos: 0 });
            publish_after_next_second();
        }, next_second + PUBLISH_DELAY_MS - now);
    };
    client.on('connect', () => {
        console.log(`[PMU-JSON-MQTT] publishing to ${broker_url} topic "${TOPIC}" every second`);
        if (started === false) {
            started = true;
            publish_after_next_second();
        }
    });
    client.on('error', (error) => {
        console.error(`[PMU-JSON-MQTT] ${broker_url}: ${error.message}`);
    });
}

(EXTERNAL_BROKER_URL ? Promise.resolve(EXTERNAL_BROKER_URL) : start_broker()).then(start_publisher);
