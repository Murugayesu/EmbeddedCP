/**
 * Lock files on a shared or hostile filesystem.
 *
 * Modes, symlinks and ownership are real wherever the host has them (the
 * `posixOnly` cases); a second user cannot be created here, so another owner is
 * simulated by an injected stat or by claiming a different uid in `OsInfo`. A path
 * that is really a file stands in for an unusable directory. The default directory
 * under `/tmp` is never touched: its checks run on the runtime-directory fallback,
 * which goes through the same code. What a real shared `/tmp` does has not been
 * observed.
 */

import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import nodeOs from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { asideFor, PortLockFiles } from '../../../../src/core/ports/lockfile.js';
import type { LockHolder } from '../../../../src/core/ports/types.js';

const BY_ID = '/dev/serial/by-id/usb-Arduino_REDACTED-if00';
const linux = buildOsInfo('linux');

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

/** A file both clocks agree is old, as `utimes` sets what `stat` reads back. */
async function backdated(file: string, content: string): Promise<void> {
  await fs.writeFile(file, content);
  const longAgo = new Date(Date.now() - 60_000);
  await fs.utimes(file, longAgo, longAgo);
}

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

/**
 * NTFS keeps no POSIX mode bits, and Node reports every folder there as 0666, which the
 * private-folder check rightly refuses. When a Windows host stands in for Linux, a temp
 * folder is reported as the 0700 that mkdtemp creates on POSIX. Elsewhere the real mode
 * is what gets checked.
 */
const privateOnWindowsHost: Partial<ConstructorParameters<typeof PortLockFiles>[0]> =
  process.platform === 'win32'
    ? {
        lstat: async (p: string) => {
          const s = await fs.lstat(p);
          return {
            uid: s.uid,
            mode: (s.mode & ~0o777) | 0o700,
            isDirectory: () => s.isDirectory(),
            isSymbolicLink: () => s.isSymbolicLink(),
          };
        },
      }
    : {};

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

const posixOnly = it.skipIf(process.platform === 'win32');
const myUid = typeof process.getuid === 'function' ? process.getuid() : 0;

/** The runtime-directory fallback is the managed directory a test can place under a temp root. */
async function runtimeFixture(uid = myUid) {
  const root = await makeDir();
  const blocker = path.join(root, 'not-a-directory');
  await fs.writeFile(blocker, '');
  const runtime = path.join(root, 'run');
  await fs.mkdir(runtime);
  const os = buildOsInfo('linux', { uid, env: { XDG_RUNTIME_DIR: runtime } });
  const base = path.join(runtime, 'embedded-mcp');
  const locks = (extra: Partial<ConstructorParameters<typeof PortLockFiles>[0]> = {}) =>
    makeLocks(path.join(blocker, 'locks'), { os, ...extra });
  return { root, runtime, base, locks };
}

