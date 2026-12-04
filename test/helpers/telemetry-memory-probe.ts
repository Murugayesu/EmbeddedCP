/**
 * Fills a telemetry buffer with a million three-channel lines, in a process of its own.
 *
 * Run as a child by `memory.test.ts`. A test runner holds well over 100 MB before
 * it does anything, which would swamp the figure being measured, so this has only
 * the server's own modules loaded. The lines go through the fake backend, the
 * parser and the hub, because that is what a real session holds. The measurement
 * follows a GC so short-lived parsing objects are not counted as retained data.
 */

import { ConfigSchema } from '../../src/core/config/schema.js';
import { silentLogger } from '../../src/core/logging.js';
import { FakeSerialBackend } from '../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../src/core/serial/manager.js';
import { TelemetryHub } from '../../src/core/telemetry/index.js';

const RECORDS = 1_000_000;
const BATCH_LINES = 1024;

const backend = new FakeSerialBackend();
const sessions = new SerialSessionManager({
  config: ConfigSchema.parse({}),
  logger: silentLogger(),
  backends: [backend],
});
const { sessionId } = await sessions.open('/dev/cu.usbmodem-memory-probe', { baud: 115_200 });
const hub = new TelemetryHub({ sessions, logger: silentLogger() });
hub.start(sessionId, { parser: 'csv', channelNames: ['a', 'b', 'c'], capacity: RECORDS });

const connection = backend.latest();
const started = Date.now();
for (let sent = 0; sent < RECORDS; sent += BATCH_LINES) {
  const lines: string[] = [];
  for (let i = sent; i < sent + BATCH_LINES && i < RECORDS; i++) {
    lines.push(`${i % 1024},${(i % 7) * 0.5},${(i % 100) / 4}\n`);
  }
  connection.emit(lines.join(''));
}
const fillMs = Date.now() - started;

const readStarted = process.hrtime.bigint();
const newest = hub.read(sessionId, RECORDS - 100, 100);
const readUs = Number((process.hrtime.bigint() - readStarted) / 1000n);

if (typeof global.gc !== 'function') {
  throw new Error('Telemetry memory probe requires Node --expose-gc');
}
global.gc();
const { rss, heapUsed, arrayBuffers } = process.memoryUsage();
const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
process.stdout.write(
  `${JSON.stringify({
    records: hub.status(sessionId).cursor,
    returned: newest.samples.length,
    last: newest.samples.at(-1)?.values,
    fillMs,
    readUs,
    rssMb: mb(rss),
    heapMb: mb(heapUsed),
    arrayBuffersMb: mb(arrayBuffers),
  })}\n`,
);
await sessions.closeAll();
