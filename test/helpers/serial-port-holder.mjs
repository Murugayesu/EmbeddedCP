/**
 * Bounded child-process serial port holder for noninteractive HIL contention tests.
 *
 * Opens the specified port via `serialport`, prints `{"event":"open"}` on stdout,
 * and holds the OS handle until stdin closes, SIGTERM/SIGINT arrives, or
 * `--max-hold-ms` elapses.
 */

const DEFAULT_BAUD = 115_200;
const DEFAULT_MAX_HOLD_MS = 90_000;

export function toOpenPath(port) {
  const m = /^(?:\\\\[.?]\\)?(COM)(\d{1,3})$/i.exec(port.trim());
  return m ? `\\\\.\\COM${m[2]}` : port;
}

export function parseHolderArgs(argv) {
  let port;
  let baud = DEFAULT_BAUD;
  let maxHoldMs = DEFAULT_MAX_HOLD_MS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--port' && next) {
      port = next;
      i++;
    } else if (arg === '--baud' && next) {
      baud = Number.parseInt(next, 10) || DEFAULT_BAUD;
      i++;
    } else if (arg === '--max-hold-ms' && next) {
      maxHoldMs = Math.min(
        300_000,
        Math.max(1000, Number.parseInt(next, 10) || DEFAULT_MAX_HOLD_MS),
      );
      i++;
    }
  }
  return { port, baud, maxHoldMs };
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(
      'Usage: node test/helpers/serial-port-holder.mjs --port <PORT> [--baud 115200] [--max-hold-ms 90000]\n',
    );
    return;
  }

  const { port, baud, maxHoldMs } = parseHolderArgs(process.argv.slice(2));
  if (!port) {
    throw new Error('--port is required');
  }

  const { SerialPort } = await import('serialport');
  const serial = new SerialPort({ path: toOpenPath(port), baudRate: baud, autoOpen: false });

  await new Promise((resolve, reject) => {
    serial.open((err) => (err ? reject(err) : resolve()));
  });

  process.stdout.write(`${JSON.stringify({ event: 'open', port })}\n`);

  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, maxHoldMs);
    process.stdin.resume();
    process.stdin.once('end', done);
    process.stdin.once('close', done);
    process.once('SIGTERM', done);
    process.once('SIGINT', done);
  });

  if (serial.isOpen) {
    await new Promise((resolve) => serial.close(() => resolve()));
  }
}

if (process.argv[1]?.endsWith('serial-port-holder.mjs')) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