describe('a private lock directory', () => {
  posixOnly('is created 0700, so nobody else can plant a lock in it', async () => {
    const { base, locks } = await runtimeFixture();
    const lock = await locks().acquire('dev:ttyusb0', 'flash');
    expect(lock.path.startsWith(base)).toBe(true);
    expect((await fs.stat(base)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(base, 'locks'))).mode & 0o777).toBe(0o700);
  });

  posixOnly('is accepted when a parent above it is a symlink, as /tmp is on macOS', async () => {
    const { root } = await runtimeFixture();
    const real = path.join(root, 'private-tmp');
    await fs.mkdir(real);
    await fs.symlink(real, path.join(root, 'tmp-link'));
    const os = buildOsInfo('linux', {
      uid: myUid,
      env: { XDG_RUNTIME_DIR: path.join(root, 'tmp-link') },
    });
    const lock = await makeLocks(path.join(root, 'not-a-directory', 'locks'), { os }).acquire(
      'dev:ttyusb0',
      'flash',
    );
    expect(lock.path).not.toBe('');
  });

  posixOnly('refuses a base that is a planted symlink and leaves its target alone', async () => {
    const { root, base, locks } = await runtimeFixture();
    const target = path.join(root, 'victim');
    await fs.mkdir(target);
    await fs.chmod(target, 0o755);
    await fs.symlink(target, base);

    const lock = await locks().acquire('dev:ttyusb0', 'flash');
    expect(lock.path).toBe('');
    expect((await fs.stat(target)).mode & 0o777).toBe(0o755);
    expect(await fs.readdir(target)).toEqual([]);
  });

  posixOnly('refuses a directory other users can write, without chmod-ing it', async () => {
    const { base, locks } = await runtimeFixture();
    await fs.mkdir(base);
    await fs.chmod(base, 0o777);
    const lock = await locks().acquire('dev:ttyusb0', 'flash');
    expect(lock.path).toBe('');
    expect((await fs.stat(base)).mode & 0o777).toBe(0o777);
  });

  posixOnly('refuses a directory owned by another uid', async () => {
    // chown needs root, so the owner is swapped in the stat the check sees.
    const { base, locks } = await runtimeFixture(4242);
    const lstat = async (p: string) => {
      const real = await fs.lstat(p);
      return {
        uid: 4243,
        mode: real.mode,
        isDirectory: () => real.isDirectory(),
        isSymbolicLink: () => real.isSymbolicLink(),
      };
    };
    const lock = await locks({ lstat }).acquire('dev:ttyusb0', 'flash');
    expect(lock.path).toBe('');
    expect(await fs.readdir(base)).toEqual([]);
  });

  posixOnly('is accepted when the stat shows this uid as the owner', async () => {
    const { base, locks } = await runtimeFixture(4242);
    const lstat = async (p: string) => {
      const real = await fs.lstat(p);
      return {
        uid: 4242,
        mode: real.mode,
        isDirectory: () => real.isDirectory(),
        isSymbolicLink: () => real.isSymbolicLink(),
      };
    };
    const lock = await locks({ lstat }).acquire('dev:ttyusb0', 'flash');
    expect(lock.path.startsWith(base)).toBe(true);
  });
});

describe('a lock file someone else planted', () => {
  const live: LockHolder = { pid: 1, purpose: 'flash', since: Date.now() };

  posixOnly('is stale when another uid owns it, whatever its contents claim', async () => {
    // The file is really ours; claiming uid 4242 makes the owner a stranger.
    const dir = await makeDir();
    const os = buildOsInfo('linux', { uid: 4242 });
    const locks = makeLocks(dir, { os, isAlive: () => true });
    await fs.writeFile(locks.pathFor('dev:ttyusb0'), JSON.stringify(live), 'utf8');
    expect((await locks.inspect('dev:ttyusb0'))?.stale).toBe(true);
    await expect(locks.acquire('dev:ttyusb0', 'monitor')).resolves.toBeDefined();
  });

  posixOnly('still blocks when we own it and its process is alive, pid 1 included', async () => {
    const dir = await makeDir();
    const os = buildOsInfo('linux', { uid: myUid });
    const locks = makeLocks(dir, { os, isAlive: () => true });
    await fs.writeFile(locks.pathFor('dev:ttyusb0'), JSON.stringify(live), 'utf8');
    await expect(locks.acquire('dev:ttyusb0', 'monitor')).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
    });
  });

  posixOnly('is never followed when it is a symlink', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir, { isAlive: () => true });
    const target = path.join(dir, 'elsewhere');
    await fs.writeFile(target, JSON.stringify(live), 'utf8');
    await fs.symlink(target, locks.pathFor('dev:ttyusb0'));

    expect((await locks.inspect('dev:ttyusb0'))?.stale).toBe(true);
    await locks.acquire('dev:ttyusb0', 'flash');
    expect(await fs.readFile(target, 'utf8')).toBe(JSON.stringify(live));
  });

  it('is read only up to a small cap, so a huge file is stale and cannot exhaust memory', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir, { isAlive: () => true });
    const huge = Buffer.alloc(8 * 1024 * 1024, 0x61);
    await fs.writeFile(locks.pathFor('dev:ttyusb0'), huge);
    const read = vi.spyOn(fs, 'readFile');
    expect((await locks.inspect('dev:ttyusb0'))?.stale).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('a directory chosen with EMBEDDED_MCP_LOCK_DIR', () => {
  posixOnly('is used as given, even shared and group-writable, and never chmod-ed', async () => {
    const dir = await makeDir();
    await fs.chmod(dir, 0o777);
    const os = buildOsInfo('linux', { uid: myUid, env: { EMBEDDED_MCP_LOCK_DIR: dir } });
    const chmod = vi.spyOn(fs, 'chmod');
    const lock = await makeLocks(dir, { os }).acquire('dev:ttyusb0', 'flash');
    expect(lock.path.startsWith(dir)).toBe(true);
    expect(chmod).not.toHaveBeenCalled();
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o777);
  });

  posixOnly('treats a lock owned by another uid in it as advisory', async () => {
    const dir = await makeDir();
    const os = buildOsInfo('linux', { uid: 4242, env: { EMBEDDED_MCP_LOCK_DIR: dir } });
    const locks = makeLocks(dir, { os, isAlive: () => true });
    const theirs: LockHolder = { pid: 1, purpose: 'flash', since: Date.now() };
    await fs.writeFile(locks.pathFor('dev:ttyusb0'), JSON.stringify(theirs), 'utf8');
    expect((await locks.inspect('dev:ttyusb0'))?.stale).toBe(true);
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
    const locks = makeLocks(await unusableDir(), { os, ...privateOnWindowsHost });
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

    vi.spyOn(fs, 'rename').mockRejectedValueOnce(
      Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }),
    );
    const lock = await locks.acquire(key, 'monitor');
    expect(lock.path).toBe('');
    // Nothing of ours was written, so the release must leave that file alone.
    await lock.release();
    await expect(fs.readFile(locks.pathFor(key), 'utf8')).resolves.toContain('4242');
  });
});

