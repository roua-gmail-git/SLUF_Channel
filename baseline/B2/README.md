# B2 State-Channel Payload Exchange

This folder contains a simple two-machine `B2_STATE_CHANNEL` baseline based on the benchmark logic in `SLUF-Testold`.

`machine2` creates a changing 128-byte C37.118-style payload, wraps it into a signed state-channel transaction, and sends it to `machine1`. `machine1` verifies the digital state-channel update, creates a signed state-channel ACK, and returns it to `machine2`.

The implementation keeps the transport as HTTPS/TLS, but the B2 behavior is the state-channel layer:

- session ID check
- registered sender/receiver check
- sender signature verification
- timestamp freshness check
- increasing sequence number check
- `previous_state_hash` check
- `new_state_hash` recomputation
- in-memory state update after accepted transactions
- signed ACK creation and ACK verification

It does not do PMU physical safety validation. That matches the `B2_STATE_CHANNEL` benchmark behavior.

## Files

- `main1.js`: `machine1` HTTPS receiver. It offloads transaction validation and ACK signing to worker threads, applies accepted updates in sequence order, and records validation, throughput, and ACK creation metrics.
- `main2.js`: `machine2` sender loop. It creates the C37.118 payload, signs the state-channel transaction, sends it, verifies the ACK, updates local state, and records only transaction-ready timing.
- `state_channel.js`: shared signing, hashing, payload, transaction, validation, and ACK helpers.
- `incoming_tx_worker.js`: worker-thread validation for incoming signed transactions.
- `ack_worker.js`: worker-thread ACK creation/signing.
- `worker_task_pool.js`: small worker pool used by `main1.js`.
- `calculate_result.js`: calculates mean and sample standard deviation after excluding the first 100 successful metric rows.
- `metadata.json`: machine IDs, IPs, and ports.
- `keys/`: ECDSA keys used for the state-channel signatures.
- `certs/`: TLS certificate files. `main1.js` creates them automatically if missing.
- `result/`: timing results.

## Run

Run the launch commands below from `/home/rhm/Videos/Test`.

Start `machine1` first:

```bash
node baseline/B2/main1.js
```

Start `machine2` in another terminal:

```bash
node baseline/B2/main2.js
```

Leave both running as long as needed. Stop each process with `Ctrl-C`.

After stopping, calculate the statistics:

```bash
node baseline/B2/calculate_result.js
```

## Output

Timing files are plain text metric files. Each row is:

```text
metric_name value_ms
```

```bash
baseline/B2/result/machine1_results.txt
baseline/B2/result/machine2_results.txt
```

Summary:

```bash
baseline/B2/result/summary.txt
```

## Main Metrics

Machine2 metrics include:

- `machine2_transaction_ready_ms`: time from payload-in-hand until the signed state-channel transaction envelope is ready to send.

Machine1 metrics include:

- `machine1_validated_transactions_per_second`: accepted transactions counted after validation finishes and before ACK creation starts.
- `machine1_state_validation_ms`: time for B2 digital validation.
- `machine1_state_ack_creation_ms`: time to create/sign the state-channel ACK.

The summary contains timing metrics and the receiver-side validation throughput metric.

The calculator excludes the first 100 successful metric rows by default.

## Optional Settings

Examples:

```bash
B2_EXCHANGE_INTERVAL_MS=20 node baseline/B2/main2.js
B2_EXCLUDE_FIRST=10 node baseline/B2/calculate_result.js
B2_RESULT_DIR=/path/to/result node baseline/B2/main1.js
```

Useful variables:

- `B2_EXCHANGE_INTERVAL_MS`: target send interval from `machine2`, default `20` ms. The next send does not wait for ACK.
- `B2_HTTPS_MAX_SOCKETS`: maximum HTTPS sockets used by `machine2`, default `32`.
- `B2_INCOMING_TX_WORKERS`: machine1 worker threads for transaction validation, default `2`.
- `B2_ACK_WORKERS`: machine1 worker threads for ACK signing, default `2`.
- `B2_EXCLUDE_FIRST`: first successful metric rows excluded by the calculator, default `100`.
- `B2_RESULT_DIR`: result output directory, default `baseline/B2/result`.
- `B2_METADATA_PATH`: metadata file path, default `baseline/B2/metadata.json`.
- `B2_KEYS_DIR`: state-channel key directory, default `baseline/B2/keys`.
- `B2_TLS_DIR`: TLS directory, default `baseline/B2/certs`.
- `B2_TLS_CA_PATH`: CA certificate used by `machine2`, default `baseline/B2/certs/machine1-cert.pem`.
- `B2_SESSION_ID`: state-channel session ID, default `SLUF_BASELINE_SESSION`.
- `B2_TIMESTAMP_FRESHNESS_MS`: allowed stale timestamp window, default `86400000` ms, one day.
- `B2_MAX_FUTURE_SKEW_MS`: allowed future timestamp skew, default `1000`.

## Two Machine Setup

If `machine1` and `machine2` run on different hosts:

1. Copy `baseline/` to both machines, keeping `B2/` and `signature/` as siblings.
2. Edit `baseline/B2/metadata.json` so `DataActor1.IP` is the reachable IP address of machine1 and `DataActor2.IP` is the local IP of machine2.
3. Start `main1.js` on machine1 once so it creates `baseline/B2/certs/machine1-cert.pem`.
4. Copy `machine1-cert.pem` from machine1 to machine2.
5. Start `main2.js` on machine2 with `B2_TLS_CA_PATH` pointing to that copied certificate.

Example on machine2:

```bash
B2_TLS_CA_PATH=/path/to/machine1-cert.pem node baseline/B2/main2.js
```

Keep `baseline/B2/keys` the same on both machines. Machine2 needs `private2.pem` to sign updates, and machine1 needs `public2.pem` to verify them. Machine1 needs `private1.pem` to sign ACKs, and machine2 needs `public1.pem` to verify ACKs.
