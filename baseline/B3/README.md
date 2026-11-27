# B3 Optimistic Batch Challenge

This folder runs a minimal optimistic batch-and-challenge experiment. Machine 2 sends signed transactions continuously, Machine 1 validates them and returns signed acknowledgments, and Machine 2 closes a batch every 60 seconds. For each non-empty batch, Machine 2 damages up to four local transaction copies before computing its claimed root, so Machine 1 should challenge, locate the unknown mismatches with Merkle hashes, verify the cryptographic evidence, repair Machine 2, and finalize with equal roots.

## Roles

`machine2`:

- creates and signs each transaction with Machine 2's private key
- sends transactions to Machine 1 without waiting for the previous ACK before scheduling the next send
- verifies and stores Machine 1's signed acknowledgments in order
- closes the current acknowledged range every `BATCH_INTERVAL_MS`
- injects up to `FAULTS_PER_BATCH` test faults into its own closed local batch copy
- sends the claimed batch root and batch metadata to Machine 1
- sends its challenged local record copies, receives the valid repair copies, rebuilds its root, and confirms finalization

`machine1`:

- receives transactions from Machine 2
- verifies Machine 2's signature, session ID, timestamp, and sequence number
- stores the valid original transaction and its signed ACK in order
- calculates the batch root for the exact sequence range supplied by Machine 2
- challenges root mismatches
- locates the mismatching records by recursively comparing Merkle range roots
- chooses the correct transactions only because they still match Machine 2's original signatures
- records dispute timing when the repair decision is made, then finalizes after the repaired root confirmation

## Batch Defaults

The experiment defaults match the requested 60-second batch test:

```bash
BATCH_INTERVAL_MS=60000
FAULTS_ENABLED=true
FAULTS_PER_BATCH=4
FAULT_RANDOM_SEED=12345
```

Machine 2 controls batch boundaries. Machine 1 uses the supplied `firstSequenceNumber` and `lastSequenceNumber`; it does not close batches from its own clock.

## Run

Run the launch commands below from `/home/rhm/Videos/Test`.

Start Machine 1 first:

```bash
B3_KEEP_ALIVE_TIMEOUT_MS=120000 B3_HEADERS_TIMEOUT_MS=125000 node baseline/B3/main1.js
or 
node baseline/B3/main1.js
```

Start Machine 2 in another terminal:
free memory first

```bash

node baseline/B3/main2.js
```

Leave both running as long as needed. Stop each process with `Ctrl-C`.

For a clean long run, clear or move old output in `baseline/B3/result` first.

## Output

Normal timing files:

```text
baseline/B3/result/machine1_results.txt
baseline/B3/result/machine2_results.txt
```

Batch dispute timing is written as a plain text metric in:

```text
baseline/B3/result/machine1_results.txt
```

Each repaired or unresolved dispute adds one row:

```text
machine1_dispute_resolution_ms value_ms
machine1_dispute_batch_transaction_count value
machine1_dispute_batch_ack_count value
```

Legacy ledger audit files are still written for compatibility:

```text
baseline/B3/result/machine1_ledger.txt
baseline/B3/result/machine2_ledger.txt
```

After stopping, calculate normal latency and throughput statistics:

```bash
node baseline/B3/calculate_result.js
```

## Main Metrics

- `machine2_transaction_ready_ms`: time to create and sign a transaction before send.
- `machine1_validated_transactions_per_second`: accepted transactions counted after Machine 1 validation finishes and before ACK creation starts.
- `machine1_state_validation_ms`: Machine 1 transaction validation time.
- `machine1_state_ack_creation_ms`: Machine 1 ACK signing time.
- `machine1_dispute_resolution_ms`: Machine 1 work time for locating the mismatches after a root mismatch is detected, verifying the challenged copies, building the repair/unresolved decision, and checking finalization. It excludes local batch rebuild/root-comparison time, Machine 2 work, and network waiting.
- `machine1_dispute_batch_transaction_count`: transaction count in the challenged batch.
- `machine1_dispute_batch_ack_count`: ACK count in the challenged batch.

## Useful Settings

- `B3_EXCHANGE_INTERVAL_MS`: Machine 2 send interval, default `20` ms.
- `B3_HTTPS_MAX_SOCKETS`: Machine 2 HTTPS sockets, default `32`.
- `B3_INCOMING_TX_WORKERS`: Machine 1 validation workers, default `2`.
- `B3_ACK_WORKERS`: Machine 1 ACK signing workers, default `2`.
- `BATCH_INTERVAL_MS`: Machine 2 batch close interval, default `60000`.
- `FAULTS_ENABLED`: enable local Machine 2 test fault injection, default `true`.
- `FAULTS_PER_BATCH`: default `4`.
- `FAULT_RANDOM_SEED`: repeatable fault selection seed, default `12345`.
- `B3_RESULT_DIR`: normal metric output directory, default `baseline/B3/result`.
- `B3_METADATA_PATH`: metadata file path, default `baseline/B3/metadata.json`.
- `B3_KEYS_DIR`: state-channel key directory, default `baseline/B3/keys`.
- `B3_TLS_DIR`: TLS directory, default `baseline/B3/certs`.
- `B3_TLS_CA_PATH`: CA certificate used by Machine 2, default `baseline/B3/certs/machine1-cert.pem`.
- `B3_SESSION_ID`: session ID, default `SLUF_BASELINE_SESSION`.
- `B3_TIMESTAMP_FRESHNESS_MS`: timestamp freshness window, default `86400000` ms.

## Two Machine Setup

If Machine 1 and Machine 2 run on different hosts:

1. Copy `baseline/` to both machines, keeping `B3/` and `signature/` as siblings.
2. Edit `baseline/B3/metadata.json` so `DataActor1.IP` is Machine 1's reachable IP and `DataActor2.IP` is Machine 2's local IP.
3. Start `main1.js` on Machine 1 once so it creates `baseline/B3/certs/machine1-cert.pem`.
4. Copy `machine1-cert.pem` from Machine 1 to Machine 2.
5. Start `main2.js` on Machine 2 with `B3_TLS_CA_PATH` pointing to that copied certificate.

Example on Machine 2:

```bash
B3_TLS_CA_PATH=/path/to/machine1-cert.pem node baseline/B3/main2.js
```

Keep `baseline/B3/keys` the same on both machines.
