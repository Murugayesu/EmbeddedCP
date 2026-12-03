/**
 * Advisory port locks that survive across processes.
 *
 * A user commonly has two MCP hosts running — an editor and a CLI agent — each
 * with its own copy of this server and its own in-process coordinator. Neither
 * can see the other's sessions, so the only shared ground is the filesystem.
 *
 * The locks are advisory and deliberately breakable. A crashed host leaves its
 * file behind, and a board that can never be flashed again until someone finds
 * and deletes a file in a temp directory is a worse failure than the collision
 * the lock was preventing. So a lock whose process is gone is treated as stale
 * and taken over, and only a lock held by a live process blocks.
 *
 * Taking one over is a sequence of file operations, and two processes doing it at
 * once could each end up believing they own the port. So everything from creating a
 * lock to breaking one happens under a short-lived `.break` file for that port, which
 * also stops a lock being read as empty while its owner is still writing it. Releasing
 * takes it too, so a release cannot remove a lock created a moment earlier.
 *
 * The breaker has one window of its own. Sweeping an abandoned breaker moves it aside
 * without a breaker to protect that step, so two processes could both create one after
 * it. That needs a holder stuck for over 15 seconds with a live pid, or a dead one,
 * inside an operation that takes milliseconds, and rename-aside still reports it.
 *
 * Being advisory also decides what happens when the filesystem refuses. A
 * read-only root, a full disk or a directory owned by another user must not stop
 * a flash, because the kernel still gives a serial port to one opener at a time.
 * So a lock that cannot be written falls back to a private directory, then to
 * holding nothing, with a warning.
 *
 * The default directory is per user (see `lockDir`) and is trusted only if it is a
 * real directory this user owns that nobody else can write to. A shared directory
 * would let another local user plant a lock naming a live pid and block a port for
 * ever, or pre-create the directory and push everyone else off it. The trade-off is
 * that two users on one machine do not see each other's locks; the kernel's
 * exclusive open still protects the device. A directory someone else made is
 * refused, never repaired: only what this process just created is ours to chmod.
 *
 * A lock file's owner is read from the filesystem, never from its contents, which
 * its writer controls. A lock owned by another uid is advisory and counts as stale,
 * also in a directory chosen with `EMBEDDED_MCP_LOCK_DIR` and shared on purpose:
 * there the person owns the permissions, but a lock only its own user can honestly
 * claim is not allowed to block this one.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { EmbeddedError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { OsInfo } from '../os/platform.js';
import { lockDir, lockDirOverride } from '../os/platform.js';
import { resolvedPortKey } from '../os/port-identity.js';
import type { LockHolder, PortPurpose } from './types.js';

/** Private: nobody else has any business in a directory that decides who holds a port. */
const PRIVATE_DIR_MODE = 0o700;
/** Readable by other users, who must be able to see who holds a port. */
const LOCK_FILE_MODE = 0o644;
/** A real lock is under 200 bytes; anything past this is not one and is not read. */
const MAX_LOCK_BYTES = 4096;
/** Filesystems cap a name at 255 bytes, and a by-id link can come close alone. */
const MAX_FILE_STEM = 200;
/** How far apart two clocks may disagree before a lock counts as from an older boot. */
const BOOT_SLACK_MS = 60_000;
const BREAKER_SUFFIX = '.break';
const ASIDE_SUFFIX = '.stale';
/** A breaker covers a handful of file operations, so this is a long wait for one. */
const MAX_BREAKER_WAIT_MS = 3000;
const BREAKER_POLL_MS = 15;
/** Older than this, its pid has been reused or its holder is hung. */
const MAX_BREAKER_AGE_MS = 15_000;

interface Breaker {
  release(): Promise<unknown>;
}

const NO_BREAKER: Breaker = { release: async () => undefined };

/** A name for a file moved out of the way, saying which process on which host did it. */
export function asideFor(path: string, host: string, pid: number): string {
  return `${path}.${hostTag(host)}.${pid}.${randomBytes(4).toString('hex')}${ASIDE_SUFFIX}`;
}

