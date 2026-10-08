# SLUF: new SMU = machine 1, laptop = machine 2

|             | New SMU (smu2-asm-2)          | Laptop                               |
|-------------|-------------------------------|--------------------------------------|
| Machine     | machine1                      | machine2                             |
| IP          | 192.168.178.71                | 192.168.178.37                       |
| Folder      | `/home/lwl2/SLUF_Channel/machine` | `~/Music/smu2/machine`           |
| Start with  | `node main1`                  | `node main2`                         |
| Data input  | none (PMU over TCP, port 5001, if connected) | mock SMU data over MQTT (`local_MQTT_PMU_JSON.js`) |

## What is set up

- `machine/metadata.json`: machine1 IP is `192.168.178.71` and machine2 IP is `192.168.178.37`. This file must stay **identical on both machines**.
- `machine/ConfigFile2.json`: machine2 reads the mock's MQTT broker on the laptop (`mqtt://127.0.0.2:1883`, topic `sluf/pmu/json`).
- `machine/ConfigFile1.json`: machine1 closes a window every **1 minute** (`Time_Window_InHours: 0.0166666667`).
- `local_MQTT_PMU_JSON.js` is a **mock** shaped like the real SMU. It sends one message per second with 8 channels (V1-V4, I1-I4), `rocof` and a `stat` block, stamped at .500 of the second.
- `machine/signature/native/secp256k1.node` was built separately on each machine.

The keys and the TLS certificate are unchanged from SLUFTest.

## How to run

**1. On the laptop, start the mock data source** (keep it running)

```bash
cd ~/Music/smu2
node local_MQTT_PMU_JSON.js
```

**2. On the laptop, in a second terminal, start machine 2**

```bash
cd ~/Music/smu2/machine
node main2
```

**3. On the new SMU, start machine 1**

```bash
ssh lwl2@192.168.178.71
cd ~/SLUF_Channel/machine
node main1
```

Stop everything with `Ctrl+C`. The results are written to `machine/Files/` on each machine.

## Notes

- If an IP changes, update `IP` in `machine/metadata.json` on **both** machines. To avoid this, reserve the IPs in the router.
- If you copy the folder to another machine, rebuild the signature addon there: `cd machine && sh signature/native/build_secp256k1.sh`.
