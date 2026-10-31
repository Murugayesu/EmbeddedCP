/**
 * Who owns a port right now.
 *
 * A serial port admits one owner at a time, and the failure that causes is both
 * mundane and constant: an upload attempted while a monitor is open fails with a
 * message naming neither the monitor nor the port. Reporting that better is not
 * the fix. The fix is for the flash to take the port, suspend the monitor, and
 * put it back afterwards, which is what a lease does here.
 *
 * The queue is FIFO because the alternative — whoever asks at the right moment
 * wins — makes a monitor that is politely waiting lose to a flash retry loop
 * forever.
 */

import os from 'node:os';
import { EmbeddedError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { HostFs } from '../os/host-fs.js';
import { realHostFs } from '../os/host-fs.js';
import type { OsInfo } from '../os/platform.js';
import { resolvedPortKey } from '../os/port-identity.js';
import { portKey } from '../os/ports.js';
import type { SerialSessionManager } from '../serial/types.js';
import type { HeldPortLock, PortLockFiles } from './lockfile.js';
import type {
  AcquireOptions,
  Lease,
  LockHolder,
  PortCoordinator as PortCoordinatorApi,
  PortPurpose,
  PortStatus,
} from './types.js';

/** Long enough for a flash to finish, short enough that a wedged lease surfaces. */
const DEFAULT_ACQUIRE_TIMEOUT_MS = 120_000;

interface Waiter {
  purpose: PortPurpose;
  grant: () => void;
  fail: (err: EmbeddedError) => void;
  timer: NodeJS.Timeout;
}

interface KeyState {
  holder?: { purpose: PortPurpose; since: number };
  queue: Waiter[];
}

export interface PortCoordinatorDeps {
  logger: Logger;
  os: OsInfo;
  /** Absent in tests that only exercise mutual exclusion. */
  sessions?: SerialSessionManager;
  /** Absent when cross-process locking is not wanted. */
  locks?: PortLockFiles;
  /** Follows device symlinks, so `/dev/serial/by-id/...` and `/dev/ttyUSB0` share a lease. */
  fs?: Pick<HostFs, 'realpath'>;
  now?: () => number;
  pid?: number;
  host?: string;
}

export class PortCoordinator implements PortCoordinatorApi {
  private readonly keys = new Map<string, KeyState>();
  private readonly leases = new Set<Lease>();
  /** Last known holders in other processes, so `status()` can name them. */
  private readonly externals = new Map<string, LockHolder>();
  private resolving: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly pid: number;
  private readonly host: string;

  constructor(private readonly deps: PortCoordinatorDeps) {
    this.now = deps.now ?? Date.now;
    this.pid = deps.pid ?? process.pid;
    this.host = deps.host ?? os.hostname();
  }

  async acquire(port: string, purpose: PortPurpose, options: AcquireOptions = {}): Promise<Lease> {
    // A Nucleo's debug probe and its virtual COM port arrive on one USB
    // connection, so flashing through the probe disturbs the port; both keys
    // have to be held. Sorting them means two overlapping acquisitions can never
    // take the same pair in opposite orders and deadlock.
    const names = [port, ...(options.relatedKeys ?? [])];
    // Only a `/dev` path can be a link. Staying synchronous otherwise means a
    // caller joins the queue in the turn it asked, which is what keeps first come,
    // first served true for everything that does not need the filesystem.
    const resolved = names.some(isDevicePath)
      ? await this.resolveInOrder(names)
      : names.map((name) => portKey(name));
    const [primary = portKey(port), ...related] = resolved;
    const keys = [...new Set([primary, ...related])].sort();
    const deadline = this.now() + (options.timeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS);

    const taken: string[] = [];
    const locked: HeldPortLock[] = [];
    const suspended: string[] = [];

    try {
      for (const key of keys) {
        await this.take(key, purpose, deadline);
        taken.push(key);
      }
      for (const key of keys) {
        locked.push(await this.lockExternally(key, purpose));
      }
      if (options.suspendSessions ?? purpose === 'flash') {
        // Accumulated as they are suspended, not returned at the end: a failure
        // partway through must still resume the ones already set aside.
        await this.suspendSessionsOn(keys, suspended);
      }
    } catch (err) {
      await this.unwind(taken, locked, suspended);
      throw err;
    }

    const lease = this.makeLease(primary, keys, purpose, locked, suspended);
    this.leases.add(lease);
    return lease;
  }

  async withPort<T>(
    port: string,
    purpose: PortPurpose,
    fn: () => Promise<T>,
    options: AcquireOptions = {},
  ): Promise<T> {
    const lease = await this.acquire(port, purpose, options);
    try {
      return await fn();
    } finally {
      // A failed flash is exactly when a suspended monitor is most wanted, so
      // the release runs whether or not the guarded work threw.
      await lease.release();
    }
  }

  status(): PortStatus[] {
    const out: PortStatus[] = [];
    for (const [key, state] of this.keys) {
      const entry: PortStatus = { key, waiting: state.queue.length };
      if (state.holder) {
        entry.holder = {
          pid: this.pid,
          purpose: state.holder.purpose,
          since: state.holder.since,
          host: this.host,
        };
      }
      out.push(entry);
    }
    for (const [key, holder] of this.externals) {
      if (this.keys.has(key)) continue;
      out.push({ key, holder, waiting: 0, external: true });
    }
    return out;
  }

  async releaseAll(): Promise<void> {
    await Promise.all([...this.leases].map((lease) => lease.release()));
  }

  /**
   * Lookups finish in whatever order the filesystem likes, so they are chained:
   * otherwise a later caller could overtake an earlier one on the way to the queue.
   */
  private resolveInOrder(names: string[]): Promise<string[]> {
    const identity = { os: this.deps.os, fs: this.deps.fs ?? realHostFs };
    const run = this.resolving.then(() =>
      Promise.all(names.map((name) => resolvedPortKey(name, identity))),
    );
    this.resolving = run.then(() => undefined);
    return run;
  }

  private makeLease(
    primary: string,
    keys: string[],
    purpose: PortPurpose,
    locked: HeldPortLock[],
    suspended: string[],
  ): Lease {
    let released = false;
    const lease: Lease = {
      key: primary,
      purpose,
      suspendedSessions: [...suspended],
      release: async () => {
        if (released) return;
        released = true;
        this.leases.delete(lease);
        // Resume before letting go of anything: while the lease still stands,
        // nothing else can take the port out from under the reopening monitor.
        await this.resumeSessions(suspended);
        await this.unwind(keys, locked, []);
      },
    };
    return lease;
  }

  private async unwind(
    taken: string[],
    locked: HeldPortLock[],
    suspended: string[],
  ): Promise<void> {
    await this.resumeSessions(suspended);
    for (const lock of locked) {
      await lock.release().catch((err: unknown) => {
        this.deps.logger.warn('releasing a port lock file failed', {
          key: lock.key,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    for (const key of [...taken].reverse()) this.handOff(key);
  }

  private async suspendSessionsOn(keys: string[], into: string[]): Promise<void> {
    const sessions = this.deps.sessions;
    if (!sessions) return;
    for (const key of keys) {
      const info = sessions.findByPortKey(key);
      if (info?.state !== 'open') continue;
      await sessions.suspend(info.sessionId);
      into.push(info.sessionId);
    }
  }

  private async resumeSessions(sessionIds: string[]): Promise<void> {
    const sessions = this.deps.sessions;
    if (!sessions) return;
    for (const sessionId of sessionIds) {
      try {
        await sessions.resume(sessionId);
      } catch (err) {
        // A board that never came back must not turn a successful flash into a
        // failed tool call; the session records the error for the next read.
        this.deps.logger.warn('could not resume a suspended serial session', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async lockExternally(key: string, purpose: PortPurpose): Promise<HeldPortLock> {
    const locks = this.deps.locks;
    if (!locks) return { key, path: '', holder: noHolder(purpose), release: async () => {} };
    try {
      const lock = await locks.acquire(key, purpose);
      this.externals.delete(key);
      return lock;
    } catch (err) {
      if (err instanceof EmbeddedError && err.code === 'PORT_BUSY_EXTERNAL') {
        const holder = (err.details?.holder ?? undefined) as LockHolder | undefined;
        if (holder) this.externals.set(key, holder);
      }
      throw err;
    }
  }

  private take(key: string, purpose: PortPurpose, deadline: number): Promise<void> {
    const state = this.keys.get(key) ?? { queue: [] };
    this.keys.set(key, state);

    if (!state.holder) {
      state.holder = { purpose, since: this.now() };
      return Promise.resolve();
    }

    const remaining = deadline - this.now();
    if (remaining <= 0) return Promise.reject(this.busy(key, state));

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        purpose,
        grant: resolve,
        fail: reject,
        timer: setTimeout(() => {
          state.queue = state.queue.filter((w) => w !== waiter);
          reject(this.busy(key, state));
        }, remaining),
      };
      state.queue.push(waiter);
    });
  }

  /** Passes ownership straight to the next waiter so nobody can cut in between. */
  private handOff(key: string): void {
    const state = this.keys.get(key);
    if (!state) return;
    const next = state.queue.shift();
    if (!next) {
      state.holder = undefined;
      if (state.queue.length === 0) this.keys.delete(key);
      return;
    }
    clearTimeout(next.timer);
    state.holder = { purpose: next.purpose, since: this.now() };
    next.grant();
  }

  private busy(key: string, state: KeyState): EmbeddedError {
    const holder = state.holder;
    const heldFor = holder ? this.now() - holder.since : 0;
    return new EmbeddedError(
      'PORT_BUSY',
      `${key} is held by a ${holder?.purpose ?? 'unknown'} operation in this server.`,
      {
        hint: `It has been held for ${heldFor} ms.`,
        remediation: [
          'Wait for that operation to finish and try again.',
          'Call serial_list to see which session is on this port.',
        ],
        details: {
          key,
          waiting: state.queue.length,
          holder: holder
            ? { pid: this.pid, purpose: holder.purpose, since: holder.since, host: this.host }
            : undefined,
        },
        retryable: true,
      },
    );
  }
}

function isDevicePath(port: string): boolean {
  return port.trim().startsWith('/dev/');
}

function noHolder(purpose: PortPurpose): LockHolder {
  return { pid: process.pid, purpose, since: Date.now() };
}
