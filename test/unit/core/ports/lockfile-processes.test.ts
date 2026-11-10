/**
 * Real processes colliding over one port lock.
 *
 * In-process tests can only simulate a second holder, and these races live in the
 * gaps between file operations of separate programs. Each contender here is a node
 * process that can be told to stall at a chosen moment inside a break, so the
 * collision is scripted and not left to chance. The key is a made-up name: no serial
 * port is touched, and everything happens in a temporary directory.
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import nodeOs from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortLockFiles } from '../../../../src/core/ports/lockfile.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const contender = path.join(projectRoot, 'test/helpers/lock-contender.ts');
const KEY = 'test-only-not-a-port';
/** Node has to start and load TypeScript, which is slow on the smaller CI runners. */
const TIMEOUT_MS = 60_000;

interface Event {
  event: string;
  detail?: string;
}

interface Contender {
  child: ChildProcess;
  events: Event[];
  finished: Promise<void>;
}

let dir: string;
const running = new Set<ChildProcess>();

function start(env: Record<string, string> = {}): Contender {
  const child = spawn(process.execPath, ['--import', 'tsx', contender, dir, KEY], {
    cwd: projectRoot,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  running.add(child);
  child.once('close', () => running.delete(child));
  const events: Event[] = [];
  let buffered = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    buffered += chunk;
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) events.push(parseEvent(line));
  });
  const finished = new Promise<void>((resolve) => child.once('close', () => resolve()));
  return { child, events, finished };
}

async function untilSaid(who: Contender, event: string): Promise<void> {
  while (!who.events.some((e) => e.event === event)) {
    if (who.child.exitCode !== null) throw new Error(`exited before saying ${event}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** tsx or node can print a warning here, and that must not crash the stream handler. */
function parseEvent(line: string): Event {
  try {
    return JSON.parse(line) as Event;
  } catch {
    return { event: 'other', detail: line };
  }
}

const said = (who: Contender, event: string) => who.events.filter((e) => e.event === event);

/** A pid that certainly belonged to a process which has finished. */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '0']).pid;
}

function locks(): PortLockFiles {
  return new PortLockFiles({ os: buildOsInfo('linux'), logger: silentLogger(), dir });
}

async function leaveStaleLock(): Promise<void> {
  const holder = { pid: deadPid(), purpose: 'flash', since: Date.now() };
  await fs.writeFile(locks().pathFor(KEY), JSON.stringify(holder), 'utf8');
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(nodeOs.tmpdir(), 'embedded-mcp-contend-'));
});

afterEach(async () => {
  // A failed assertion must not leave a contender holding the directory open.
  for (const child of running) child.kill();
  running.clear();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  // The stall signal sits beside the lock directory, so that the lock code never sees it.
  await fs.rm(`${dir}.go`, { force: true });
});

describe('two processes and one stale lock', () => {
  it.each([
    ['after judging the lock stale', 'judged'],
    ['with the stale file moved aside and the path empty', 'moved'],
  ])(
    'holds a newcomer back while a breaker stalls %s',
    async (_name, point) => {
      await leaveStaleLock();
      const go = `${dir}.go`;
      const breaker = start({
        LOCK_STALL_POINT: point,
        LOCK_STALL_UNTIL: go,
        LOCK_HOLD_MS: '200',
      });
      await untilSaid(breaker, 'paused');

      // The breaker stays paused until the newcomer has made its whole attempt, so that
      // attempt falls inside the stall however long a process takes to start. A fixed
      // stall let a slow start arrive after the breaker had released, and win fairly.
      const newcomer = start();
      await newcomer.finished;
      await fs.writeFile(go, '');
      await breaker.finished;

      // Without the breaker file the newcomer would take the lock and win here.
      expect(said(breaker, 'acquired')).toHaveLength(1);
      expect(said(newcomer, 'acquired')).toHaveLength(0);
      expect(said(newcomer, 'refused')).toEqual([
        { event: 'refused', detail: 'PORT_BUSY_EXTERNAL' },
      ]);
      expect([...said(breaker, 'warn'), ...said(newcomer, 'warn')]).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'gives one port one owner when several race, each stalling inside the break',
    async () => {
      await leaveStaleLock();
      const all = Array.from({ length: 5 }, () =>
        start({ LOCK_STALL_POINT: 'moved', LOCK_STALL_MS: '200', LOCK_HOLD_MS: '4000' }),
      );
      await Promise.all(all.map((who) => who.finished));

      expect(all.flatMap((who) => said(who, 'acquired'))).toHaveLength(1);
      expect(all.flatMap((who) => said(who, 'refused'))).toHaveLength(4);
      expect(all.flatMap((who) => said(who, 'warn'))).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'leaves nothing behind once everyone has finished',
    async () => {
      await leaveStaleLock();
      const only = start({ LOCK_STALL_POINT: 'moved', LOCK_STALL_MS: '50' });
      await only.finished;
      expect(said(only, 'released')).toHaveLength(1);
      expect(await fs.readdir(dir)).toEqual([]);
    },
    TIMEOUT_MS,
  );
});
