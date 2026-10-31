/**
 * pico_reboot, with the real session manager and port coordinator over a fake
 * serial backend, so what is exercised is this server's own serial layer.
 *
 * [R] No board was touched. Whether a real board reboots on this sequence is the
 * unverified part; `COM250` is a name chosen because nothing here can reach a port.
 */

import fs from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EmbeddedError } from '../../../../src/core/errors.js';
import type { FakeReply } from '../../../helpers/fake-runner.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import type { Harness, HarnessOptions } from './helpers.js';
import {
  call,
  createHarness,
  fakeVolume,
  picotoolCalls,
  picotoolFixture,
  RP2040_INFO,
  rpPort,
  stubPicotool,
  tempDir,
} from './helpers.js';

const PORT = 'COM250';
const SERIAL = 'E660C0D1C7A1B22A';

let root: string;
let picotoolPath: string;
const live: Harness[] = [];

beforeEach(async () => {
  root = await tempDir('embedded-mcp-pico-reboot-');
  picotoolPath = await stubPicotool(root);
});

afterEach(async () => {
  await Promise.all(live.splice(0).map((h) => h.sessions.closeAll()));
  await fs.rm(root, { recursive: true, force: true });
});

function harness(options: Partial<HarnessOptions> = {}): Harness {
  const h = createHarness({ root, ports: [rpPort(PORT)], ...options });
  live.push(h);
  return h;
}

function picotoolRunner(
  reboot: FakeReply = { stdout: picotoolFixture('reboot-bootsel.stdout.txt') },
) {
  return new FakeProcessRunner()
    .on('picotool', ['version'])
    .reply({ stdout: picotoolFixture('version.stdout.txt') })
    .on('picotool', ['reboot'])
    .reply(reboot);
}

/** A board that answers the touch: its port goes and its drive arrives. */
function answersTouch(h: Harness, drive: string[]): () => Promise<void> {
  return async () => {
    h.enumerator.ports = [];
    h.platform.extraRoots = drive;
  };
}

