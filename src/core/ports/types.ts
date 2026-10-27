/**
 * Port ownership.
 *
 * A serial port admits one owner at a time. The failure this prevents is
 * mundane and constant: an upload attempted while a monitor is open fails with
 * a message that names neither the monitor nor the port. Rather than reporting
 * that better, the coordinator suspends the monitor, lets the flash proceed,
 * and resumes it.
 *
 * Ownership also has to survive across processes, because a user may have two
 * MCP hosts running against the same board.
 */

export type PortPurpose = 'flash' | 'monitor' | 'probe' | 'enumerate';

export interface Lease {
  key: string;
  purpose: PortPurpose;
  /** Sessions that were suspended to grant this lease and will be resumed. */
  suspendedSessions: string[];
  release(): Promise<void>;
}

export interface AcquireOptions {
  timeoutMs?: number;
  /** Suspend our own sessions on this port instead of failing. Defaults on for 'flash'. */
  suspendSessions?: boolean;
  /**
   * Other port keys the same physical device answers to.
   *
   * A Nucleo board exposes a debug probe and a virtual COM port on one USB
   * connection; flashing through the probe disturbs the COM port, so both must
   * be held.
   */
  relatedKeys?: string[];
}

export interface LockHolder {
  pid: number;
  purpose: PortPurpose;
  since: number;
  host?: string;
}

export interface PortStatus {
  key: string;
  holder?: LockHolder;
  waiting: number;
  /** Set when the holder is a different process. */
  external?: boolean;
}

export interface PortCoordinator {
  acquire(port: string, purpose: PortPurpose, options?: AcquireOptions): Promise<Lease>;
  withPort<T>(
    port: string,
    purpose: PortPurpose,
    fn: () => Promise<T>,
    options?: AcquireOptions,
  ): Promise<T>;
  status(): PortStatus[];
  releaseAll(): Promise<void>;
}
