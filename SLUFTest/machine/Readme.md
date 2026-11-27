Runtime:

Transaction and ACK signatures (ECDSA-SHA256 over secp256k1) are made and checked by libsecp256k1 through the native addon in `signature/`; node:crypto is not used for them. The addon is built per machine, so build it once on every machine that runs SLUF (a binary built on a laptop will not load on a Pi), then run the tests:

```
sh signature/native/build_secp256k1.sh
node --test signature/secp256k1.test.js
```

Run `npm test` from this folder to also check worker signing, tamper rejection,
overlapping audit windows, and summary preservation. Tests use temporary files.

The build needs `cmake`, a C compiler and the Node.js headers (they ship with nvm/official Node installs; otherwise `sudo apt install cmake build-essential libnode-dev`). It compiles the vendored libsecp256k1 in `signature/vendor/libsecp256k1`, so no network access is needed.

Create a local `.env` from `.env.example`:

```
cp .env.example .env
```

Update `.env` if your local settings differ, then start a machine with:

```
node main1
node main2
```

For Raspberry Pi 3, keep `MACHINE_QUGRIDS_WORKER_POOL_SIZE=1` unless you have measured that more workers help. Temporary processing files are written to unique subfolders under `MACHINE_QUGRIDS_TMP_DIR`; the default example uses `./Files/tmp` on disk instead of OS `/tmp`.

For temporary benchmarking without transaction and ACK signatures, set `MACHINE_QUGRIDS_SKIP_SIGNATURES=1` on both machines. This keeps the `Signature` field in messages, skips ECDSA signing, and treats signature verification as passing. Do not use it for correctness or security measurements.

System clock synchronization: 

sudo timedatectl set-timezone Europe/Berlin
sudo timedatectl set-ntp false
printf "[Time]\nNTP=time.google.com time.cloudflare.com 0.de.pool.ntp.org 1.de.pool.ntp.org\nFallbackNTP=pool.ntp.org\n" | sudo tee /etc/systemd/timesyncd.conf >/dev/null
sudo systemctl restart systemd-timesyncd
sudo timedatectl set-ntp true
sleep 20
timedatectl status
timedatectl timesync-status
date -u +"%Y-%m-%d %H:%M:%S UTC  %s%3N"


 hostname && date -u +"%Y-%m-%d %H:%M:%S.%3N UTC" && date +"%s%3N" && timedatectl status | sed -n '1,12p'
