'use strict';

const { crc16CcittFalse } = require('./crc');

const COMMON_HEADER_BYTES = 14;
const STAT_BYTES = 2;
const CRC_BYTES = 2;

function phasorBytes(format) {
  if (format === 'fixed') return 4;    // real + imaginary, each 16 bits
  if (format === 'floating') return 8; // real + imaginary, each 32 bits
  throw new Error('Unsupported phasor format.');
}

function scalarBytes(format) {
  if (format === 'fixed') return 2;
  if (format === 'floating') return 4;
  throw new Error('Unsupported scalar format.');
}

/**
 * Calculates the DATA-frame size implied by the accepted CFG-2 profile.
 */
function expectedDataFrameBytes(profile) {
  const phasorWidth = phasorBytes(profile.dataFormats.phasor);
  const frequencyWidth = scalarBytes(profile.dataFormats.frequencyAndRocof);
  const analogWidth = scalarBytes(profile.dataFormats.analog);

  return COMMON_HEADER_BYTES +
    STAT_BYTES +
    (profile.counts.phasors * phasorWidth) +
    frequencyWidth +      // FREQ
    frequencyWidth +      // DFREQ / ROCOF
    (profile.counts.analogs * analogWidth) +
    (profile.counts.digitalWords * 2) +
    CRC_BYTES;
}

/**
 * Creates a Boolean-only validator for one accepted CFG-2 profile.
 * The returned function always returns true or false; it never throws.
 */
function createFrameValidator(policy) {
  const expectedBytes = expectedDataFrameBytes(policy.acceptedCfg2Profile);
  const allowedSync = new Set(
    policy.rules.allowedDataSyncHex.map((value) => value.toLowerCase())
  );

  return function isValidC37118DataFrame(frame) {
    try {
      if (!Buffer.isBuffer(frame) && !(frame instanceof Uint8Array)) return false;

      const bytes = Buffer.from(frame);
      const { rules } = policy;

      if (bytes.length < rules.minimumFrameBytes || bytes.length > rules.maximumFrameBytes) {
        return false;
      }

      // 1. DATA-frame header: this setup accepts SYNC = AA 01 only.
      const syncHex = bytes.subarray(0, 2).toString('hex').toLowerCase();
      if (!allowedSync.has(syncHex)) return false;

      // 2. FRAMESIZE must equal the actual number of received bytes.
      const declaredSize = bytes.readUInt16BE(2);
      if (rules.requireDeclaredSizeMatch && declaredSize !== bytes.length) return false;

      // 3. The DATA-frame common-header IDCODE must be the expected one.
      const idcode = bytes.readUInt16BE(4);
      if (idcode !== rules.expectedCommonFrameIdcode) return false;

      // 4. The size implied by the accepted CFG-2 profile must match this frame.
      if (rules.requireCfg2LayoutMatch && bytes.length !== expectedBytes) return false;

      // 5. CHK must equal CRC-16/CCITT-FALSE computed over the preceding bytes.
      if (rules.requireCrcCcittFalse) {
        const receivedCrc = bytes.readUInt16BE(bytes.length - CRC_BYTES);
        const computedCrc = crc16CcittFalse(bytes.subarray(0, bytes.length - CRC_BYTES));
        if (receivedCrc !== computedCrc) return false;
      }

      return true;
    } catch {
      // A malformed frame or malformed configuration is rejected.
      return false;
    }
  };
}

module.exports = {
  createFrameValidator,
  expectedDataFrameBytes
};
