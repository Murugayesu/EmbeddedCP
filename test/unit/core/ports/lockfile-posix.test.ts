/**
 * Lock files on a shared or hostile filesystem.
 *
 * The read-only and multi-user cases are simulated, because Windows has neither
 * POSIX permissions nor a sticky bit: a path that is really a file stands in for an
 * unusable directory. What a real shared `/tmp` does has not been observed.
 */

import fs from 'node:fs/promises';
import nodeOs from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortLockFiles } from '../../../../src/core/ports/lockfile.js';
import type { LockHolder } from '../../../../src/core/ports/types.js';

const BY_ID = '/dev/serial/by-id/usb-Arduino_REDACTED-if00';
const linux = buildOsInfo('linux');

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function makeDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(nodeOs.tmpdir(), 'embedded-mcp-posix-'));
  dirs.push(dir);
  return dir;
}

/** Symlinks as `resolvePortPath` would find them. */
const links: Record<string, string> = {
  [BY_ID]: '/dev/ttyACM0',
  '/dev/serial0': '/dev/ttyS0',
};
const realpath = async (p: string) => links[p] ?? p;

function makeLocks(
  dir: string,
  extra: Partial<ConstructorParameters<typeof PortLockFiles>[0]> = {},
) {
  return new PortLockFiles({ os: linux, logger: silentLogger(), dir, realpath, ...extra });
}

describe('two spellings of one device', () => {
  it('refuses the second within one process, in either order', async () => {
    const locks = makeLocks(await makeDir());
    await locks.acquire('dev:ttyacm0', 'monitor');
    await expect(locks.acquire(BY_ID, 'flash')).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
    });

    const other = makeLocks(await makeDir());
    await other.acquire(BY_ID, 'monitor');
    await expect(other.acquire('dev:ttyacm0', 'flash')).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
    });
  });

  it('refuses across processes, because both land on one file', async () => {
    const dir = await makeDir();
    const first = makeLocks(dir, { pid: 111, isAlive: () => true });
    const second = makeLocks(dir, { pid: 222, isAlive: () => true });
    const lock = await first.acquire(BY_ID, 'monitor');
    expect(path.basename(lock.path)).toBe('port-dev_ttyacm0.lock');
    await expect(second.acquire('dev:ttyacm0', 'flash')).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
    });
  });

  it('releases under the spelling that took it, even if the link has gone', async () => {
    const dir = await makeDir();
    const gone: Record<string, string> = { [BY_ID]: '/dev/ttyACM0' };
    const locks = makeLocks(dir, { realpath: async (p) => gone[p] ?? p });
    const lock = await locks.acquire(BY_ID, 'flash');

    delete gone[BY_ID];
    await lock.release();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('lets one device be re-taken after release', async () => {
    const locks = makeLocks(await makeDir());
    const lock = await locks.acquire(BY_ID, 'flash');
    await lock.release();
    await expect(locks.acquire('dev:ttyacm0', 'monitor')).resolves.toBeDefined();
  });
});

describe('a lock older than this boot', () => {
  const stale: LockHolder = { pid: 812, purpose: 'flash', since: 1_000_000, host: 'pi' };

  it('is stale even though its pid is alive again as something else', async () => {
    // A small board starts the same services in the same order, so pids repeat.
    const locks = makeLocks(await makeDir(), { isAlive: () => true, bootedAt: () => 5_000_000 });
    await fs.writeFile(locks.pathFor('dev:ttyusb0'), JSON.stringify(stale), 'utf8');
    expect((await locks.inspect('dev:ttyusb0'))?.stale).toBe(true);
    await expect(locks.acquire('dev:ttyusb0', 'monitor')).resolves.toBeDefined();
  });

  it('is respected when it was taken after the boot', async () => {
    const locks = makeLocks(await makeDir(), { isAlive: () => true, bootedAt: () => 500_000 });
    await fs.writeFile(locks.pathFor('dev:ttyusb0'), JSON.stringify(stale), 'utf8');
    await expect(locks.acquire('dev:ttyusb0', 'flash')).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
    });
  });
});

describe('a lock from another container with the same pid', () => {
  it('is not mistaken for this process', async () => {
    const locks = makeLocks(await makeDir(), { pid: 7, host: 'here', isAlive: () => true });
    const theirs: LockHolder = { pid: 7, purpose: 'flash', since: Date.now(), host: 'there' };
    await fs.writeFile(locks.pathFor('dev:ttyusb0'), JSON.stringify(theirs), 'utf8');
    expect((await locks.inspect('dev:ttyusb0'))?.stale).toBe(false);
  });
});

