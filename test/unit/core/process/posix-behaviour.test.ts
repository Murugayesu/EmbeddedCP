/**
 * The POSIX paths of process handling, which a Windows host never takes on its own.
 *
 * Signals go through an injected function, so these check which signals are sent
 * to which group. They do not prove what a Linux kernel does with them.
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { killTree } from '../../../../src/core/process/kill-tree.js';
import { markResolved, RealProcessRunner } from '../../../../src/core/process/runner.js';

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
  stdout: { destroy: ReturnType<typeof vi.fn> };
  stderr: { destroy: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(state: { exitCode?: number | null } = {}): FakeChild {
  return Object.assign(new EventEmitter(), {
    pid: 4321,
    exitCode: state.exitCode ?? null,
    signalCode: null,
    stdout: { destroy: vi.fn() },
    stderr: { destroy: vi.fn() },
    kill: vi.fn(),
  });
}

const asChild = (child: FakeChild) => child as unknown as ChildProcess;

describe('killTree on POSIX', () => {
  it('escalates to SIGKILL on the whole group', async () => {
    const child = fakeChild();
    const signal = vi.fn();
    await killTree(asChild(child), { platform: 'linux', graceMs: 1, signal });
    expect(signal.mock.calls).toEqual([
      [-4321, 'SIGTERM'],
      [-4321, 'SIGKILL'],
    ]);
  });

  it('still signals the group after the leader has exited', async () => {
    // A wrapper script exits and its compiler keeps the port and the stdout pipe.
    const child = fakeChild({ exitCode: 0 });
    const signal = vi.fn();
    await killTree(asChild(child), { platform: 'linux', graceMs: 1, signal });
    expect(signal.mock.calls).toEqual([[-4321, 'SIGKILL']]);
  });

  it('abandons pipes held by a process that left the group', async () => {
    const child = fakeChild();
    await killTree(asChild(child), { platform: 'linux', graceMs: 1, signal: vi.fn() });
    expect(child.stdout.destroy).toHaveBeenCalled();
    expect(child.stderr.destroy).toHaveBeenCalled();
  });

  it('leaves the pipes alone when the child closes in time', async () => {
    const child = fakeChild();
    const signal = vi.fn((_pid: number, sig: string) => {
      if (sig === 'SIGKILL') queueMicrotask(() => child.emit('close'));
    });
    await killTree(asChild(child), { platform: 'linux', graceMs: 1, signal });
    expect(child.stdout.destroy).not.toHaveBeenCalled();
  });

  it('falls back to the child when it leads no group', async () => {
    const child = fakeChild();
    const signal = vi.fn(() => {
      throw Object.assign(new Error('no such group'), { code: 'ESRCH' });
    });
    await killTree(asChild(child), { platform: 'linux', graceMs: 1, signal });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});

describe('killTree on Windows', () => {
  it('closes pipes held after the direct child exits', async () => {
    const child = fakeChild({ exitCode: 0 });
    await killTree(asChild(child), { platform: 'win32', graceMs: 1 });
    expect(child.stdout.destroy).toHaveBeenCalled();
    expect(child.stderr.destroy).toHaveBeenCalled();
  });
});

describe('starting a program that cannot start', () => {
  it('does not call an existing program missing', async () => {
    // Node reports a bad working directory as ENOENT for the program, as Linux
    // does a missing ELF loader. This is the part of that a Windows host can run.
    const runner = new RealProcessRunner();
    await expect(
      runner.run(markResolved(process.execPath), ['-e', ''], {
        cwd: `${process.cwd()}/no-such-directory`,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: 'TOOL_NOT_EXECUTABLE' });
  });

  it('keeps TOOLCHAIN_NOT_FOUND for a program that really is absent', async () => {
    const runner = new RealProcessRunner();
    await expect(
      runner.run(markResolved(`${process.cwd()}/no-such-program`), [], { timeoutMs: 10_000 }),
    ).rejects.toMatchObject({ code: 'TOOLCHAIN_NOT_FOUND' });
  });

  it('survives a child that exits without reading its stdin', async () => {
    const runner = new RealProcessRunner();
    const result = await runner.run(markResolved(process.execPath), ['-e', 'process.exit(0)'], {
      stdin: 'x'.repeat(1024 * 1024),
      timeoutMs: 10_000,
    });
    expect(result.code).toBe(0);
  });
});
