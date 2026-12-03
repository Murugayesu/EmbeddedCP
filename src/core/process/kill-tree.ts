/**
 * Killing a build means killing its descendants.
 *
 * `idf.py` spawns cmake, which spawns ninja, which spawns dozens of compilers.
 * Signalling only the direct child leaves that tree running, holding the build
 * directory and, worse, the serial port. Windows has no process groups, so the
 * two platforms need genuinely different mechanisms.
 */

import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { resolveSystem32Binary } from './bat.js';

export interface KillTreeOptions {
  /** Grace period between the polite signal and SIGKILL, in milliseconds. */
  graceMs?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Replaces `process.kill`, so POSIX signalling can be tested from any host. */
  signal?: (pid: number, signal: NodeJS.Signals) => unknown;
}

/**
 * Terminates a child and everything it spawned.
 *
 * POSIX: the child was started detached, so it leads its own process group and
 * a negative PID signals the whole group.
 * Windows: `taskkill /T` walks the tree; there is no group to signal.
 *
 * On POSIX a child that has already exited is not the end of it. The group outlives
 * its leader, so a descendant can still be holding the port and the stdout pipe,
 * and `close` never fires while it does. That is exactly the state a timeout finds
 * a wrapper script in, so the group is signalled regardless, and SIGKILL follows
 * unconditionally: a descendant that ignored SIGTERM is not excused by its parent
 * having obeyed it.
 */
export async function killTree(child: ChildProcess, options: KillTreeOptions = {}): Promise<void> {
  const { pid } = child;
  if (pid === undefined) return;

  const platform = options.platform ?? process.platform;
  const graceMs = options.graceMs ?? 3000;
  const signaller = options.signal ?? process.kill;
  const exited = child.exitCode !== null || child.signalCode !== null;

  if (platform === 'win32') {
    if (!exited) await runTaskkill(pid, options.env);
    // A wrapper may exit while a descendant keeps its pipes open. taskkill cannot
    // find that tree by the exited parent's PID, so stop waiting on those pipes.
    if (!(await waitForExit(child, graceMs))) {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    return;
  }

  if (!exited) {
    signalGroup(pid, 'SIGTERM', child, signaller);
    await waitForExit(child, graceMs);
  }
  signalGroup(pid, 'SIGKILL', child, signaller);
  // A daemon that left the group with setsid can keep the pipes open for ever.
  // Nothing more can be done to it, but the caller must not wait on it.
  if (!(await waitForExit(child, DRAIN_MS))) {
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
}

/** How long stdio gets to close after SIGKILL before it is abandoned. */
const DRAIN_MS = 500;

function signalGroup(
  pid: number,
  signal: NodeJS.Signals,
  child: ChildProcess,
  signaller: (pid: number, signal: NodeJS.Signals) => unknown,
): void {
  try {
    signaller(-pid, signal);
  } catch {
    // The child may not lead a group (spawn failed, or it was not detached).
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

function runTaskkill(pid: number, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve) => {
    try {
      const taskkill = resolveSystem32Binary('taskkill.exe', env);
      const killer = spawn(taskkill, ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => resolve());
      killer.on('close', () => resolve());
    } catch {
      resolve();
    }
  });
}

/** Resolves true if the child exited within the timeout. */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('close', onClose);
      resolve(false);
    }, timeoutMs);
    const onClose = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('close', onClose);
  });
}