describe('the default directory on a shared machine', () => {
  it('is opened to other users when this process creates it', async () => {
    // The first user would otherwise lock every other user out of `/tmp`. Windows
    // cannot show the mode, so this asserts what was requested, not the result.
    const dir = path.join(await makeDir(), 'embedded-mcp', 'locks');
    const os = buildOsInfo('linux', { env: { EMBEDDED_MCP_LOCK_DIR: dir } });
    const chmod = vi.spyOn(fs, 'chmod');
    await makeLocks(dir, { os }).acquire('dev:ttyusb0', 'flash');
    expect(chmod).toHaveBeenCalledWith(dir, 0o1777);
  });

  it('leaves a directory it did not create alone', async () => {
    const dir = await makeDir();
    const os = buildOsInfo('linux', { env: { EMBEDDED_MCP_LOCK_DIR: dir } });
    const chmod = vi.spyOn(fs, 'chmod');
    await makeLocks(dir, { os }).acquire('dev:ttyusb0', 'flash');
    expect(chmod).not.toHaveBeenCalled();
  });

  it('does not touch a directory the user chose for something else', async () => {
    const dir = path.join(await makeDir(), 'mine');
    const chmod = vi.spyOn(fs, 'chmod');
    await makeLocks(dir).acquire('dev:ttyusb0', 'flash');
    expect(chmod).not.toHaveBeenCalled();
  });
});

describe('a directory that cannot be written', () => {
  async function unusableDir(): Promise<string> {
    const base = await makeDir();
    const blocker = path.join(base, 'not-a-directory');
    await fs.writeFile(blocker, '');
    return path.join(blocker, 'locks');
  }

  it('still grants the port, because the lock is only advisory', async () => {
    const locks = makeLocks(await unusableDir());
    const lock = await locks.acquire('dev:ttyusb0', 'flash');
    expect(lock.path).toBe('');
    await expect(lock.release()).resolves.toBeUndefined();
  });

  it('still refuses a second spelling, with nothing on disk to say so', async () => {
    const locks = makeLocks(await unusableDir());
    await locks.acquire('/dev/serial0', 'flash');
    await expect(locks.acquire('dev:ttys0', 'monitor')).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
    });
  });

  it('moves to the private runtime directory when there is one', async () => {
    const runtime = await makeDir();
    const os = buildOsInfo('linux', { env: { XDG_RUNTIME_DIR: runtime } });
    const locks = makeLocks(await unusableDir(), { os });
    const lock = await locks.acquire('dev:ttyusb0', 'flash');
    expect(lock.path.startsWith(runtime)).toBe(true);
    await expect(fs.readFile(lock.path, 'utf8')).resolves.toContain('"flash"');
  });
});

describe('a stale lock that cannot be removed', () => {
  it('is stepped over, as another user sticky /tmp file would be', async () => {
    const locks = makeLocks(await makeDir(), { isAlive: () => false });
    const key = 'dev:ttyusb0';
    const dead: LockHolder = { pid: 4242, purpose: 'flash', since: Date.now() };
    await fs.writeFile(locks.pathFor(key), JSON.stringify(dead), 'utf8');

    vi.spyOn(fs, 'rm').mockRejectedValueOnce(
      Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }),
    );
    const lock = await locks.acquire(key, 'monitor');
    expect(lock.path).toBe('');
    // Nothing of ours was written, so the release must leave that file alone.
    await lock.release();
    await expect(fs.readFile(locks.pathFor(key), 'utf8')).resolves.toContain('4242');
  });
});

describe('something other than a lock at the path', () => {
  it('is never opened', async () => {
    const locks = makeLocks(await makeDir());
    const path_ = locks.pathFor('dev:ttyusb0');
    // A directory stands in for a FIFO: Windows has none, and both fail lstat's
    // isFile check. Reading a real FIFO would hang this test.
    await fs.mkdir(path_);
    expect((await locks.inspect('dev:ttyusb0'))?.stale).toBe(true);
  });
});

describe('long port names', () => {
  it('stays inside the filesystem limit and keeps names distinct', async () => {
    const locks = makeLocks(await makeDir());
    const a = `/dev/serial/by-id/${'a'.repeat(240)}1`;
    const b = `/dev/serial/by-id/${'a'.repeat(240)}2`;
    expect(path.basename(locks.pathFor(a)).length).toBeLessThanOrEqual(255);
    expect(locks.pathFor(a)).not.toBe(locks.pathFor(b));
  });
});
