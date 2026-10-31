/**
 * An upload takes the port from an open monitor and gives it back.
 *
 * This is the promise the port coordinator exists to keep, so it is tested
 * through the shipped `arduino_upload` handler with the real coordinator, the
 * real session manager over the scripted serial backend, and real lock files in
 * a temp directory. Only the subprocess is fake.
 *
 * Ports are spelled the Windows way, COM10 and above, because that is where the
 * `\\.\COM23` and `COM23` spellings diverge and where a key mismatch would let a
 * flash run straight past a monitor holding the device.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { UPLOAD_PORT_WAIT_MS } from '../../../../src/adapters/arduino/tools/upload.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortCoordinator } from '../../../../src/core/ports/coordinator.js';
import { PortLockFiles } from '../../../../src/core/ports/lockfile.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';
import type { FakeReply } from '../../../helpers/fake-runner.js';
import type { Harness } from './helpers.js';
import {
  argsMatching,
  baseRunner,
  call,
  createHarness,
  fakeBuild,
  makeFakeCli,
  tempDir,
} from './helpers.js';

let root: string;
let lockDir: string;
let sketch: string;
let cliPath: string;
/** A successful compile envelope; upload compiles first by default. */
let compiled: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-upload-lease-');
  lockDir = await tempDir('embedded-mcp-upload-locks-');
  cliPath = await makeFakeCli(root);
  sketch = path.join(root, 'Blink');
  await fs.mkdir(sketch, { recursive: true });
  await fs.copyFile(
    new URL('../../../fixtures/sketches/Blink/Blink.ino', import.meta.url),
    path.join(sketch, 'Blink.ino'),
  );
  compiled = await fakeBuild(path.join(root, 'build-blink'), sketch);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(lockDir, { recursive: true, force: true });
});

interface LeaseHarness extends Harness {
  backend: FakeSerialBackend;
  sessions: SerialSessionManager;
  coordinator: PortCoordinator;
  /** Session states observed at the moment the upload subprocess started. */
  statesDuringUpload: string[];
}

const live: SerialSessionManager[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(live.splice(0).map((s) => s.closeAll()));
});

/**
 * The shared harness stubs the port and serial layers to throw, so they are
 * swapped for real ones here. The handler reads them from the context on every
 * call, which is what makes the swap after registration take effect.
 */
function leaseHarness(upload: FakeReply, options: { locks?: PortLockFiles } = {}): LeaseHarness {
  const runner = baseRunner()
    .on('arduino-cli', ['compile'])
    .reply({ stdout: compiled })
    .on('arduino-cli', ['upload'])
    .reply(upload);
  const h = createHarness({ cliPath, projectRoots: [root], runner });

  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({
    config: ConfigSchema.parse({}),
    logger: silentLogger(),
    backends: [backend],
    // A resume that keeps failing must not cost the test its real retry delays.
    sleep: async () => {},
  });
  live.push(sessions);
  const coordinator = new PortCoordinator({
    logger: silentLogger(),
    os: buildOsInfo('win32'),
    sessions,
    ...(options.locks ? { locks: options.locks } : {}),
  });
  h.ctx.serial = sessions;
  h.ctx.ports = coordinator;

  const statesDuringUpload: string[] = [];
  const run = runner.run.bind(runner);
  runner.run = async (cmd, args, runOptions) => {
    if (args[0] === 'upload') statesDuringUpload.push(...sessions.list().map((s) => s.state));
    return run(cmd, args, runOptions);
  };

  return { ...h, backend, sessions, coordinator, statesDuringUpload };
}

/**
 * Lets pending I/O and promise chains run without advancing faked timers.
 *
 * Bounded by wall-clock time, not a tick count: the tool does real file I/O
 * before it reaches the port, so on a loaded machine a fixed number of ticks runs
 * out first, and a fake clock advanced at that point fires nothing and the test
 * hangs. `Date` stays real here because these tests fake only the timer functions.
 */
async function settle(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('arduino_upload with a monitor open on the same port', () => {
  it('suspends the session for the upload and resumes it afterwards', async () => {
    const h = leaseHarness({ stdout: '' });
    // Opened under the device-namespace spelling a native open uses for COM10+,
    // uploaded under the plain one arduino-cli reports: both are com23.
    const monitor = await h.sessions.open('\\\\.\\COM23', { baud: 115_200 });

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: 'COM23',
    });

    expect(envelope.ok).toBe(true);
    expect(h.statesDuringUpload).toEqual(['suspended']);
    expect(h.sessions.list()[0]?.state).toBe('open');
    // The first handle was really closed and a second one opened.
    expect(h.backend.connections).toHaveLength(2);
    expect(h.backend.connections[0]?.isOpen).toBe(false);
    expect(envelope.data?.suspendedSessions).toEqual([
      { sessionId: monitor.sessionId, stateAfter: 'open' },
    ]);
    expect(summary).toContain(`Paused serial session(s) ${monitor.sessionId} on COM23`);
    expect(h.coordinator.status()).toEqual([]);
  });

  it('passes the plain COM spelling to arduino-cli when given the device-namespace one', async () => {
    const h = leaseHarness({ stdout: '' });
    await call(h, 'arduino_upload', { sketch, fqbn: 'arduino:avr:uno', port: '\\\\.\\COM23' });
    const argv = argsMatching(h, 'upload')[0] ?? [];
    expect(argv[argv.indexOf('--port') + 1]).toBe('COM23');
  });

  it('reports a session that could not be resumed instead of claiming it came back', async () => {
    const h = leaseHarness({ stdout: '' });
    const monitor = await h.sessions.open('COM23', { baud: 115_200 });
    // The board never re-enumerates, so every reopen after the flash fails.
    h.backend.failOpens(1_000, 'ENOENT');

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: 'COM23',
    });

    expect(envelope.ok).toBe(true);
    const suspended = envelope.data?.suspendedSessions as Array<{ stateAfter: string }> | undefined;
    expect(suspended).toHaveLength(1);
    expect(suspended?.[0]?.stateAfter).not.toBe('open');
    expect(summary).toContain(`Serial session ${monitor.sessionId} on COM23 was paused`);
    expect(summary).not.toContain('then resumed');
  });

  it('leaves a session on a different port alone', async () => {
    const h = leaseHarness({ stdout: '' });
    await h.sessions.open('COM24', { baud: 115_200 });

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: 'COM23',
    });

    expect(h.statesDuringUpload).toEqual(['open']);
    expect(h.backend.connections).toHaveLength(1);
    expect(envelope.data?.suspendedSessions).toBeUndefined();
    expect(summary).not.toContain('Paused');
  });
});

