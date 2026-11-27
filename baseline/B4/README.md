# B4 Proof-Based Payload Exchange

This folder contains a standalone two-machine `B4_PROOF_BASED` setup based on the benchmark logic in `SLUF-Testold`.

`machine2` (prover) creates a 128-byte C37.118-style PMU payload, generates a Groth16 proof of PMU admissibility, wraps/signs the payload and proof as a state-channel transaction, and sends it to `machine1`. `machine1` (verifier) validates the signed state update, checks the ECDSA signature, extracts the payload and proof, checks that the public signals match the payload and configured limits, verifies the Groth16 proof, and returns a signed ACK.

This is a **real zk-SNARK** design: the prover generates the proof, the verifier only verifies it.

The PMU admissibility checks are intentionally limited to:

```text
Voltage: 0.9 pu to 1.1 pu, max 0.15 pu jump between accepted frames
Frequency: 49.5 Hz to 50.5 Hz, max 0.5 Hz jump between accepted frames
ROCOF: -2 Hz/s to +2 Hz/s
Timestamp age: not older than 5000 ms
```

B4 PMU admissibility is limited to the checks above and the Groth16 proof. It does not reject PMU payloads for C37.118 sync word, frame-size field, CRC/checksum, time sync flag, PMU status, PMU ID/header/version, future timestamp skew, or strictly increasing PMU sequence numbers. The transaction signature and state-hash binding are still checked as state-channel protocol checks.

## Files

- `main1.js`: machine1 HTTPS server (verifier). It queues HTTPS requests while worker threads perform digital validation, proof **verification**, and ACK creation.
- `main2.js`: machine2 sender loop (prover). It creates 128-byte C37.118-style PMU payloads, **generates Groth16 proofs**, wraps/signs them into transactions, sends them, and verifies ACKs.
- `state_channel.js`: shared signing, hashing, C37.118-style PMU, proof, transaction, and ACK helpers.
- `process_task_pool.js`, `proof_validation_worker.js`, `worker_task_pool.js`, `ack_worker.js`: machine1 worker helpers for verifier validation/proof checking and ACK signing.
- `calculate_result.js`: calculates mean and sample standard deviation after excluding the first 100 successful records.
- `metadata.json`: machine IDs, IPs, and ports.
- `keys/`: ECDSA keys for state-channel signatures.
- `certs/`: TLS certificate files. `main1.js` creates them automatically if missing.
- `result/`: timing output.

## Proof Artifacts

The proof inputs are derived from the 128-byte payload at these offsets:

```text
20 int32 voltage_milli_pu
28 int32 frequency_milli_hz
32 int32 rocof_milli_hz_per_second
```

The PMU timestamp age check uses `SOC` and `FRACSEC` at bytes 6 to 13 with a 24-bit fraction time base.

By default B4 loads proof artifacts from this folder:

```bash
baseline/B4/zk/
baseline/B4/node_modules/snarkjs
```

`machine2` (prover) needs `pmu_admissibility.wasm`, `pmu_admissibility_final.zkey`, and `snarkjs` to generate proofs. `machine1` (verifier) only needs `verification_key.json` and `snarkjs` to verify proofs.

Override paths if needed:

```bash
B4_ZK_MACHINE_DIR=/path/to/machine
B4_WASM_PATH=/path/to/pmu_admissibility.wasm
B4_ZKEY_PATH=/path/to/pmu_admissibility_final.zkey
B4_VERIFICATION_KEY_PATH=/path/to/verification_key.json
B4_SNARKJS_PATH=/path/to/node_modules/snarkjs
```

## Run

Run the launch commands below from `/home/rhm/Videos/Test`.
Install dependencies on both machines:

```bash
npm ci --prefix baseline/B4
```

Check the proof library:

```bash
node - <<'NODE'
const snarkjs = require('./baseline/B4/node_modules/snarkjs');
console.log(typeof snarkjs.groth16?.fullProve);
console.log(typeof snarkjs.groth16?.verify);
NODE
```

Start `machine1` first:

```bash
node baseline/B4/main1.js
```

Start `machine2` in another terminal:

```bash
B4_LOG_PROGRESS=true B4_MAX_FRAME_AGE_MS=900000 B4_WASM_MEMORY_SIZE_PAGES=6144 B4_HTTPS_MAX_SOCKETS=1 B4_REQUEST_TIMEOUT_MS=900000 node --max-old-space-size=256 baseline/B4/main2.js
Or
node baseline/B4/main2.js
```

Stop both with `Ctrl-C`, then calculate:

```bash
node baseline/B4/calculate_result.js
```

## Output

```bash
baseline/B4/result/machine1_results.txt
baseline/B4/result/machine2_results.txt
baseline/B4/result/summary.txt
```

The result files are plain text metric files. Each row is:

```text
metric_name value_ms
```

## Main Metrics

- `machine2_transaction_ready_ms`: time to create the signed transaction envelope (does **not** include proof generation, which is timed separately).
- `machine2_proof_generation_ms`: machine2-side Groth16 proof generation time.
- `machine1_validated_and_verified_transactions_per_second`: accepted transactions counted after machine1 digital validation and proof verification finish, before ACK creation starts.
- `machine1_digital_validation_ms`: digital state-channel validation time.
- `machine1_proof_verification_ms`: machine1-side Groth16 proof verification time.
- `machine1_ack_creation_ms`: signed ACK creation time.

The calculator excludes the first 100 successful records by default.

Useful variables:

- `B4_EXCHANGE_INTERVAL_MS`: target send interval from `machine2`, default `20` ms. The next send does not wait for ACK.
- `B4_HTTPS_MAX_SOCKETS`: maximum HTTPS sockets used by `machine2`, default `32`.
- `B4_WASM_MEMORY_SIZE_PAGES`: initial witness-calculator WebAssembly memory pages used by `machine2`, default `4096` pages, about `256` MiB.
- `B4_INCOMING_TX_WORKERS`: worker processes used by `machine1` for proof validation/verification, default `2`.
- `B4_ACK_WORKERS`: worker threads used by `machine1` for ACK signing, default `2`.

## Two Machine Setup

If `machine1` and `machine2` run on different hosts:

1. Copy `baseline/` to both machines, keeping `B4/` and `signature/` as siblings.
2. Edit `baseline/B4/metadata.json` so `DataActor1.IP` is machine1's reachable IP and `DataActor2.IP` is machine2's local IP.
3. Make the proving artifacts available on machine2 and the verification key available on machine1, or set the `B4_*_PATH` variables above.
4. Start `main1.js` on machine1 once so it creates `baseline/B4/certs/machine1-cert.pem`.
5. Copy `machine1-cert.pem` from machine1 to machine2.
6. Start `main2.js` on machine2 with `B4_TLS_CA_PATH` pointing to that copied certificate.
