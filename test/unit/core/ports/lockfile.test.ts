/**
 * Cross-process port locking.
 *
 * The scenario is a user with two MCP hosts open against one board. Neither can
 * see the other's sessions, so these tests use a real second Node process rather
 * than a simulated one: a lock that only works within a single process would
 * pass a mocked test and fail the situation it exists for.
 */

import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortCoordinator } from '../../../../src/core/ports/coordinator.js';
import { PortLockFiles, pidIsAlive } from '../../../../src/core/ports/lockfile.js';
import type { LockHolder } from '../../../../src/core/ports/types.js';

const KEY = 'dev:usbmodem1101';

/**
 * A second process that takes the lock by writing the file itself, the way
 * another copy of this server would.
 */
const HOLDER_SCRIPT = `
const fs = require('node:fs');
const target = process.argv[1];
const holder = { pid: process.pid, purpose: 'flash', since: Date.now(), host: 'other-host' };
fs.writeFileSync(target, JSON.stringify(holder), { flag: 'wx' });
process.stdout.write('locked\\n');
setInterval(() => {}, 1000);
`;

const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function makeDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-locks-'));
  dirs.push(dir);
  return dir;
}

function makeLocks(dir: string, overrides: { isAlive?: (pid: number) => boolean } = {}) {
  return new PortLockFiles({
    os: buildOsInfo(process.platform === 'win32' ? 'win32' : 'darwin'),
    logger: silentLogger(),
    dir,
    ...overrides,
  });
}

/** Starts the holder process and resolves once it has actually taken the lock. */
function startHolder(target: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', HOLDER_SCRIPT, target], { stdio: 'pipe' });
  children.push(child);
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  return new Promise((resolve, reject) => {
    child.stdout?.on('data', () => resolve(child));
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`holder exited with ${code}: ${stderr}`)));
  });
}

async function waitForDeath(pid: number): Promise<void> {
  for (let i = 0; i < 100 && pidIsAlive(pid); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('taking a lock', () => {
  it('writes the holder in a form another process can read', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir);
    const lock = await locks.acquire(KEY, 'monitor');

    const raw = JSON.parse(await fs.readFile(lock.path, 'utf8')) as LockHolder;
    expect(raw.pid).toBe(process.pid);
    expect(raw.purpose).toBe('monitor');
    expect(typeof raw.since).toBe('number');

    await lock.release();
    await expect(fs.readFile(lock.path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a colon out of the filename, which Windows would reject', async () => {
    const dir = await makeDir();
    expect(path.basename(makeLocks(dir).pathFor('dev:usbmodem1101'))).toBe(
      'port-dev_usbmodem1101.lock',
    );
    // Older Windows treats `com7.lock` as the device, so the lock would write to it.
    for (const key of ['com7', 'com1', 'lpt1', 'nul', 'con', 'aux', 'prn']) {
      expect(path.basename(makeLocks(dir).pathFor(key))).toMatch(/^port-/);
    }
  });
});

describe('a lock held by another live process', () => {
  it('blocks with PORT_BUSY_EXTERNAL and names the holder', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir);
    const holder = await startHolder(locks.pathFor(KEY));

    await expect(locks.acquire(KEY, 'flash')).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
      details: { holder: { pid: holder.pid, purpose: 'flash', host: 'other-host' } },
    });
  });

  it('surfaces through the coordinator as the same code', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir);
    const coordinator = new PortCoordinator({
      logger: silentLogger(),
      os: buildOsInfo('darwin'),
      locks,
    });
    await startHolder(locks.pathFor(KEY));

    await expect(
      coordinator.acquire('/dev/cu.usbmodem1101', 'flash', { timeoutMs: 50 }),
    ).rejects.toMatchObject({ code: 'PORT_BUSY_EXTERNAL' });

    // The in-process key must not be left held by the acquisition that failed.
    expect(coordinator.status().find((s) => !s.external)).toBeUndefined();
  });

  it('becomes takeable once that process is gone', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir);
    const holder = await startHolder(locks.pathFor(KEY));
    const pid = holder.pid;
    expect(pid).toBeDefined();

    await expect(locks.acquire(KEY, 'flash')).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
    });

    holder.kill('SIGKILL');
    await new Promise((resolve) => holder.once('exit', resolve));
    if (pid !== undefined) await waitForDeath(pid);

    const lock = await locks.acquire(KEY, 'flash');
    expect(lock.holder.pid).toBe(process.pid);
  });
});

