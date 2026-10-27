/**
 * Starting a GUI program that outlives the tool call: no shell, argv only,
 * no shared stdio, and the call returns once the process exists rather than
 * when it exits. (Covers src/core/process/detached.ts.)
 */

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { RealDetachedLauncher } from '../../../../../src/core/process/detached.js';
import { markResolved } from '../../../../../src/core/process/runner.js';

interface Spawned {
  file: string;
  args: string[];
  options: SpawnOptions;
  unrefCalled: boolean;
}

/** A spawn double that emits 'spawn' or 'error' like a real child would. */
function fakeSpawn(outcome: 'spawn' | NodeJS.ErrnoException) {
  const spawned: Spawned[] = [];
  const fn = (file: string, args: string[], options: SpawnOptions): ChildProcess => {
    const record: Spawned = { file, args, options, unrefCalled: false };
    spawned.push(record);
    const child = Object.assign(new EventEmitter(), {
      pid: 4242,
      unref: () => {
        record.unrefCalled = true;
      },
    });
    setImmediate(() => {
      if (outcome === 'spawn') child.emit('spawn');
      else child.emit('error', outcome);
    });
    return child as unknown as ChildProcess;
  };
  return { fn, spawned };
}

describe('RealDetachedLauncher', () => {
  it('spawns without a shell, detached, with no stdio shared, and argv passed verbatim', async () => {
    const { fn, spawned } = fakeSpawn('spawn');
    const launcher = new RealDetachedLauncher(fn);
    const sketch = 'C:\\Users\\A B\\Documents\\Arduino\\x;y\\x;y.ino';
    const launch = await launcher.launchDetached(
      markResolved('C:\\Program Files\\Arduino IDE\\Arduino IDE.exe'),
      [sketch],
      { platform: 'win32' },
    );
    expect(launch.pid).toBe(4242);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args).toEqual([sketch]);
    expect(spawned[0]?.options).toMatchObject({
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    expect(spawned[0]?.unrefCalled).toBe(true);
  });

  it('maps a missing executable to TOOLCHAIN_NOT_FOUND', async () => {
    const enoent = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    const launcher = new RealDetachedLauncher(fakeSpawn(enoent).fn);
    await expect(
      launcher.launchDetached(markResolved('/nope/Arduino IDE'), [], { platform: 'darwin' }),
    ).rejects.toMatchObject({ code: 'TOOLCHAIN_NOT_FOUND' });
  });

  it('refuses a batch file on Windows without spawning anything', async () => {
    const { fn, spawned } = fakeSpawn('spawn');
    const launcher = new RealDetachedLauncher(fn);
    await expect(
      launcher.launchDetached(markResolved('C:\\x\\ide.cmd'), ['a'], { platform: 'win32' }),
    ).rejects.toMatchObject({ code: 'ARG_UNSAFE_FOR_CMD' });
    expect(spawned).toEqual([]);
  });

  it('returns while the real child is still running, instead of waiting for it to exit', async () => {
    const launcher = new RealDetachedLauncher();
    const started = Date.now();
    const launch = await launcher.launchDetached(markResolved(process.execPath), [
      '-e',
      'setTimeout(() => {}, 5000)',
    ]);
    const elapsed = Date.now() - started;
    try {
      expect(launch.pid).toBeTypeOf('number');
      expect(elapsed).toBeLessThan(3000);
      // Signal 0 tests for existence: the child must still be alive.
      expect(() => process.kill(launch.pid ?? -1, 0)).not.toThrow();
    } finally {
      if (launch.pid) process.kill(launch.pid);
    }
  });
});
