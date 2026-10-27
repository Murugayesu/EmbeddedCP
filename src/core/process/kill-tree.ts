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

export interface KillTreeOptions {
  /** Grace period between the polite signal and SIGKILL, in milliseconds. */
  graceMs?: number;
  platform?: NodeJS.Platform;
}

/**
 * Terminates a child and everything it spawned.
 *
 * POSIX: the child was started detached, so it leads its own process group and
 * a negative PID signals the whole group.
 * Windows: `taskkill /T` walks the tree; there is no group to signal.
 */
export async function killTree(child: ChildProcess, options: KillTreeOptions = {}): Promise<void> {
  const { pid } = child;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;

  const platform = options.platform ?? process.platform;
  const graceMs = options.graceMs ?? 3000;

  if (platform === 'win32') {
    await runTaskkill(pid);
    // taskkill /F is already forceful; nothing softer to escalate from.
    await waitForExit(child, graceMs);
    return;
  }

  signalGroup(pid, 'SIGTERM', child);
  const exited = await waitForExit(child, graceMs);
  if (!exited) signalGroup(pid, 'SIGKILL', child);
}

function signalGroup(pid: number, signal: NodeJS.Signals, child: ChildProcess): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The child may not lead a group (spawn failed, or it was not detached).
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

function runTaskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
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
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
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
