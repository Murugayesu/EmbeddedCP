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
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import { EmbeddedError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { OsInfo } from '../os/platform.js';
import { lockDir } from '../os/platform.js';
import type { LockHolder, PortPurpose } from './types.js';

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
  private readonly dir: string;
  private readonly pid: number;
  private readonly host: string;
  private readonly isAlive: (pid: number) => boolean;
  private readonly now: () => number;
  private readonly held = new Map<string, HeldPortLock>();

  constructor(private readonly options: PortLockOptions) {
    this.dir = options.dir ?? lockDir(options.os);
    this.pid = options.pid ?? process.pid;
    this.host = options.host ?? os.hostname();
    this.isAlive = options.isAlive ?? pidIsAlive;
    this.now = options.now ?? Date.now;
  }

  pathFor(key: string): string {
    // A port key can carry a colon (`dev:usbmodem1`), which is not a legal
    // filename character on Windows.
    const safe = key.replace(/[^a-z0-9._-]/gi, '_');
    return this.options.os.path.join(this.dir, `${safe}.lock`);
  }

  async acquire(key: string, purpose: PortPurpose): Promise<HeldPortLock> {
    const path = this.pathFor(key);
    await fs.mkdir(this.dir, { recursive: true });
    const holder: LockHolder = { pid: this.pid, purpose, since: this.now(), host: this.host };

    // Two passes at most: create, and if something is already there, decide
    // whether it is stale, break it, and create once more.
    for (let attempt = 0; attempt < 2; attempt++) {
      const created = await this.tryCreate(path, holder);
      if (created) {
        const lock: HeldPortLock = { key, path, holder, release: () => this.release(key) };
        this.held.set(key, lock);
        return lock;
      }
      const existing = await this.inspect(key);
      if (existing && !existing.stale) throw externalBusy(key, existing.holder);
      this.options.logger.debug('breaking a stale port lock', {
        key,
        pid: existing?.holder.pid,
      });
      await fs.rm(path, { force: true });
    }

    throw new EmbeddedError('PORT_BUSY_EXTERNAL', `Could not take the lock on ${key}.`, {
      hint: 'Another process took it in the moment between checking and creating.',
      remediation: ['Try again in a second.'],
      details: { key, path },
      retryable: true,
    });
  }

  /** What the lock file says, and whether the process that wrote it still exists. */
  async inspect(key: string): Promise<LockInspection | undefined> {
    const path = this.pathFor(key);
    let raw: string;
    try {
      raw = await fs.readFile(path, 'utf8');
    } catch {
      return undefined;
    }
    const holder = parseHolder(raw);
    // An unreadable or truncated file is a crash artefact, so it is stale by
    // definition: nothing can be learned from it and nobody can be blocked by it.
    if (!holder) {
      return { holder: { pid: 0, purpose: 'probe', since: 0 }, path, stale: true };
    }
    // Our own pid in the file means a previous run of this process left it
    // behind; the in-process coordinator already serialises everything here.
    const stale = holder.pid === this.pid || !this.isAlive(holder.pid);
    return { holder, path, stale };
  }

  async release(key: string): Promise<void> {
    const lock = this.held.get(key);
    this.held.delete(key);
    if (!lock) return;
    const current = await this.inspect(key);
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

  private async tryCreate(path: string, holder: LockHolder): Promise<boolean> {
    try {
      // 'wx' fails when the file exists, which is what makes this a lock rather
      // than a last-writer-wins note.
      const handle = await fs.open(path, 'wx');
      try {
        await handle.writeFile(JSON.stringify(holder), 'utf8');
      } finally {
        await handle.close();
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw new EmbeddedError(
        'INTERNAL',
        `Could not write the port lock at ${path}: ${(err as Error).message}`,
        {
          remediation: ['Set EMBEDDED_MCP_LOCK_DIR to a directory this user can write to.'],
          details: { path },
          cause: err,
        },
      );
    }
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