describe('a stale lock replaced while it is being broken', () => {
  const key = 'dev:ttyusb0';
  // Dated after boot, so only `isAlive` can call it stale: that is where B's lock lands.
  const dead: LockHolder = { pid: 4242, purpose: 'flash', since: Date.now() };
  const live: LockHolder = { pid: 5150, purpose: 'monitor', since: Date.now() + 1 };

  /** Process A judges the file stale, and process B's lock lands before A acts on it. */
  async function replacedDuringInspection() {
    const dir = await makeDir();
    let replaced = false;
    const locks = makeLocks(dir, {
      isAlive: (pid) => {
        if (pid === dead.pid && !replaced) {
          replaced = true;
          writeFileSync(locks.pathFor(key), JSON.stringify(live));
          return false;
        }
        return pid === live.pid;
      },
    });
    await fs.writeFile(locks.pathFor(key), JSON.stringify(dead), 'utf8');
    return { dir, locks };
  }

  it('leaves the live lock in place, and refuses, so one port has one owner', async () => {
    const { locks } = await replacedDuringInspection();
    await expect(locks.acquire(key, 'flash')).rejects.toMatchObject({ code: 'PORT_BUSY_EXTERNAL' });
    await expect(fs.readFile(locks.pathFor(key), 'utf8')).resolves.toContain('5150');
  });

  it('leaves nothing behind in the lock directory', async () => {
    const { dir, locks } = await replacedDuringInspection();
    await locks.acquire(key, 'flash').catch(() => undefined);
    expect(await fs.readdir(dir)).toEqual([path.basename(locks.pathFor(key))]);
  });

  it('still breaks a lock that really is stale', async () => {
    const locks = makeLocks(await makeDir(), { isAlive: () => false });
    await fs.writeFile(locks.pathFor(key), JSON.stringify(dead), 'utf8');
    const lock = await locks.acquire(key, 'flash');
    expect(lock.path).toBe(locks.pathFor(key));
    await lock.release();
  });
});

