'use strict';

/**
 * CRC-16/CCITT-FALSE
 * poly=0x1021, init=0xFFFF, refin=false, refout=false, xorout=0x0000.
 */
function crc16CcittFalse(bytes) {
  let crc = 0xffff;

  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x8000) !== 0
        ? ((crc << 1) ^ 0x1021) & 0xffff
        : (crc << 1) & 0xffff;
    }
  }

  return crc;
}

module.exports = { crc16CcittFalse };
