// Splits a TCP byte stream into complete top-level JSON objects. Works for one
// message per line as well as pretty-printed messages, and for messages that are
// split across TCP packets or packed several into one. The objects are returned as
// the exact bytes received; their fields are never interpreted.
//
// Scanning bytes is safe for UTF-8: the structural characters { } " \ are ASCII
// and never occur inside a multi-byte sequence.

const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

// A message that is still incomplete beyond this size is not JSON from a
// well-behaved device; it is dropped instead of being buffered forever.
const MAX_JSON_MESSAGE_BYTES = 1024 * 1024;

function extract_json_messages(buffer) {
  const messages = [];
  let start = -1;
  let depth = 0;
  let in_string = false;
  let escaped = false;

  for (let index = 0; index < buffer.length; index += 1) {
    const byte = buffer[index];
    if (start === -1) {
      if (byte === OPEN_BRACE) {
        start = index;
        depth = 1;
      }
      // Anything between messages (newlines, spaces, separators) is skipped.
      continue;
    }
    if (in_string) {
      if (escaped) {
        escaped = false;
      } else if (byte === BACKSLASH) {
        escaped = true;
      } else if (byte === QUOTE) {
        in_string = false;
      }
      continue;
    }
    if (byte === QUOTE) {
      in_string = true;
    } else if (byte === OPEN_BRACE) {
      depth += 1;
    } else if (byte === CLOSE_BRACE) {
      depth -= 1;
      if (depth === 0) {
        messages.push(Buffer.from(buffer.subarray(start, index + 1)));
        start = -1;
      }
    }
  }

  let remaining = start === -1 ? Buffer.alloc(0) : Buffer.from(buffer.subarray(start));
  let dropped_bytes = 0;
  if (remaining.length > MAX_JSON_MESSAGE_BYTES) {
    dropped_bytes = remaining.length;
    remaining = Buffer.alloc(0);
  }
  return { messages, remaining, dropped_bytes };
}

module.exports = {
  MAX_JSON_MESSAGE_BYTES,
  extract_json_messages
};