/** A hash because a host name can hold the dots these file names are split on. */
function hostTag(host: string): string {
  return createHash('sha256').update(host).digest('hex').slice(0, 8);
}

/** The moments a process can stall inside a break, so tests can line up a collision. */
export type LockPause = 'judged' | 'moved';

export interface PortLockOptions {
  os: OsInfo;
  logger: Logger;
  /** Overrides `lockDir(os)`; used by tests to keep locks out of the shared directory. */
  dir?: string;
  pid?: number;
  host?: string;
  /** Injected so a dead holder can be simulated without killing a real process. */
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  /** Replaced in tests to simulate a directory owned by another user without chown. */
  lstat?: (path: string) => Promise<DirStat>;
  /** When this machine booted, in the same clock as `now`. */
  bootedAt?: () => number;
  /** Awaited inside a break. For tests that need two real processes to collide there. */
  pauseAt?: (point: LockPause) => Promise<void>;
  /** Follows a port symlink to its device. Replaced in tests of Linux on other hosts. */
  realpath?: (path: string) => Promise<string>;
}

export type DirStat = Pick<Stats, 'uid' | 'mode' | 'isDirectory' | 'isSymbolicLink'>;

export interface HeldPortLock {
  key: string;
  path: string;
  holder: LockHolder;
  release(): Promise<void>;
}

export interface LockInspection {
  holder: LockHolder;
  path: string;
  /** True when the recorded process is gone, so the lock may be broken. */
  stale: boolean;
}

export class PortLockFiles {
  /** Directories to try, most shared first. Only the one at dirIndex is in use. */
  private readonly dirs: readonly string[];
  private dirIndex = 0;
  /** Directories whose ownership and mode are verified: the ones this module picked itself. */
  private readonly managed = new Set<string>();
  private readonly lstat: (path: string) => Promise<DirStat>;
  private readonly pid: number;
  private readonly host: string;
  private readonly isAlive: (pid: number) => boolean;
  private readonly now: () => number;
  private readonly bootedAt: () => number;
  private readonly realpath: (path: string) => Promise<string>;
  /** By canonical key, so an alias finds the lock its device already has. */
  private readonly held = new Map<string, HeldPortLock>();

  constructor(private readonly options: PortLockOptions) {
    const { os: info } = options;
    const dir = options.dir ?? lockDir(info);
    // The server passes the resolved default as `dir`, so equality with
    // `lockDir` is the only way to tell it from a directory the person chose.
    const chosen = lockDirOverride(info) !== undefined || dir !== lockDir(info);
    const checked = info.platform !== 'win32';
    // Only the fallback when the primary is refused: a server started by an MCP
    // host has no XDG_RUNTIME_DIR, so it cannot be the primary without splitting
    // the locks between hosts.
    const runtime = info.env.XDG_RUNTIME_DIR;
    const fallback = runtime ? info.path.join(runtime, 'embedded-mcp', 'locks') : undefined;
    this.dirs = [dir, ...(fallback ? [fallback] : [])].filter((d, i, all) => all.indexOf(d) === i);
    if (checked) {
      if (!chosen) this.managed.add(dir);
      if (fallback) this.managed.add(fallback);
    }
    this.lstat = options.lstat ?? fs.lstat;
    this.pid = options.pid ?? process.pid;
    this.host = options.host ?? os.hostname();
    this.isAlive = options.isAlive ?? pidIsAlive;
    this.now = options.now ?? Date.now;
    this.bootedAt = options.bootedAt ?? (() => Date.now() - os.uptime() * 1000);
    this.realpath = options.realpath ?? fs.realpath;
  }

  pathFor(key: string): string {
    return this.pathForIn(this.dirs[this.dirIndex] ?? '', key);
  }

