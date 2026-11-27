# PMU C37.118 Soft Rules Use Case

This folder is a pluggable soft-rule use case for validating PMU data before a control-center alarm.

The VILLASnode C37.118 sender sends IEEE C37.118 data frames with integer phasors, one analog value, and `format = 0`. The rule accepts 32-byte frames with 2 phasors, 128-byte frames with 26 phasors, and 132-byte frames with 27 phasors. The timestamp comes from the normal C37.118 header at bytes 6 to 13. For VILLASnode, `FRACSEC` is scaled by `timeBase = 1000000`.

The soft rule reads these fields:

```text
16  int16 phasor01 real
18  int16 phasor01 imag
24  int16 FREQ   in 32-byte frames
26  int16 DFREQ  in 32-byte frames
120 int16 FREQ   in 128-byte frames
122 int16 DFREQ  in 128-byte frames
124 int16 FREQ   in 132-byte frames
126 int16 DFREQ  in 132-byte frames
```

Voltage is `sqrt(real^2 + imag^2) * 0.00004`, using VILLASnode `phunit = 4`. Frequency is `50 + FREQ * 0.001`. ROCOF is `DFREQ * 0.01`. `FREQ` and `DFREQ` offsets are derived automatically from the C37.118 frame size when `payloadLayout.frequencyOffset` and `payloadLayout.rocofOffset` are set to `"auto"`.

The soft rule accepts the frame when the payload can be decoded, the timestamp is recent enough, and the voltage, frequency, and ROCOF are inside the configured limits. C37.118 command frames with sync word `aa 41` are accepted immediately and do not run these PMU measurement checks. It does not check time sync, PMU status, checksum, or strictly increasing sequence numbers.

For a 50 Hz test grid, the default limits are:

```text
Voltage: 0.9 pu to 1.1 pu
Frequency: 49.5 Hz to 50.5 Hz
ROCOF: -2 Hz/s to +2 Hz/s
Timestamp age: not older than 5000 ms
```

To inject a bad PMU frame from `local_TCPserver_PMU.js`, start it with:

```bash
PMU_BAD_FRAME_EVERY_N=100 node local_TCPserver_PMU.js
```

That periodically sends a physically suspicious frame with `Frequency = 56.2 Hz` and `ROCOF = 12 Hz/s`. Hard rules can still prove who signed the message, but this soft rule rejects the data because the measurement itself is not believable.