describe('a lock left behind by a dead process', () => {
  it('is broken rather than blocking the board forever', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir);

    // A pid that is genuinely gone: a process this test started and waited on.
    const corpse = spawn(process.execPath, ['-e', '']);
    const deadPid = corpse.pid;
    await new Promise((resolve) => corpse.once('exit', resolve));
    expect(deadPid).toBeDefined();
    if (deadPid !== undefined) await waitForDeath(deadPid);

    const stale: LockHolder = {
      pid: deadPid ?? 999_999,
      purpose: 'flash',
      since: Date.now() - 60_000,
      host: 'crashed-host',
    };
    await fs.writeFile(locks.pathFor(KEY), JSON.stringify(stale), 'utf8');

    const inspection = await locks.inspect(KEY);
    expect(inspection?.stale).toBe(true);

    const lock = await locks.acquire(KEY, 'monitor');
    expect(lock.holder.pid).toBe(process.pid);
  });

  it('treats a truncated lock file as a crash artefact', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir);
    await fs.writeFile(locks.pathFor(KEY), '{"pid":', 'utf8');

    expect((await locks.inspect(KEY))?.stale).toBe(true);
    await expect(locks.acquire(KEY, 'monitor')).resolves.toMatchObject({ key: KEY });
  });

  it('reclaims a file left by an earlier run under this same pid', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir);
    const mine: LockHolder = { pid: process.pid, purpose: 'flash', since: 1 };
    await fs.writeFile(locks.pathFor(KEY), JSON.stringify(mine), 'utf8');

    await expect(locks.acquire(KEY, 'monitor')).resolves.toMatchObject({ key: KEY });
  });
});

describe('releasing', () => {
  it('leaves a file alone once another process owns it', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir, { isAlive: () => false });
    const lock = await locks.acquire(KEY, 'monitor');

    // Someone broke our lock as stale and wrote their own.
    const theirs: LockHolder = { pid: 4242, purpose: 'flash', since: 1, host: 'other' };
    await fs.writeFile(lock.path, JSON.stringify(theirs), 'utf8');

    await lock.release();
    const after = JSON.parse(await fs.readFile(lock.path, 'utf8')) as LockHolder;
    expect(after.pid).toBe(4242);
  });

  it('releases everything it holds on shutdown', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir);
    await locks.acquire('com7', 'monitor');
    await locks.acquire('com8', 'flash');

    await locks.releaseAll();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('falls back to the same usable directory for concurrent acquires when primary is unusable', async () => {
    const root = await makeDir();
    const primary = path.join(root, 'not-a-dir');
    await fs.writeFile(primary, 'blocker', 'utf8');
    const runtimeDir = path.join(root, 'runtime');
    await fs.mkdir(runtimeDir, { recursive: true });

    const hostPlatform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
    const locks = new PortLockFiles({
      os: buildOsInfo(hostPlatform, { env: { XDG_RUNTIME_DIR: runtimeDir } }),
      logger: silentLogger(),
      dir: primary,
    });

    const [first, second] = await Promise.all([
      locks.acquire('com7', 'monitor'),
      locks.acquire('com8', 'flash'),
    ]);

    const expectedDir = path.join(runtimeDir, 'embedded-mcp', 'locks');
    expect(path.dirname(first.path)).toBe(expectedDir);
    expect(path.dirname(second.path)).toBe(expectedDir);
    await locks.releaseAll();
  });
});
