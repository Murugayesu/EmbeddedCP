/**
 * One real process competing for a port lock, for `lockfile-processes.test.ts`.
 *
 * The delay comes from this process's environment and reaches the lock code through
 * its `pauseAt` option, so production code has no such variable to read. Every event
 * is one line of JSON on stdout. The key is a made-up name, so no port is involved.
 */

import { setTimeout as delay } from 'node:timers/promises';
import type { Logger } from '../../src/core/logging.js';
import { currentOsInfo } from '../../src/core/os/platform.js';
import { PortLockFiles } from '../../src/core/ports/lockfile.js';

const [dir = '', key = ''] = process.argv.slice(2);
const stallAt = process.env.LOCK_STALL_POINT;
const stallMs = Number(process.env.LOCK_STALL_MS ?? 0);
const holdMs = Number(process.env.LOCK_HOLD_MS ?? 0);

const say = (event: string, detail?: string) => {
  process.stdout.write(`${JSON.stringify({ event, detail })}\n`);
};

const logger: Logger = {
  error: () => undefined,
  warn: (message) => say('warn', message),
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  child: () => logger,
  level: 'warn',
};

const locks = new PortLockFiles({
  os: currentOsInfo(),
  logger,
  dir,
  pauseAt: async (point) => {
    if (point !== stallAt) return;
    say('paused');
    await delay(stallMs);
  },
});

try {
  const lock = await locks.acquire(key, 'flash');
  say('acquired');
  await delay(holdMs);
  await lock.release();
  say('released');
} catch (err) {
  say('refused', (err as { code?: string }).code);
}