describe('putting back a lock that was displaced', () => {
  const key = 'dev:ttyusb0';
  const dead: LockHolder = { pid: 4242, purpose: 'flash', since: Date.now() };
  const live: LockHolder = { pid: 5150, purpose: 'monitor', since: Date.now() + 1 };
  const failure = (code: string) => Object.assign(new Error(code), { code });

  /** Something that ignored the breaker replaces the lock just after it was judged. */
  async function displaced(warn = vi.fn()) {
    const dir = await makeDir();
    const locks = makeLocks(dir, {
      isAlive: (pid) => pid === live.pid,
      logger: { ...silentLogger(), warn, child: () => silentLogger() } as never,
      pauseAt: async (point) => {
        if (point === 'judged') await fs.writeFile(locks.pathFor(key), JSON.stringify(live));
      },
    });
    await fs.writeFile(locks.pathFor(key), JSON.stringify(dead), 'utf8');
    return { dir, locks, warn };
  }

  it('uses rename on a volume with no hard links, and keeps the live lock', async () => {
    const { locks, warn } = await displaced();
    vi.spyOn(fs, 'link').mockRejectedValue(failure('EPERM'));

    await expect(locks.acquire(key, 'flash')).rejects.toMatchObject({ code: 'PORT_BUSY_EXTERNAL' });

    await expect(fs.readFile(locks.pathFor(key), 'utf8')).resolves.toContain('5150');
    expect(warn).toHaveBeenCalledWith(
      'a port lock was replaced while it was being broken',
      expect.anything(),
    );
  });

  it('keeps the file when neither link nor rename can put it back', async () => {
    const { dir, locks, warn } = await displaced();
    vi.spyOn(fs, 'link').mockRejectedValue(failure('EPERM'));
    const realRename = fs.rename;
    let calls = 0;
    vi.spyOn(fs, 'rename').mockImplementation((from, to) => {
      calls += 1;
      return calls === 1 ? realRename(from, to) : Promise.reject(failure('EIO'));
    });

    await locks.acquire(key, 'flash');

    const asides = (await fs.readdir(dir)).filter((name) => name.endsWith('.stale'));
    expect(asides).toHaveLength(1);
    await expect(fs.readFile(path.join(dir, asides[0] ?? ''), 'utf8')).resolves.toContain('5150');
    expect(warn).toHaveBeenCalledWith(
      'a displaced port lock could not be put back',
      expect.anything(),
    );
  });

  it('says so when a third process has already taken the place', async () => {
    const { dir, locks, warn } = await displaced();
    vi.spyOn(fs, 'link').mockRejectedValue(failure('EEXIST'));

    await locks.acquire(key, 'flash').catch(() => undefined);

    expect(warn).toHaveBeenCalledWith(
      'a port lock was displaced and its place was taken',
      expect.anything(),
    );
    expect((await fs.readdir(dir)).filter((name) => name.endsWith('.stale'))).toEqual([]);
  });
});