describe('releasing the lease when the upload does not succeed', () => {
  it('resumes the session and frees the port when arduino-cli fails', async () => {
    const h = leaseHarness({
      code: 1,
      stderr: JSON.stringify({ error: 'Failed uploading: uploading error: exit status 1' }),
    });
    await h.sessions.open('COM23', { baud: 115_200 });

    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: 'COM23',
    });

    expect(envelope.error?.code).toBe('TOOL_FAILED');
    expect(h.statesDuringUpload).toEqual(['suspended']);
    expect(h.sessions.list()[0]?.state).toBe('open');
    expect(h.coordinator.status()).toEqual([]);
  });

  it('resumes the session and frees the port when the upload times out', async () => {
    const h = leaseHarness({
      throws: new EmbeddedError('TIMEOUT', '`arduino-cli` did not finish within 180000 ms.', {
        remediation: ['Check the board is in bootloader mode.'],
      }),
    });
    await h.sessions.open('COM23', { baud: 115_200 });

    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: 'COM23',
    });

    expect(envelope.error?.code).toBe('TIMEOUT');
    expect(h.sessions.list()[0]?.state).toBe('open');
    expect(h.coordinator.status()).toEqual([]);

    // Freed for real: the next upload is granted the port at once.
    const lease = await h.coordinator.acquire('COM23', 'flash', { timeoutMs: 0 });
    await lease.release();
  });
});

describe('a dry run', () => {
  it('takes no lease and does not touch an open session', async () => {
    const h = leaseHarness({ stdout: '' });
    await h.sessions.open('COM23', { baud: 115_200 });
    const acquire = vi.spyOn(h.coordinator, 'acquire');

    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: 'COM23',
      dryRun: true,
    });

    expect(envelope.data?.executed).toBe(false);
    expect(acquire).not.toHaveBeenCalled();
    expect(h.backend.connections).toHaveLength(1);
    expect(h.sessions.list()[0]?.state).toBe('open');
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });
});

describe('a port held by someone else', () => {
  it('fails at once with PORT_BUSY_EXTERNAL naming the other process, not after a wait', async () => {
    const isAlive = () => true;
    const other = new PortLockFiles({
      os: buildOsInfo('win32'),
      logger: silentLogger(),
      dir: lockDir,
      pid: 4242,
      host: 'other-host',
      isAlive,
    });
    const held = await other.acquire('com23', 'monitor');
    try {
      const locks = new PortLockFiles({
        os: buildOsInfo('win32'),
        logger: silentLogger(),
        dir: lockDir,
        isAlive,
      });
      const h = leaseHarness({ stdout: '' }, { locks });
      await h.sessions.open('COM23', { baud: 115_200 });

      const started = Date.now();
      const { envelope } = await call(h, 'arduino_upload', {
        sketch,
        fqbn: 'arduino:avr:uno',
        port: 'COM23',
      });

      expect(envelope.error?.code).toBe('PORT_BUSY_EXTERNAL');
      expect(envelope.error?.message).toContain('pid 4242');
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(argsMatching(h, 'upload')).toHaveLength(0);
      // Our own monitor was never suspended for an upload that could not run.
      expect(h.backend.connections).toHaveLength(1);
      expect(h.sessions.list()[0]?.state).toBe('open');
      expect(h.coordinator.status().filter((s) => !s.external)).toEqual([]);
    } finally {
      await held.release();
    }
  });

  it('gives up with a retryable PORT_BUSY when another operation here keeps the port', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = leaseHarness({ stdout: '' });
    const probe = await h.coordinator.acquire('COM23', 'probe');

    const pending = call(h, 'arduino_upload', { sketch, fqbn: 'arduino:avr:uno', port: 'COM23' });
    await settle(() => h.coordinator.status().some((s) => s.waiting > 0));
    await vi.advanceTimersByTimeAsync(UPLOAD_PORT_WAIT_MS);
    const { envelope } = await pending;

    expect(envelope.error?.code).toBe('PORT_BUSY');
    expect(argsMatching(h, 'upload')).toHaveLength(0);
    await probe.release();
  });
});
