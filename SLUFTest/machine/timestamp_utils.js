function parseTimestamp(value) {
  const raw = String(value ?? '');
  const match = raw.match(/^(-?\d+)(?:-(\d+))?$/);
  const millis = Number(match == undefined ? Number.NaN : match[1]);
  const sequence = Number(match?.[2] ?? 0);

  return {
    raw,
    millis: Number.isFinite(millis) ? millis : undefined,
    sequence: Number.isFinite(sequence) ? sequence : 0
  };
}

function compareTimestamps(left, right) {
  const leftTimestamp = parseTimestamp(left);
  const rightTimestamp = parseTimestamp(right);

  if (leftTimestamp.millis != undefined && rightTimestamp.millis != undefined) {
    if (leftTimestamp.millis !== rightTimestamp.millis) {
      return leftTimestamp.millis < rightTimestamp.millis ? -1 : 1;
    }
    if (leftTimestamp.sequence !== rightTimestamp.sequence) {
      return leftTimestamp.sequence < rightTimestamp.sequence ? -1 : 1;
    }
  }

  return leftTimestamp.raw.localeCompare(rightTimestamp.raw);
}

module.exports = {
  compareTimestamps,
  parseTimestamp
};