describe('the breaker file', () => {
  const key = 'dev:ttyusb0';
  const breakerFor = (locks: PortLockFiles) => `${locks.pathFor(key)}.break`;
  const stamp = (pid: number, since: number) => JSON.stringify({ pid, purpose: 'probe', since });

  it('is gone after an acquire, so it never blocks the next one', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir);
    const lock = await locks.acquire(key, 'flash');
    expect(await fs.readdir(dir)).toEqual([path.basename(locks.pathFor(key))]);
    await lock.release();
  });

  it('is swept when the process that left it has died', async () => {
    const locks = makeLocks(await makeDir(), { isAlive: () => false });
    await fs.writeFile(breakerFor(locks), stamp(4242, Date.now()));
    const lock = await locks.acquire(key, 'flash');
    expect(lock.path).toBe(locks.pathFor(key));
  });

  it('is swept when it is older than any break takes, even if the pid is alive', async () => {
    const locks = makeLocks(await makeDir(), { isAlive: () => true });
    await backdated(breakerFor(locks), stamp(4242, Date.now() - 60_000));
    const lock = await locks.acquire(key, 'flash');
    expect(lock.path).toBe(locks.pathFor(key));
  });

  it('is not condemned by this machine alone when the filesystem clock disagrees', async () => {
    // On a network volume a fresh file can look old to a machine whose clock is ahead.
    const locks = makeLocks(await makeDir(), { isAlive: () => false });
    await backdated(breakerFor(locks), '');
    const realStat = fs.stat;
    vi.spyOn(fs, 'stat').mockImplementation(async (file, ...rest) => {
      const stat = await realStat(file, ...(rest as []));
      return String(file).endsWith('.clock') ? { ...stat, mtimeMs: Date.now() - 80_000 } : stat;
    });
    await expect(locks.acquire(key, 'flash')).rejects.toMatchObject({ code: 'PORT_BUSY_EXTERNAL' });
  });

  it('is swept when empty only once both clocks call it old', async () => {
    const locks = makeLocks(await makeDir(), { isAlive: () => false });
    await backdated(breakerFor(locks), '');
    const lock = await locks.acquire(key, 'flash');
    expect(lock.path).toBe(locks.pathFor(key));
  });

  it('cannot sweep for ever on a wrong answer about who is alive', async () => {
    // Every sweep "succeeds" and the file is back at once, as if its live holder kept
    // recreating it, so only the deadline can end this loop.
    const locks = makeLocks(await makeDir(), { isAlive: () => false });
    const realOpen = fs.open;
    vi.spyOn(fs, 'open').mockImplementation((file, flags, ...rest) => {
      if (flags === 'wx' && String(file).endsWith('.break')) {
        writeFileSync(breakerFor(locks), stamp(4242, Date.now()));
        return Promise.reject(Object.assign(new Error('EEXIST'), { code: 'EEXIST' }));
      }
      return realOpen(file, flags, ...(rest as []));
    });
    await expect(locks.acquire(key, 'flash')).rejects.toMatchObject({ code: 'PORT_BUSY_EXTERNAL' });
  });

  describe('from another host', () => {
    const foreign = (since: number) =>
      JSON.stringify({ pid: 4242, purpose: 'probe', since, host: 'elsewhere' });

    it('is waited for, because a pid from there says nothing here', async () => {
      const locks = makeLocks(await makeDir(), { isAlive: () => false, host: 'here' });
      await fs.writeFile(breakerFor(locks), foreign(Date.now()));
      await expect(locks.acquire(key, 'flash')).rejects.toMatchObject({
        code: 'PORT_BUSY_EXTERNAL',
      });
    });

    it('is swept once it has aged out', async () => {
      const locks = makeLocks(await makeDir(), { isAlive: () => true, host: 'here' });
      await backdated(breakerFor(locks), foreign(Date.now() - 60_000));
      const lock = await locks.acquire(key, 'flash');
      expect(lock.path).toBe(locks.pathFor(key));
    });
  });

  it('is waited for when empty, because it may be in the middle of being written', async () => {
    const locks = makeLocks(await makeDir(), { isAlive: () => false });
    await fs.writeFile(breakerFor(locks), '');
    const released = setTimeout(() => void fs.rm(breakerFor(locks)), 150);
    const started = Date.now();
    await locks.acquire(key, 'flash');
    clearTimeout(released);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  });

  it('refuses, and can be retried, while a live process holds it too long', async () => {
    const locks = makeLocks(await makeDir(), { isAlive: () => true });
    await fs.writeFile(breakerFor(locks), stamp(4242, Date.now()));
    await expect(locks.acquire(key, 'flash')).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
      retryable: true,
    });
  });

  it('is stepped over when it cannot be removed, so a board is never stranded', async () => {
    const locks = makeLocks(await makeDir(), { isAlive: () => false });
    await fs.writeFile(breakerFor(locks), stamp(4242, Date.now()));
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(
      Object.assign(new Error('EPERM'), { code: 'EPERM' }),
    );
    const lock = await locks.acquire(key, 'flash');
    expect(lock.path).toBe(locks.pathFor(key));
  });

  it('says so whenever an acquire goes ahead without one', async () => {
    const warn = vi.fn();
    const locks = makeLocks(await makeDir(), {
      isAlive: () => false,
      logger: { ...silentLogger(), warn, child: () => silentLogger() } as never,
    });
    await fs.writeFile(breakerFor(locks), stamp(4242, Date.now()));
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(
      Object.assign(new Error('EPERM'), { code: 'EPERM' }),
    );
    await locks.acquire(key, 'flash');
    expect(warn).toHaveBeenCalledWith('a port lock breaker cannot be removed', expect.anything());
  });
});

describe('choosing the directory before the breaker', () => {
  const key = 'dev:ttyusb0';
  const readOnly = (root: string) => {
    const realOpen = fs.open;
    vi.spyOn(fs, 'open').mockImplementation((file, ...rest) =>
      String(file).startsWith(root)
        ? Promise.reject(Object.assign(new Error('EROFS'), { code: 'EROFS' }))
        : realOpen(file, ...(rest as [])),
    );
  };

  it('takes the breaker in the fallback, not in the directory that refused', async () => {
    const primary = await makeDir();
    const runtime = await makeDir();
    const warn = vi.fn();
    const os = buildOsInfo('linux', { env: { XDG_RUNTIME_DIR: runtime } });
    let during: string[] = [];
    // Built the way the simulated Linux builds it, whatever the host's separator.
    const fallback = os.path.join(runtime, 'embedded-mcp', 'locks');
    const locks = makeLocks(primary, {
      os,
      ...privateOnWindowsHost,
      logger: { ...silentLogger(), warn, child: () => silentLogger() } as never,
      isAlive: () => false,
      pauseAt: async () => {
        during = await fs.readdir(fallback);
      },
    });
    readOnly(primary);
    await fs.mkdir(fallback, { recursive: true });
    const stale = locks.pathFor(key).replace(primary, fallback);
    await fs.writeFile(stale, JSON.stringify({ pid: 4242, purpose: 'flash', since: Date.now() }));

    const lock = await locks.acquire(key, 'flash');

    expect(os.path.dirname(lock.path)).toBe(fallback);
    expect(during.filter((name) => name.endsWith('.break'))).toHaveLength(1);
    expect(await fs.readdir(primary)).toEqual([]);
    expect(warn).toHaveBeenCalledWith('port lock directory is not usable', expect.anything());
  });

  it('holds nothing, with a warning, when no directory is left', async () => {
    const primary = await makeDir();
    const warn = vi.fn();
    const locks = makeLocks(primary, {
      logger: { ...silentLogger(), warn, child: () => silentLogger() } as never,
    });
    readOnly(primary);
    const lock = await locks.acquire(key, 'flash');
    expect(lock.path).toBe('');
    expect(warn).toHaveBeenCalledWith('port lock directory is not usable', expect.anything());
  });
});

