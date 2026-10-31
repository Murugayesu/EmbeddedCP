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
 * Being advisory also decides what happens when the filesystem refuses. A
 * read-only root, a full disk or a directory owned by another user must not stop
 * a flash, because the kernel still gives a serial port to one opener at a time.
 * So a lock that cannot be written falls back to a private directory, then to
 * holding nothing, with a warning. On Linux the default directory is under the
 * shared `/tmp`, which is why it is made world-writable and sticky: otherwise the
 * first user to run this server locks every other user out of the lock directory.
 * Sticky means nobody can delete another user's lock, so a stale one that cannot
 * be removed is stepped over rather than obeyed for ever.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import { EmbeddedError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { OsInfo } from '../os/platform.js';
import { lockDir } from '../os/platform.js';
import { resolvedPortKey } from '../os/port-identity.js';
import type { LockHolder, PortPurpose } from './types.js';

/** Sticky and world-writable, like `/tmp` itself. */
const SHARED_DIR_MODE = 0o1777;
/** Readable by other users, who must be able to see who holds a port. */
const LOCK_FILE_MODE = 0o644;
/** Filesystems cap a name at 255 bytes, and a by-id link can come close alone. */
const MAX_FILE_STEM = 200;
/** How far apart two clocks may disagree before a lock counts as from an older boot. */
const BOOT_SLACK_MS = 60_000;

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
  /** When this machine booted, in the same clock as `now`. */
  bootedAt?: () => number;
  /** Follows a port symlink to its device. Replaced in tests of Linux on other hosts. */
  realpath?: (path: string) => Promise<string>;
}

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
  /** Directories to try, most shared first. Only the head is ever in use. */
  private readonly dirs: string[];
  private readonly shareDir: boolean;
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
    this.shareDir = info.platform !== 'win32' && dir === lockDir(info);
    // A per-user runtime directory excludes nothing between users, but it still
    // protects two hosts of one user, which is the case this module exists for.
    const runtime = info.env.XDG_RUNTIME_DIR;
    this.dirs = runtime
      ? [dir, info.path.join(runtime, 'embedded-mcp', 'locks')].filter(
          (d, i, all) => all.indexOf(d) === i,
        )
      : [dir];
    this.pid = options.pid ?? process.pid;
    this.host = options.host ?? os.hostname();
    this.isAlive = options.isAlive ?? pidIsAlive;
    this.now = options.now ?? Date.now;
    this.bootedAt = options.bootedAt ?? (() => Date.now() - os.uptime() * 1000);
    this.realpath = options.realpath ?? fs.realpath;
  }

  pathFor(key: string): string {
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
    return this.options.os.path.join(this.dirs[0] ?? '', `${stem}.lock`);
  }

  async acquire(key: string, purpose: PortPurpose): Promise<HeldPortLock> {
    const canonical = await this.canonical(key);
    // Keys differ but the device does not, so the coordinator passed both. The
    // file would be read as this process's own leftover and be broken, so the
    // check has to happen before the filesystem is touched.
    const sibling = this.held.get(canonical);
    if (sibling && sibling.key !== key) throw externalBusy(key, sibling.holder);

    const holder: LockHolder = { pid: this.pid, purpose, since: this.now(), host: this.host };

    // Two passes at most: create, and if something is already there, decide
    // whether it is stale, break it, and create once more.
    for (let attempt = 0; attempt < 2; attempt++) {
      const placed = await this.place(canonical, holder);
      if (placed === 'unwritable') return this.holdWithoutFile(key, canonical, holder);
      if (placed === 'created') return this.remember(key, canonical, holder);

      const existing = await this.inspect(canonical);
      if (existing && !existing.stale) throw externalBusy(key, existing.holder);
      this.options.logger.debug('breaking a stale port lock', {
        key,
        pid: existing?.holder.pid,
      });
      const path = this.pathFor(canonical);
      const broken = await fs.rm(path, { force: true }).then(
        () => true,
        () => false,
      );
      if (broken) continue;
      // Another user's file in a sticky directory. Its owner is gone, so there
      // is nobody to collide with, and refusing would strand the board.
      this.options.logger.warn('a stale port lock cannot be removed', { key, path });
      return this.holdWithoutFile(key, canonical, holder);
    }

    throw new EmbeddedError('PORT_BUSY_EXTERNAL', `Could not take the lock on ${key}.`, {
      hint: 'Another process took it in the moment between checking and creating.',
      remediation: ['Try again in a second.'],
      details: { key, path: this.pathFor(canonical) },
      retryable: true,
    });
  }

  /** What the lock file says, and whether the process that wrote it still exists. */
  async inspect(key: string): Promise<LockInspection | undefined> {
    const path = this.pathFor(await this.canonical(key));
    const raw = await readLockFile(path);
    if (raw === undefined) return undefined;
    const holder = raw === null ? undefined : parseHolder(raw);
    // An unreadable or truncated file is a crash artefact, so it is stale by
    // definition: nothing can be learned from it and nobody can be blocked by it.
    if (!holder) {
      return { holder: { pid: 0, purpose: 'probe', since: 0 }, path, stale: true };
    }
    // Our own pid in the file means a previous run of this process left it
    // behind; the in-process coordinator already serialises everything here. The
    // host is compared because in a container every server can have the same pid.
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
    const current = await this.inspect(canonical);
    // Only remove a file that is still ours: if ours was broken as stale and
    // another process wrote its own, deleting it would strand that process.
    const ours =
      current === undefined ||
      (current.holder.pid === lock.holder.pid && current.holder.since === lock.holder.since);
    if (!ours) return;
    await fs.rm(lock.path, { force: true }).catch((err: unknown) => {
      this.options.logger.debug('removing a port lock failed', {
        key,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async releaseAll(): Promise<void> {
    await Promise.all([...this.held.keys()].map((key) => this.release(key)));
  }

  /** The key a device is locked under, whichever spelling asked for it. */
  private canonical(key: string): Promise<string> {
    if (!key.startsWith('/dev/')) return Promise.resolve(key);
    return resolvedPortKey(key, { os: this.options.os, fs: { realpath: this.realpath } });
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
  private async place(
    canonical: string,
    holder: LockHolder,
  ): Promise<'created' | 'exists' | 'unwritable'> {
    while (this.dirs.length > 0) {
      const dir = this.dirs[0] ?? '';
      try {
        await this.prepareDir(dir);
        return (await createExclusive(this.pathFor(canonical), holder)) ? 'created' : 'exists';
      } catch (err) {
        this.options.logger.warn('port lock directory is not usable', {
          dir,
          error: err instanceof Error ? err.message : String(err),
        });
        if (this.dirs.length === 1) return 'unwritable';
        this.dirs.shift();
      }
    }
    return 'unwritable';
  }

  private async prepareDir(dir: string): Promise<void> {
    const created = await fs.mkdir(dir, { recursive: true });
    if (created === undefined || !this.shareDir) return;
    // The mode given to mkdir is filtered through the umask, so only chmod can
    // set this. `created` is the topmost directory made, which under a umask of
    // 077 would otherwise be untraversable by anyone else. Only its creator may
    // chmod; a failure here means someone else set it up.
    const { path } = this.options.os;
    await fs.chmod(path.dirname(dir), 0o755).catch(() => undefined);
    await fs.chmod(dir, SHARED_DIR_MODE).catch(() => undefined);
  }
}

/**
 * 'wx' fails when the file exists, which is what makes this a lock rather than a
 * last-writer-wins note. It also refuses a symlink planted at this name in a
 * shared directory, because O_EXCL does not follow one.
 */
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
 * The file's text; `null` when something is there that cannot be read as a lock;
 * `undefined` when nothing is. Anything but a regular file is refused before it
 * is opened: in a shared directory another user could leave a FIFO here, which
 * would hang the read, or a link to `/dev/zero`, which would never end.
 */
async function readLockFile(path: string): Promise<string | null | undefined> {
  try {
    if (!(await fs.lstat(path)).isFile()) return null;
    return await fs.readFile(path, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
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
