// this is a mock TCP server that sends PMU measurements as JSON messages at a fixed interval
// (the JSON counterpart of local_TCPserver_PMU.js, which sends C37.118 frames)

// node local_TCPserver_PMU_JSON.js
// JSON_DEVICE=coms node local_TCPserver_PMU_JSON.js      only the single-phasor "coms_pmu1" device
// JSON_DEVICE=rwth node local_TCPserver_PMU_JSON.js      only the three-phasor "rwth_hpmu1" device
// JSON_PRETTY=1 node local_TCPserver_PMU_JSON.js         multi-line (pretty-printed) messages
// JSON_OPTIONAL_PROBABILITY=0.5                          chance that each optional field is sent
//
// The messages come from pmu_json_messages.js: mandatory fields always, optional fields
// (location, unit, reference_frame) sometimes. Messages are separated by a newline.
'use strict';

require('./machine/runtime/EnvLoader').load();
require('./machine/runtime/CpuAffinity').applyForegroundProcess();

const net = require('net');
const { createPmuJsonMessageGenerator, generatorOptionsFromEnv } = require('./pmu_json_messages');

const HOST = process.env.LOCAL_ACTOR_HOST || '127.0.0.2';
const PORT = Number(process.env.LOCAL_ACTOR_PORT) || 5000;
const SEND_INTERVAL_MS = Number(process.env.SEND_INTERVAL_MS) || 20;
const PRETTY = process.env.JSON_PRETTY === '1';
const next_message = createPmuJsonMessageGenerator(generatorOptionsFromEnv(SEND_INTERVAL_MS));

function encode(message) {
    const text = PRETTY ? JSON.stringify(message, null, 2) : JSON.stringify(message);
    return Buffer.from(text + '\n', 'utf8');
}

const server = net.createServer((socket) => {
    const peer = `${socket.remoteAddress}:${socket.remotePort}`;
    /* console.log(`[PMU-JSON-TCP] client connected ${peer}`); */

    let closed = false;
    let sender_timer;
    let waiting_for_drain = false;
    let next_send_at = Date.now() + SEND_INTERVAL_MS;

    socket.setNoDelay(true);
    socket.setKeepAlive(true);

    const stop_sender = (reason, error) => {
        if (closed) {
            return;
        }
        closed = true;
        clearTimeout(sender_timer);
        if (error != undefined) {
            /* console.log(`[PMU-JSON-TCP] client ${peer} disconnected reason=${reason} error=${error.message}`); */
        } else {
            /* console.log(`[PMU-JSON-TCP] client ${peer} disconnected reason=${reason}`); */
        }
    };

    const schedule_next_send = () => {
        if (closed === true) {
            return;
        }
        sender_timer = setTimeout(send_one_message, Math.max(0, next_send_at - Date.now()));
    };

    const send_one_message = () => {
        if (closed === true || waiting_for_drain === true) {
            return;
        }
        const can_continue = socket.write(encode(next_message()));
        if (can_continue === false) {
            waiting_for_drain = true;
            return;
        }
        next_send_at += SEND_INTERVAL_MS;
        while (next_send_at <= Date.now()) {
            next_send_at += SEND_INTERVAL_MS;
        }
        schedule_next_send();
    };

    socket.on('drain', () => {
        if (closed === true) {
            return;
        }
        waiting_for_drain = false;
        next_send_at = Date.now() + SEND_INTERVAL_MS;
        schedule_next_send();
    });

    schedule_next_send();

    socket.on('data', () => {
        // ignore data written back by the machine
    });
    socket.on('end', () => {
        stop_sender('end');
    });
    socket.on('close', () => {
        stop_sender('close');
    });
    socket.on('error', (error) => {
        stop_sender('error', error);
    });
});

server.listen(PORT, HOST, () => {
    /* console.log(`[PMU-JSON-TCP] server listening on ${HOST}:${PORT}`); */
    /* console.log(`[PMU-JSON-TCP] sending JSON messages every ${SEND_INTERVAL_MS} ms`); */
});

server.on('error', (error) => {
    console.error(`[PMU-JSON-TCP] server failed on ${HOST}:${PORT}: ${error.message}`);
    process.exit(1);
});
