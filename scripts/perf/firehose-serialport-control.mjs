/**
 * Direct-serialport 1 Mbps Firehose control experiment (bypasses embedded-mcp).
 *
 * Waits for post-open DTR reset/FIFO settle, discards pre-settle bytes, then
 * measures a bounded window.
 *
 * Usage:
 *   node scripts/perf/firehose-serialport-control.mjs --port COM4 --baud 1000000 --duration-ms 8000 --settle-ms 2000
 */

import {
  createFirehoseAccumulator,
  parseIntOption,
  splitCompleteLines,
  summarizeFirehoseRun,
  tallyFirehoseLines,
  toOpenPath,
} from './firehose-lib.mjs';

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  const val = process.argv[idx + 1];
  if (!val || val.startsWith('--')) throw new Error(`${flag} requires a value`);
  return val;
}

function usage() {
  process.stdout.write(
    'Usage: node scripts/perf/firehose-serialport-control.mjs --port <PORT> [--baud 1000000] [--duration-ms 8000] [--settle-ms 2000]\n',
  );
}

export async function runDirectSerialSample(port, baudRate, durationMs, settleMs = 2000) {
  const { SerialPort } = await import('serialport');
  const serial = new SerialPort({ path: toOpenPath(port), baudRate, autoOpen: false });

  const chunks = [];
  let collecting = false;
  await new Promise((resolve, reject) => {
    serial.open((err) => (err ? reject(err) : resolve()));
  });

  try {
    serial.on('data', (chunk) => {
      if (collecting) chunks.push(chunk);
    });

    if (settleMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, settleMs));
    }

    await new Promise((resolve, reject) => {
      serial.flush((err) => (err ? reject(err) : resolve()));
    });
    while (serial.read() !== null) {
      // discard pre-settle bytes
    }

    collecting = true;
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    collecting = false;
  } finally {
    if (serial.isOpen) {
      await new Promise((resolve) => serial.close(() => resolve()));
    }
  }

  const acc = createFirehoseAccumulator();
  const { lines, totalBytes } = splitCompleteLines(chunks);
  tallyFirehoseLines(acc, lines);
  acc.bytes = totalBytes;
  return summarizeFirehoseRun(acc, durationMs, { mode: 'direct', port, baudRate, settleMs });
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    usage();
    return;
  }

  const port = argValue('--port');
  if (!port) {
    usage();
    throw new Error('--port is required');
  }
  const baudRate = parseIntOption('--baud', argValue('--baud'), 1_000_000, {
    min: 300,
    max: 4_000_000,
  });
  const durationMs = parseIntOption('--duration-ms', argValue('--duration-ms'), 8_000, {
    min: 500,
    max: 30_000,
  });
  const settleMs = parseIntOption('--settle-ms', argValue('--settle-ms'), 2_000, {
    min: 0,
    max: 15_000,
  });

  const report = await runDirectSerialSample(port, baudRate, durationMs, settleMs);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.passed) process.exitCode = 1;
}

if (
  import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('firehose-serialport-control.mjs')
) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