describe('the 1200-baud touch', () => {
  it('opens at 1200 baud, drops DTR and closes, then finds the new drive', async () => {
    const volume = await fakeVolume(root, 'RPI-RP2', RP2040_INFO);
    const h: Harness = harness({ onSleep: async () => answersTouch(h, [volume])() });

    const { envelope, summary } = await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });

    expect(h.backend.attempts).toHaveLength(1);
    expect(h.backend.attempts[0]).toMatchObject({ port: PORT, options: { baud: 1200, dtr: true } });
    const connection = h.backend.latest();
    expect(connection.signals).toEqual([{ dtr: false }]);
    expect(connection.isOpen).toBe(false);
    expect(envelope.data).toMatchObject({
      method: 'touch',
      confirmed: true,
      volume,
      because: 'picotool is not installed',
    });
    expect(summary).toContain('Rebooted into BOOTSEL using touch');
  });

  it('never infers the port, even when exactly one board is attached', async () => {
    const h = harness();
    const { envelope } = await call(h, 'pico_reboot', { mode: 'bootsel' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.remediation?.join(' ')).toContain(PORT);
    expect(h.backend.attempts).toEqual([]);
  });

  it('does nothing at all in a dry run', async () => {
    const h = harness();
    const { envelope, summary } = await call(h, 'pico_reboot', {
      mode: 'bootsel',
      port: PORT,
      dryRun: true,
    });
    expect(envelope.data).toMatchObject({ executed: false, method: 'touch' });
    expect(summary).toContain('Dry run');
    expect(h.backend.attempts).toEqual([]);
  });

  it('warns in a dry run that an open monitor would be closed', async () => {
    const h = harness();
    const monitor = await h.sessions.open(PORT, { baud: 115_200 });
    const { envelope } = await call(h, 'pico_reboot', {
      mode: 'bootsel',
      port: PORT,
      dryRun: true,
    });
    expect(String(envelope.data?.notes)).toContain(monitor.sessionId);
    expect(h.sessions.list()[0]?.state).toBe('open');
  });

  it('closes a monitor on the port, keeps its log readable, and says so', async () => {
    const h: Harness = harness({
      onSleep: async () => {
        h.enumerator.ports = [];
      },
    });
    const monitor = await h.sessions.open(PORT, { baud: 115_200 });
    h.backend.latest().emit('boot line\n');

    const { envelope, summary } = await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });

    expect(envelope.data).toMatchObject({ closedSession: monitor.sessionId, confirmed: true });
    expect(summary).toContain(`Serial session ${monitor.sessionId} was closed`);
    const log = await h.sessions.read(monitor.sessionId);
    expect(log.lines).toEqual(['boot line']);
    expect(h.coordinator.status()).toEqual([]);
  });

  it('pins why it closes: a suspended session blocks a new open of the same port', async () => {
    const h = harness();
    const monitor = await h.sessions.open(PORT, { baud: 115_200 });
    await h.sessions.suspend(monitor.sessionId);
    await expect(h.sessions.open(PORT, { baud: 1200 })).rejects.toMatchObject({
      code: 'PORT_BUSY',
    });
  });

  it('holds a lease on the port for the touch', async () => {
    const h = harness();
    const held: string[] = [];
    const open = h.backend.open.bind(h.backend);
    h.backend.open = (port, options) => {
      held.push(...h.coordinator.status().map((s) => `${s.key}:${s.holder?.purpose}`));
      return open(port, options);
    };
    await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });
    expect(held).toEqual(['com250:flash']);
    expect(h.coordinator.status()).toEqual([]);
  });

  it('treats an open that fails because the board reset at once as a success', async () => {
    const h: Harness = harness();
    h.backend.open = async () => {
      h.enumerator.ports = [];
      throw new EmbeddedError('PORT_OPEN_FAILED', `Could not clear ${PORT}'s receive buffer.`);
    };
    const { envelope } = await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });
    expect(envelope.data).toMatchObject({ confirmed: true, evidence: `${PORT} went away` });
  });

  it('reports that open failure when the port is still there', async () => {
    const h = harness();
    h.backend.open = async () => {
      throw new EmbeddedError('PORT_OPEN_FAILED', 'driver said no');
    };
    const { envelope } = await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });
    expect(envelope.error?.code).toBe('PORT_OPEN_FAILED');
    expect(envelope.error?.message).toContain('driver said no');
  });

  it('fails plainly when another program holds the port', async () => {
    const h = harness();
    h.backend.failOpens(1, 'EBUSY');
    const { envelope } = await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });
    expect(envelope.error?.code).toBe('PORT_BUSY_EXTERNAL');
  });

  it('tells the caller its monitor is gone even when the touch then fails', async () => {
    const h = harness();
    await h.sessions.open(PORT, { baud: 115_200 });
    h.backend.failOpens(1, 'EBUSY');
    const { envelope } = await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });
    expect(envelope.error?.code).toBe('PORT_BUSY_EXTERNAL');
    expect(envelope.error?.remediation?.join(' ')).toContain('session-1 was closed');
  });

  it('works on a backend that cannot drive DTR, since closing drops it anyway', async () => {
    const h: Harness = harness({
      onSleep: async () => {
        h.enumerator.ports = [];
      },
    });
    const open = h.backend.open.bind(h.backend);
    h.backend.open = async (port, options) => {
      const connection = await open(port, options);
      connection.setSignals = async () => {
        throw new EmbeddedError('SERIAL_BACKEND_UNAVAILABLE', 'cannot drive DTR');
      };
      return connection;
    };
    const { envelope } = await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });
    expect(envelope.data?.confirmed).toBe(true);
    expect(h.backend.latest().isOpen).toBe(false);
  });

  it('does not claim success when the firmware ignored the touch', async () => {
    const h = harness();
    const { envelope, summary } = await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });
    expect(envelope.data).toMatchObject({ executed: true, confirmed: false });
    expect(summary).toContain('nothing confirms it did');
    expect(String(envelope.data?.notes)).toContain('USB stdio');
  });

  it('refuses the touch for reaching the application', async () => {
    const h = harness();
    const { envelope } = await call(h, 'pico_reboot', { method: 'touch', port: PORT });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.backend.attempts).toEqual([]);
  });

  it('refuses a port name that is not one', async () => {
    const h = harness();
    const { envelope } = await call(h, 'pico_reboot', { mode: 'bootsel', port: '--help' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });
});

