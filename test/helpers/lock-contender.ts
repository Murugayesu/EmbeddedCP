/**
 * One real process competing for a port lock, for `lockfile-processes.test.ts`.
 *
 * The delay comes from this process's environment and reaches the lock code through
 * its `pauseAt` option, so production code has no such variable to read. Every event
 * is one line of JSON on stdout. The key is a made-up name, so no port is involved.
 */

import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { Logger } from '../../src/core/logging.js';
import { currentOsInfo } from '../../src/core/os/platform.js';
import { PortLockFiles } from '../../src/core/ports/lockfile.js';

const [dir = '', key = ''] = process.argv.slice(2);
const stallAt = process.env.LOCK_STALL_POINT;
const stallMs = Number(process.env.LOCK_STALL_MS ?? 0);
/**
 * A file whose appearance ends the stall instead of a fixed delay, for a test that has
 * to know another contender finished inside it. Starting node with TypeScript can take
 * seconds on a busy machine, longer than any fixed stall a test would want to wait.
 */
const stallUntil = process.env.LOCK_STALL_UNTIL;
/** Longer than the test's own timeout, so only an abandoned contender ever reaches it. */
const STALL_LIMIT_MS = 90_000;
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
    if (stallUntil === undefined) {
      await delay(stallMs);
      return;
    }
    // Bounded, so a contender orphaned by a test run killed mid-stall still ends.
    const giveUpAt = Date.now() + STALL_LIMIT_MS;
    while (!existsSync(stallUntil) && Date.now() < giveUpAt) await delay(20);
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