  private pathForIn(dir: string, key: string): string {
    // A port key can carry a colon (`dev:usbmodem1`), which is not a legal
    // filename character on Windows. The prefix matters as much: `com7` is a
    // reserved device name there, and Windows before 11 keeps treating it as the
    // device even with an extension, so `com7.lock` would write the lock's JSON
    // to the real port rather than to a file.
    const safe = `port-${key.replace(/[^a-z0-9._-]/gi, '_')}`;
    const stem =
      safe.length <= MAX_FILE_STEM
        ? safe
        : `${safe.slice(0, MAX_FILE_STEM - 17)}-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
    return this.options.os.path.join(dir, `${stem}.lock`);
  }

  async acquire(key: string, purpose: PortPurpose): Promise<HeldPortLock> {
    const canonical = await this.canonical(key);
    // Keys differ but the device does not, so the coordinator passed both. The
    // file would be read as this process's own leftover and be broken, so the
    // check has to happen before the filesystem is touched.
    const sibling = this.held.get(canonical);
    if (sibling && sibling.key !== key) throw externalBusy(key, sibling.holder);

    const holder: LockHolder = { pid: this.pid, purpose, since: this.now(), host: this.host };

    const breaker = await this.breakerInUsableDir(key, canonical);
    if (!breaker) return this.holdWithoutFile(key, canonical, holder);
    try {
      await this.sweepAsides(canonical);
      return await this.placeOrBreak(key, canonical, holder);
    } finally {
      await breaker.release();
    }
  }

  /**
   * Two passes at most: create, and if something is already there, decide whether
   * it is stale, break it, and create once more. Runs under the breaker, so nothing
   * can be created between deciding and acting. A lock that is still being written
   * looks empty, and an empty file reads as stale, so reading one here would break a
   * live lock if creators were not held back as well.
   */
  private async placeOrBreak(
    key: string,
    canonical: string,
    holder: LockHolder,
  ): Promise<HeldPortLock> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const placed = await this.place(canonical, holder);
      if (placed === 'unwritable') return this.holdWithoutFile(key, canonical, holder);
      if (placed === 'created') return this.remember(key, canonical, holder);

      const existing = await this.inspect(canonical);
      if (!existing) continue;
      if (!existing.stale) throw externalBusy(key, existing.holder);
      this.options.logger.debug('breaking a stale port lock', {
        key,
        pid: existing.holder.pid,
      });
      await this.options.pauseAt?.('judged');
      const path = this.pathFor(canonical);
      if (await this.breakStale(path, existing.holder)) continue;
      // Another user's file in a sticky directory. Its owner is gone, so there
      // is nobody to collide with, and refusing would strand the board.
      this.options.logger.warn('a stale port lock cannot be removed', { key, path });
      return this.holdWithoutFile(key, canonical, holder);
    }
    throw lockContended(key, this.pathFor(canonical));
  }

  /** What the lock file says, and whether the process that wrote it still exists. */
  async inspect(key: string): Promise<LockInspection | undefined> {
    const path = this.pathFor(await this.canonical(key));
    const raw = await readLockFile(path);
    if (raw === undefined) return undefined;
    const holder = raw === null ? undefined : parseHolder(raw.text);
    // An unreadable or truncated file is a crash artefact, so it is stale by
    // definition: nothing can be learned from it and nobody can be blocked by it.
    if (!holder) {
      return { holder: { pid: 0, purpose: 'probe', since: 0 }, path, stale: true };
    }
    // Our own pid in the file means a previous run of this process left it
    // behind; the in-process coordinator already serialises everything here. The
    // host is compared because in a container every server can have the same pid.
    const owner = this.options.os.platform === 'win32' ? undefined : this.options.os.uid;
    if (raw !== null && owner !== undefined && raw.uid !== owner)
      return { holder, path, stale: true };
    const mine = holder.pid === this.pid && (holder.host ?? this.host) === this.host;
    const stale = mine || this.predatesBoot(holder) || !this.isAlive(holder.pid);
    return { holder, path, stale };
  }

  /**
   * `/tmp` can outlive a reboot, and on a small board the same services start in
   * the same order, so a dead holder's pid is often alive again as something
   * unrelated. A lock older than the boot cannot have a living holder, whatever
   * its pid now names.
   */
  private predatesBoot(holder: LockHolder): boolean {
    return holder.since > 0 && holder.since < this.bootedAt() - BOOT_SLACK_MS;
  }

  async release(key: string): Promise<void> {
    const canonical = this.canonicalHeld(key);
    const lock = this.held.get(canonical);
    this.held.delete(canonical);
    if (!lock || lock.path === '') return;
    const breaker = await this.takeBreaker(key, lock.path).catch((err: unknown) => {
      // Releasing must never fail, and the check below still protects another owner.
      this.options.logger.warn('releasing a port lock without its breaker', {
        key,
        error: err instanceof Error ? err.message : String(err),
      });
      return NO_BREAKER;
    });
    try {
      const current = await this.inspect(canonical);
      // Nothing there means nothing to do. Only remove a file that is still ours: if
      // ours was broken as stale and another process wrote its own, deleting it would
      // strand that process.
      if (current?.holder.pid !== lock.holder.pid) return;
      if (current.holder.since !== lock.holder.since) return;
      await fs.rm(lock.path, { force: true }).catch((err: unknown) => {
        this.options.logger.debug('removing a port lock failed', {
          key,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } finally {
      await breaker.release();
    }
  }

  async releaseAll(): Promise<void> {
    await Promise.all([...this.held.keys()].map((key) => this.release(key)));
  }

  /** The key a device is locked under, whichever spelling asked for it. */
  private canonical(key: string): Promise<string> {
    if (!key.startsWith('/dev/')) return Promise.resolve(key);
    return resolvedPortKey(key, { os: this.options.os, fs: { realpath: this.realpath } });
  }

  /**
   * Holds off every other creator and breaker of this port while one of them works.
   *
   * Moving a file aside only narrows the race on its own: a third process can create
   * the lock in the gap, which leaves no way to put the original back, and its owner
   * would carry on believing it held the port. This file closes the gap. It is held
   * for the few file operations of one acquire, so it is only waited on briefly.
   *
   * The deadline is checked first, so a wrong `isAlive` cannot sweep live breakers for
   * ever. Throws when the file cannot be written, which is how a directory is refused.
   */
  private async takeBreaker(key: string, lockPath: string): Promise<Breaker> {
    const path = `${lockPath}${BREAKER_SUFFIX}`;
    const stamp: LockHolder = {
      pid: this.pid,
      purpose: 'probe',
      since: this.now(),
      host: this.host,
    };
    const deadline = Date.now() + MAX_BREAKER_WAIT_MS;
    for (;;) {
      if (Date.now() >= deadline) throw lockContended(key, path);
      if (await createExclusive(path, stamp)) {
        return { release: () => fs.rm(path, { force: true }).catch(() => undefined) };
      }
      const abandoned = await this.abandonedBreaker(path);
      if (abandoned) {
        if (await this.breakStale(path, abandoned)) continue;
        // Another user's, in a directory they chose to share. A lock here is advisory,
        // so that must not stand between this person and their board.
        this.options.logger.warn('a port lock breaker cannot be removed', { key, path });
        return NO_BREAKER;
      }
      await delay(BREAKER_POLL_MS);
    }
  }

  /**
   * What is left of a breaker whose holder is gone, or undefined while it may still
   * be in use. Unreadable does not mean abandoned here, unlike a lock: a breaker is
   * empty for a moment after it is created, so only age can condemn an empty one. A
   * breaker from another host has a pid that means nothing here, so the same applies.
   */
  private async abandonedBreaker(path: string): Promise<LockHolder | undefined> {
    const raw = await readLockFile(path);
    if (raw === undefined) return undefined;
    const unreadable: LockHolder = { pid: 0, purpose: 'probe', since: 0 };
    if (raw === null) return unreadable;
    const holder = parseHolder(raw.text);
    const owner = this.options.os.platform === 'win32' ? undefined : this.options.os.uid;
    if (owner !== undefined && raw.uid !== owner) return holder ?? unreadable;
    const local = holder && (holder.host ?? this.host) === this.host;
    if (holder && local && !this.isAlive(holder.pid)) return holder;
    if (holder && this.now() - holder.since <= MAX_BREAKER_AGE_MS) return undefined;
    return (await this.isAgedOut(path, raw.mtimeMs)) ? (holder ?? unreadable) : undefined;
  }

  /**
   * Whether a file is old by this machine's clock and by the filesystem's own. On a
   * network volume the two can disagree by more than the limit, and a fresh file must
   * not be condemned because either clock is wrong, so both have to agree.
   */
  private async isAgedOut(path: string, changedAtMs: number): Promise<boolean> {
    if (Date.now() - changedAtMs <= MAX_BREAKER_AGE_MS) return false;
    const probe = `${path}.${this.pid}.${randomBytes(4).toString('hex')}.clock`;
    try {
      await fs.writeFile(probe, '', { flag: 'wx' });
      const { mtimeMs } = await fs.stat(probe);
      return mtimeMs - changedAtMs > MAX_BREAKER_AGE_MS;
    } catch {
      return false;
    } finally {
      await fs.rm(probe, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Clears what a process left when it died between moving a file aside and removing
   * it. A pid from another host means nothing here, so such a file can only age out,
   * and by `ctime`, because `rename` keeps the `mtime` the file already had.
   */
  private async sweepAsides(canonical: string): Promise<void> {
    const { path } = this.options.os;
    const lock = this.pathFor(canonical);
    const folder = path.dirname(lock);
    const prefix = `${path.basename(lock)}.`;
    const names = await fs.readdir(folder).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith(ASIDE_SUFFIX)) continue;
      const [tag, pidText] = name.split('.').slice(-4, -2);
      const file = path.join(folder, name);
      const pid = Number(pidText);
      const mine = tag === hostTag(this.host);
      const gone = mine
        ? Number.isInteger(pid) && pid > 0 && pid !== this.pid && !this.isAlive(pid)
        : await fs.stat(file).then(
            ({ ctimeMs }) => this.isAgedOut(file, ctimeMs),
            () => false,
          );
      if (gone) await fs.rm(file, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Removes the file judged stale, and only that file. The breaker stops any process
   * that takes it, so a different file here means something got past it, such as an
   * older copy of this server. Moving aside first is atomic, so what was taken can be
   * looked at while nothing else can reach it, and put back if it is not what was
   * judged. Resolves false when the file cannot be moved.
   */
  private async breakStale(path: string, judged: LockHolder): Promise<boolean> {
    const aside = asideFor(path, this.host, this.pid);
    try {
      await fs.rename(path, aside);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    await this.options.pauseAt?.('moved');
    const moved = await readLockFile(aside);
    const holder = moved ? parseHolder(moved.text) : undefined;
    const same = holder
      ? holder.pid === judged.pid && holder.since === judged.since
      : judged.pid === 0;
    if (same) {
      await fs.rm(aside, { force: true }).catch(() => undefined);
      return true;
    }
    this.options.logger.warn('a port lock was replaced while it was being broken', {
      path,
      pid: holder?.pid,
    });
    await this.putBack(aside, path);
    return true;
  }

  /**
   * `link` first, because unlike `rename` it cannot overwrite a file that arrived in
   * the meantime. Some volumes have no hard links (exFAT, FAT, some SMB and 9p mounts),
   * and there `rename` is the only way back. The aside file is removed only once the
   * lock exists at its real path, or a live lock would be lost.
   */
  private async putBack(aside: string, path: string): Promise<void> {
    try {
      await fs.link(aside, path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        await fs.rename(aside, path).catch((failure: unknown) => {
          this.options.logger.warn('a displaced port lock could not be put back', {
            path,
            aside,
            error: failure instanceof Error ? failure.message : String(failure),
          });
        });
        return;
      }
      this.options.logger.warn('a port lock was displaced and its place was taken', { path });
    }
    await fs.rm(aside, { force: true }).catch(() => undefined);
  }

  /** A link may no longer resolve by release time, so the held entry is what counts. */
  private canonicalHeld(key: string): string {
    if (this.held.has(key)) return key;
    for (const [canonical, lock] of this.held) {
      if (lock.key === key) return canonical;
    }
    return key;
  }

  private remember(key: string, canonical: string, holder: LockHolder): HeldPortLock {
    const path = this.pathFor(canonical);
    const lock: HeldPortLock = { key, path, holder, release: () => this.release(canonical) };
    this.held.set(canonical, lock);
    return lock;
  }

  /** Still recorded, so a second spelling within this process is refused. */
  private holdWithoutFile(key: string, canonical: string, holder: LockHolder): HeldPortLock {
    const lock: HeldPortLock = { key, path: '', holder, release: () => this.release(canonical) };
    this.held.set(canonical, lock);
    return lock;
  }

  /** Tries the current directory, then each fallback, and stays on the first that works. */
  /**
   * Picks the directory and takes the breaker in it, in that order, so a directory
   * that is refused never gets a breaker and a fallback never goes without one. An
   * unusable directory is only found by writing to it: `mkdir` succeeds on a read-only
   * volume where the directory already exists. Undefined means no directory is left.
   */
  private async breakerInUsableDir(key: string, canonical: string): Promise<Breaker | undefined> {
    while (this.dirIndex < this.dirs.length) {
      const idx = this.dirIndex;
      const dir = this.dirs[idx] ?? '';
      try {
        await this.prepareDir(dir);
        return await this.takeBreaker(key, this.pathForIn(dir, canonical));
      } catch (err) {
        if (err instanceof LockContended) throw err;
        this.options.logger.warn('port lock directory is not usable', {
          dir,
          error: err instanceof Error ? err.message : String(err),
        });
        if (this.dirIndex === idx) {
          if (idx + 1 >= this.dirs.length) return undefined;
          this.dirIndex = idx + 1;
        }
      }
    }
    return undefined;
  }

  /** The directory was chosen before the breaker was taken, so a failure here is final. */
  private async place(
    canonical: string,
    holder: LockHolder,
  ): Promise<'created' | 'exists' | 'unwritable'> {
    try {
      return (await createExclusive(this.pathFor(canonical), holder)) ? 'created' : 'exists';
    } catch (err) {
      this.options.logger.warn('port lock cannot be written', {
        dir: this.dirs[this.dirIndex],
        error: err instanceof Error ? err.message : String(err),
      });
      return 'unwritable';
    }
  }

  private async prepareDir(dir: string): Promise<void> {
    if (!this.managed.has(dir)) {
      await fs.mkdir(dir, { recursive: true });
      return;
    }
    const { path } = this.options.os;
    const base = path.dirname(dir);
    // Only these two components are checked. Their parent may legitimately be a
    // link (`/tmp` is one on macOS) or belong to someone else. mkdir comes before
    // lstat so that nothing is ever chmod'd: what exists is judged as it stands.
    await this.makePrivate(base, true);
    await this.verifyPrivate(base);
    await this.makePrivate(dir, false);
    await this.verifyPrivate(dir);
  }

  private async makePrivate(dir: string, withParents: boolean): Promise<void> {
    try {
      await fs.mkdir(dir, { mode: PRIVATE_DIR_MODE });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return;
      if (code !== 'ENOENT' || !withParents) throw err;
      await fs.mkdir(dir, { mode: PRIVATE_DIR_MODE, recursive: true });
    }
  }

  private async verifyPrivate(dir: string): Promise<void> {
    const stat = await this.lstat(dir);
    const refuse = (why: string): never => {
      throw new EmbeddedError('PORT_BUSY_EXTERNAL', `Lock directory ${dir} ${why}.`, {
        hint: 'Another user may have created it first.',
        remediation: [
          `Remove ${dir} if it is a leftover, or set EMBEDDED_MCP_LOCK_DIR to a directory you own.`,
        ],
        details: { dir },
      });
    };
    if (stat.isSymbolicLink() || !stat.isDirectory()) refuse('is a link or not a directory');
    const uid = this.options.os.uid;
    if (uid !== undefined && stat.uid !== uid) refuse('is owned by another user');
    if ((stat.mode & 0o022) !== 0) refuse('can be written by other users');
  }
}

/**
 * 'wx' fails when the file exists, which is what makes this a lock rather than a
 * last-writer-wins note. It also refuses a symlink planted at this name in a
 * shared directory, because O_EXCL does not follow one.
 */
/** Its own class because a refused directory is an EmbeddedError too, and is handled apart. */
class LockContended extends EmbeddedError {}

function lockContended(key: string, path: string): LockContended {
  return new LockContended('PORT_BUSY_EXTERNAL', `Could not take the lock on ${key}.`, {
    hint: 'Another process took it in the moment between checking and creating.',
    remediation: ['Try again in a second.'],
    details: { key, path },
    retryable: true,
  });
}

async function createExclusive(path: string, holder: LockHolder): Promise<boolean> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(path, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    await handle.chmod(LOCK_FILE_MODE).catch(() => undefined);
    await handle.writeFile(JSON.stringify(holder), 'utf8');
  } finally {
    await handle.close();
  }
  return true;
}

/**
 * The file's text and owner; `null` when something is there that cannot be read as
 * a lock; `undefined` when nothing is. The open refuses a symlink and never blocks
 * (O_NOFOLLOW, O_NONBLOCK), so a FIFO or a link to `/dev/zero` planted by another
 * user cannot hang or exhaust the server; the type is then checked on the handle,
 * not the path, and at most `MAX_LOCK_BYTES` are read. Both constants are absent
 * on Windows, which has no such links to plant.
 */
async function readLockFile(
  path: string,
): Promise<{ text: string; uid: number; mtimeMs: number } | null | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    if (!(await fs.lstat(path)).isFile()) return null;
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
    handle = await fs.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const buffer = Buffer.alloc(MAX_LOCK_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_LOCK_BYTES, 0);
    return {
      text: buffer.subarray(0, bytesRead).toString('utf8'),
      uid: stat.uid,
      mtimeMs: stat.mtimeMs,
    };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function externalBusy(key: string, holder: LockHolder): EmbeddedError {
  const where = holder.host ? ` on ${holder.host}` : '';
  return new EmbeddedError(
    'PORT_BUSY_EXTERNAL',
    `${key} is held by another process (pid ${holder.pid}${where}) doing a ${holder.purpose}.`,
    {
      hint: 'Another MCP host or serial monitor is using this board.',
      remediation: [
        'Wait for that operation to finish, then try again.',
        `Stop process ${holder.pid} if it is a leftover monitor you no longer need.`,
      ],
      details: { key, holder: { ...holder } },
      retryable: true,
    },
  );
}

function parseHolder(raw: string): LockHolder | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    const pid = record.pid;
    const purpose = record.purpose;
    if (typeof pid !== 'number' || typeof purpose !== 'string') return undefined;
    const holder: LockHolder = {
      pid,
      purpose: purpose as PortPurpose,
      since: typeof record.since === 'number' ? record.since : 0,
    };
    if (typeof record.host === 'string') holder.host = record.host;
    return holder;
  } catch {
    return undefined;
  }
}

/**
 * Whether a process id still names a running process.
 *
 * Signal 0 performs the permission and existence checks without delivering
 * anything. EPERM means the process exists but belongs to another user, which
 * for this purpose is still "alive".
 */
export function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
