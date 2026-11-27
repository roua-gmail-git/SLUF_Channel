function crc16_ccitt_false(buffer) {
  let crc = 0xffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc ^= buffer[index] << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

function extract_c37118_frames(buffer) {
  let workingBuffer = buffer;
  const frames = [];

  while (true) {
    if (workingBuffer.length < 4) {
      break;
    }

    const syncStart = workingBuffer.indexOf(0xaa);
    if (syncStart < 0) {
      workingBuffer = Buffer.alloc(0);
      break;
    }
    if (syncStart > 0) {
      workingBuffer = workingBuffer.subarray(syncStart);
    }
    if (workingBuffer.length < 4) {
      break;
    }

    const frameSize = workingBuffer.readUInt16BE(2);
    if (frameSize < 14) {
      workingBuffer = workingBuffer.subarray(1);
      continue;
    }
    if (workingBuffer.length < frameSize) {
      break;
    }

    frames.push(Buffer.from(workingBuffer.subarray(0, frameSize)));
    workingBuffer = workingBuffer.subarray(frameSize);
  }

  return {
    frames,
    remaining: Buffer.from(workingBuffer)
  };
}

function parse_c37118_frame_header(frameBuffer) {
  if (frameBuffer == undefined || frameBuffer.length < 14) {
    return undefined;
  }

  const sync = frameBuffer.readUInt16BE(0);
  return {
    sync,
    frame_size: frameBuffer.readUInt16BE(2),
    id_code: frameBuffer.readUInt16BE(4),
    soc: frameBuffer.readUInt32BE(6),
    fracsec: frameBuffer.readUInt32BE(10),
    checksum: frameBuffer.readUInt16BE(frameBuffer.length - 2),
    frame_type: (sync >> 4) & 0x7
  };
}

function soc_to_utc_text(soc) {
  const date = new Date(soc * 1000);
  if (Number.isNaN(date.getTime())) {
    return 'invalid UTC';
  }
  const pad2 = (value) => String(value).padStart(2, '0');
  return (
    date.getUTCFullYear() + '-' +
    pad2(date.getUTCMonth() + 1) + '-' +
    pad2(date.getUTCDate()) + ' ' +
    pad2(date.getUTCHours()) + ':' +
    pad2(date.getUTCMinutes()) + ':' +
    pad2(date.getUTCSeconds()) + ' UTC'
  );
}

module.exports = {
  crc16_ccitt_false,
  extract_c37118_frames,
  parse_c37118_frame_header,
  soc_to_utc_text
};
