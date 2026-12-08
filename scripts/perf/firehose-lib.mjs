/**
 * Shared Firehose line parsing, checksum, and integrity tally helpers for
 * hardware-free unit tests and direct-vs-MCP control scripts.
 */

export const FIREHOSE_LINE = /^seq=(\d+) sum=(\d+) payload=0123456789abcdef0123456789abcdef$/;
export const MAX_SAMPLES = 8;
export const MAX_SAMPLE_CHARS = 120;

export function parseIntOption(name, raw, defaultValue, { min, max }) {
  if (raw === undefined) return defaultValue;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer, got "${raw}"`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

export function formatSampleText(line, maxChars = MAX_SAMPLE_CHARS) {
  let escaped = '';
  for (const ch of line) {
    const code = ch.charCodeAt(0);
    if (ch === '\\') {
      escaped += '\\\\';
    } else if (code >= 0x20 && code < 0x7f) {
      escaped += ch;
    } else if (code <= 0xff) {
      escaped += `\\x${code.toString(16).padStart(2, '0')}`;
    } else {
      escaped += `\\u${code.toString(16).padStart(4, '0')}`;
    }
    if (escaped.length >= maxChars) {
      return `${escaped.slice(0, maxChars)}...`;
    }
  }
  return escaped;
}

export function normalizePortKey(port) {
  return String(port ?? '')
    .replace(/^\\\\[.?]\\/, '')
    .trim()
    .toLowerCase();
}

export function toOpenPath(port) {
  const m = /^(?:\\\\[.?]\\)?(COM)(\d{1,3})$/i.exec(port.trim());
  return m ? `\\\\.\\COM${m[2]}` : port;
}

export function firehoseChecksum(seq) {
  let sum = 0;
  for (const ch of String(seq)) sum += ch.charCodeAt(0);
  return sum & 0xff;
}

export function createFirehoseAccumulator() {
  return {
    received: 0,
    intact: 0,
    garbledPre: 0,
    garbledMid: 0,
    reversals: 0,
    dropped: 0,
    bytes: 0,
    first: -1,
    last: -1,
    preSamples: [],
    midSamples: [],
    reversalSamples: [],
  };
}

export function tallyFirehoseLines(acc, lines) {
  for (const line of lines) {
    acc.bytes += line.length + 1;
    if (line.length === 0) continue;
    const m = FIREHOSE_LINE.exec(line);
    if (!m) {
      if (acc.first < 0) {
        acc.garbledPre++;
        if (acc.preSamples.length < MAX_SAMPLES) acc.preSamples.push(formatSampleText(line));
      } else {
        acc.garbledMid++;
        if (acc.midSamples.length < MAX_SAMPLES) {
          acc.midSamples.push({ seqBefore: acc.last, text: formatSampleText(line) });
        }
      }
      continue;
    }
    acc.received++;
    const seq = Number(m[1]);
    if (firehoseChecksum(seq) === Number(m[2])) acc.intact++;
    if (acc.first < 0) {
      acc.first = seq;
    } else if (seq <= acc.last) {
      acc.reversals++;
      if (acc.reversalSamples.length < MAX_SAMPLES) {
        acc.reversalSamples.push({ prevSeq: acc.last, nextSeq: seq });
      }
    }
    acc.last = seq;
  }
}

export function splitCompleteLines(chunks) {
  const buf = Buffer.concat(chunks);
  const raw = buf.toString('utf8');
  const lines = raw.split(/\r\n|\n|\r/);
  if (lines.length > 0 && !raw.endsWith('\n') && !raw.endsWith('\r')) {
    lines.pop();
  }
  return { lines, totalBytes: buf.length };
}

export function summarizeFirehoseRun(acc, durationMs, extra = {}) {
  const missing =
    acc.reversals > 0 ? null : acc.first < 0 ? 0 : acc.last - acc.first + 1 - acc.received;
  const passed =
    acc.received > 0 &&
    acc.intact === acc.received &&
    acc.garbledMid === 0 &&
    acc.reversals === 0 &&
    missing === 0 &&
    acc.dropped === 0;

  return {
    ...extra,
    durationMs,
    bytes: acc.bytes,
    received: acc.received,
    intact: acc.intact,
    garbledPre: acc.garbledPre,
    garbledMid: acc.garbledMid,
    reversals: acc.reversals,
    missing,
    dropped: acc.dropped,
    first: acc.first,
    last: acc.last,
    linesPerSec: Number((acc.received / (durationMs / 1000)).toFixed(1)),
    preSamples: acc.preSamples,
    midSamples: acc.midSamples,
    reversalSamples: acc.reversalSamples,
    passed,
  };
}
