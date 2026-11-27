# B1 TLS Payload Exchange

This folder contains a simple HTTPS/TLS baseline where `machine2` sends a changing 128-byte C37.118-style payload to `machine1`, and `machine1` replies with an ACK.

The machines are configured from:

```bash
baseline/B1/metadata.json
```

By default:

- `machine1` listens on `127.0.0.1:10003`
- `machine2` sends from `127.0.0.2` to `machine1`

## Files

- `main1.js`: HTTPS/TLS server for `machine1`. It receives payloads, validates the 128-byte C37.118-style frame in worker threads, sends an ACK, and records ACK creation timing.
- `worker_task_pool.js`, `payload_worker.js`: machine1 worker-thread validation/ACK helpers.
- `main2.js`: HTTPS/TLS client loop for `machine2`. It creates a new random 128-byte C37.118-style payload for every exchange, sends it to `machine1` every configured interval, and records transaction create/send timing.
- `calculate_result.js`: Reads the result files, excludes the first records, and calculates mean and sample standard deviation.
- `metadata.json`: Machine IDs, IPs, and ports.
- `certs/`: TLS certificate files. `main1.js` creates these automatically if they do not exist.
- `result/`: Output timing files.

## Run

Run the launch commands below from `/home/rhm/Videos/Test`.

Start `machine1` first:

```bash
node baseline/B1/main1.js
```

Start `machine2` in another terminal:

```bash
node baseline/B1/main2.js
```

Leave both running as long as needed. Stop each process with `Ctrl-C`.

After stopping, calculate the statistics:

```bash
node baseline/B1/calculate_result.js
```

## Output

The scripts write plain text metric files. Each row is:

```text
metric_name value
```

```bash
baseline/B1/result/machine1_results.txt
baseline/B1/result/machine2_results.txt
```

The calculator writes:

```bash
baseline/B1/result/summary.txt
```

It also prints the same tab-separated summary to the terminal.

Main metrics:

- `machine2_transaction_create_and_send_ms`: starts after the payload is ready, then includes creating the JSON transaction/request and writing the request body.
- `machine1_transactions_per_second`: transactions received by `machine1`, counted once per second.
- `machine1_ack_create_from_receive_ms`: starts when the full transaction body is received, then includes parsing, payload validation, and creating the ACK body.

## Optional Settings

You can override defaults with environment variables:

```bash
B1_EXCHANGE_INTERVAL_MS=20 node baseline/B1/main2.js
B1_EXCLUDE_FIRST=10 node baseline/B1/calculate_result.js
B1_RESULT_DIR=/path/to/result node baseline/B1/main1.js
```

Useful variables:

- `B1_EXCHANGE_INTERVAL_MS`: delay between exchanges from `machine2`, default `20` ms.
- `B1_HTTPS_MAX_SOCKETS`: maximum HTTPS sockets used by `machine2`, default `32`.
- `B1_INCOMING_TX_WORKERS`: worker threads used by `machine1` for incoming payload validation/ACK body creation, default `2`.
- `B1_EXCLUDE_FIRST`: number of first records excluded by the calculator, default `100`.
- `B1_RESULT_DIR`: result output directory, default `baseline/B1/result`.
- `B1_METADATA_PATH`: metadata file path, default `baseline/B1/metadata.json`.
- `B1_TLS_DIR`: TLS directory, default `baseline/B1/certs`.
- `B1_TLS_CA_PATH`: CA certificate used by `machine2`, default `baseline/B1/certs/machine1-cert.pem`.

## Two Machine Setup

If `machine1` and `machine2` run on different hosts:

1. Edit `baseline/B1/metadata.json` so `DataActor1.IP` is the reachable IP address of machine1.
2. Start `main1.js` on machine1 once so it creates `baseline/B1/certs/machine1-cert.pem`.
3. Copy `machine1-cert.pem` to machine2.
4. Start `main2.js` on machine2 with `B1_TLS_CA_PATH` pointing to that copied certificate.

Example on machine2:

```bash
B1_TLS_CA_PATH=/path/to/machine1-cert.pem node baseline/B1/main2.js
```