describe('picotool reboot', () => {
  const withTool = (reboot?: FakeReply, extra: Partial<HarnessOptions> = {}) =>
    harness({ picotoolPath, runner: picotoolRunner(reboot), ...extra });

  it('passes -f only with a named board, because -f takes any running board', async () => {
    const h = withTool();
    await call(h, 'pico_reboot', { mode: 'bootsel', serial: SERIAL });
    await call(h, 'pico_reboot', { mode: 'bootsel' });
    expect(picotoolCalls(h, 'reboot')).toEqual([
      ['reboot', '-u', '--ser', SERIAL, '-f'],
      ['reboot', '-u'],
    ]);
  });

  it('looks up the serial of a named port', async () => {
    const h = withTool();
    await call(h, 'pico_reboot', { port: PORT, mode: 'application' });
    expect(picotoolCalls(h, 'reboot')).toEqual([['reboot', '-a', '--ser', SERIAL, '-f']]);
  });

  it('uses the touch for a named port with no USB serial, not an unaimed picotool', async () => {
    const h = withTool(undefined, { ports: [] });
    const { envelope } = await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });
    expect(envelope.data?.method).toBe('touch');
    expect(picotoolCalls(h, 'reboot')).toEqual([]);
  });

  it('refuses a picotool reboot it cannot aim at the named port', async () => {
    const h = withTool(undefined, { ports: [] });
    const { envelope } = await call(h, 'pico_reboot', { mode: 'application', port: PORT });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(picotoolCalls(h, 'reboot')).toEqual([]);
  });

  it('says what an unnamed run can reach', async () => {
    const h = withTool();
    const { envelope } = await call(h, 'pico_reboot', { dryRun: true });
    expect(String(envelope.data?.notes)).toContain('already in BOOTSEL');
    expect(picotoolCalls(h, 'reboot')).toEqual([]);
  });

  it('prefers picotool to the touch when it is installed', async () => {
    const h = withTool();
    await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });
    expect(h.backend.attempts).toEqual([]);
  });

  it('falls back to the touch when picotool cannot see a board, as on Windows without WinUSB', async () => {
    const h = withTool(
      { code: 249, stdout: picotoolFixture('info-no-device.stdout.txt') },
      {
        onSleep: async () => {
          h.enumerator.ports = [];
        },
      },
    );
    const { envelope, summary } = await call(h, 'pico_reboot', { mode: 'bootsel', port: PORT });
    expect(envelope.data).toMatchObject({ method: 'touch', confirmed: true });
    expect(String(envelope.data?.fellBackFrom)).toContain('No accessible');
    expect(summary).toContain('picotool failed first');
  });

  it('does not fall back when picotool was asked for by name', async () => {
    const h = withTool({ code: 249, stdout: picotoolFixture('info-no-device.stdout.txt') });
    const { envelope } = await call(h, 'pico_reboot', {
      mode: 'bootsel',
      method: 'picotool',
      port: PORT,
    });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(h.backend.attempts).toEqual([]);
  });

  it('does not fall back without a port to touch', async () => {
    const h = withTool({ code: 249, stdout: picotoolFixture('info-no-device.stdout.txt') });
    const { envelope } = await call(h, 'pico_reboot', { mode: 'bootsel', serial: SERIAL });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(h.backend.attempts).toEqual([]);
  });

  it('says the application reboot needs picotool when it is missing', async () => {
    const h = harness();
    const { envelope } = await call(h, 'pico_reboot', { port: PORT });
    expect(envelope.error?.code).toBe('TOOLCHAIN_NOT_FOUND');
    expect(envelope.error?.remediation?.join(' ')).toContain('optional');
  });

  it('resumes a monitor around an application reboot', async () => {
    const h = withTool({ stdout: 'The device was asked to reboot into application mode.\n' });
    await h.sessions.open(PORT, { baud: 115_200 });
    const { envelope } = await call(h, 'pico_reboot', { port: PORT, mode: 'application' });
    expect(h.sessions.list()[0]?.state).toBe('open');
    expect(envelope.data?.suspendedSessions).toEqual([
      { sessionId: 'session-1', stateAfter: 'open' },
    ]);
  });
});