describe('releasing a lock', () => {
  const key = 'dev:ttyusb0';

  it('removes nothing when its file has gone, as one may be on its way', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir);
    const lock = await locks.acquire(key, 'flash');
    await fs.rm(lock.path);
    const remove = vi.spyOn(fs, 'rm');
    await lock.release();
    expect(remove.mock.calls.map(([file]) => file)).not.toContain(lock.path);
  });

  it('waits for the breaker, so a create in progress is not removed', async () => {
    const locks = makeLocks(await makeDir(), { isAlive: () => true });
    const lock = await locks.acquire(key, 'flash');
    const breaker = `${lock.path}.break`;
    await fs.writeFile(breaker, JSON.stringify({ pid: 4242, purpose: 'probe', since: Date.now() }));
    const freed = setTimeout(() => void fs.rm(breaker), 150);
    const started = Date.now();
    await lock.release();
    clearTimeout(freed);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    await expect(fs.stat(lock.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never fails, and still removes its own lock, if the breaker is stuck', async () => {
    const warn = vi.fn();
    const locks = makeLocks(await makeDir(), {
      isAlive: () => true,
      logger: { ...silentLogger(), warn, child: () => silentLogger() } as never,
    });
    const lock = await locks.acquire(key, 'flash');
    await fs.writeFile(
      `${lock.path}.break`,
      JSON.stringify({ pid: 4242, purpose: 'probe', since: Date.now() }),
    );
    await expect(lock.release()).resolves.toBeUndefined();
    await expect(fs.stat(lock.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(warn).toHaveBeenCalledWith(
      'releasing a port lock without its breaker',
      expect.anything(),
    );
  });
});

describe('files left aside by a process that died', () => {
  const key = 'dev:ttyusb0';

  it('are swept when their pid is dead, and kept while it is alive', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir, { isAlive: (pid) => pid === 5150, host: 'here' });
    const orphan = asideFor(locks.pathFor(key), 'here', 4242);
    const working = asideFor(locks.pathFor(key), 'here', 5150);
    const otherPort = asideFor(locks.pathFor('dev:ttyusb1'), 'here', 4242);
    await Promise.all([orphan, working, otherPort].map((file) => fs.writeFile(file, '{}')));

    await locks.acquire(key, 'flash');

    const names = await fs.readdir(dir);
    expect(names).not.toContain(path.basename(orphan));
    expect(names).toContain(path.basename(working));
    expect(names).toContain(path.basename(otherPort));
  });

  it('are kept when they came from another host, until they age out', async () => {
    const dir = await makeDir();
    const locks = makeLocks(dir, { isAlive: () => false, host: 'here' });
    const recent = asideFor(locks.pathFor(key), 'elsewhere', 4242);
    const old = asideFor(locks.pathFor(key), 'elsewhere', 4243);
    await Promise.all([recent, old].map((file) => fs.writeFile(file, '{}')));
    const realStat = fs.stat;
    vi.spyOn(fs, 'stat').mockImplementation(async (file, ...rest) => {
      const stat = await realStat(file, ...(rest as []));
      return file === old ? { ...stat, ctimeMs: Date.now() - 60_000 } : stat;
    });

    await locks.acquire(key, 'flash');

    const names = await fs.readdir(dir);
    expect(names).toContain(path.basename(recent));
    expect(names).not.toContain(path.basename(old));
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
