/**
 * The collision this prevents is the ordinary one: a flash while a monitor is
 * open. These tests drive the real session manager over the scripted backend,
 * so what is asserted is that the monitor actually let go and actually came back.
 */

import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortCoordinator } from '../../../../src/core/ports/coordinator.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';

function harness() {
  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({
    config: ConfigSchema.parse({}),
    logger: silentLogger(),
    backends: [backend],
  });
  const coordinator = new PortCoordinator({
    logger: silentLogger(),
    os: buildOsInfo('darwin'),
    sessions,
  });
  return { backend, sessions, coordinator };
}

describe('a flash while a monitor is open', () => {
  it('suspends the monitor and puts it back', async () => {
    const { backend, sessions, coordinator } = harness();
    await sessions.open('/dev/cu.usbmodem1101', { baud: 115_200 });
    backend.latest().emit('running\n');

    const statesDuringFlash: string[] = [];
    await coordinator.withPort('/dev/cu.usbmodem1101', 'flash', async () => {
      statesDuringFlash.push(sessions.list()[0]?.state ?? 'missing');
    });

    expect(statesDuringFlash).toEqual(['suspended']);
    expect(sessions.list()[0]?.state).toBe('open');
    // The first handle was genuinely released and a second one taken.
    expect(backend.connections).toHaveLength(2);
    expect(backend.connections[0]?.isOpen).toBe(false);
  });

  it('keeps the pre-flash log and appends a resumed event', async () => {
    const { backend, sessions, coordinator } = harness();
    const monitor = await sessions.open('/dev/cu.usbmodem1101', { baud: 115_200 });
    backend.latest().emit('before\n');

    await coordinator.withPort('/dev/cu.usbmodem1101', 'flash', async () => {});
    backend.latest().emit('after\n');

    const result = await sessions.read(monitor.sessionId, { sinceCursor: 0 });
    expect(result.lines).toEqual(['before', 'after']);
    expect(result.events.map((e) => e.type)).toEqual(['opened', 'suspended', 'resumed']);
  });

  it('resumes the monitor even when the flash throws', async () => {
    // This is the case that matters: a failed upload is exactly when someone
    // wants to read the boot log, and a monitor left suspended cannot give it.
    const { sessions, coordinator } = harness();
    await sessions.open('/dev/cu.usbmodem1101', { baud: 115_200 });

    await expect(
      coordinator.withPort('/dev/cu.usbmodem1101', 'flash', async () => {
        throw new Error('avrdude: stk500_recv(): programmer is not responding');
      }),
    ).rejects.toThrow(/not responding/);

    expect(sessions.list()[0]?.state).toBe('open');
    expect(coordinator.status()).toEqual([]);
  });

  it('leaves a monitor alone for a purpose that does not need the port', async () => {
    const { sessions, coordinator } = harness();
    await sessions.open('/dev/cu.usbmodem1101', { baud: 115_200 });

    await coordinator.withPort('/dev/cu.usbmodem1101', 'enumerate', async () => {
      expect(sessions.list()[0]?.state).toBe('open');
    });
  });
});

describe('mutual exclusion', () => {
  it('makes a second acquisition wait, then fail with PORT_BUSY', async () => {
    const { coordinator } = harness();
    const lease = await coordinator.acquire('COM7', 'flash');

    const started = Date.now();
    await expect(coordinator.acquire('COM7', 'monitor', { timeoutMs: 60 })).rejects.toMatchObject({
      code: 'PORT_BUSY',
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);

    await lease.release();
  });

  it('names the holder so the failure can be explained', async () => {
    const { coordinator } = harness();
    const lease = await coordinator.acquire('COM7', 'flash');
    await coordinator.acquire('COM7', 'monitor', { timeoutMs: 20 }).catch((err: unknown) => {
      const details = (err as { details?: Record<string, unknown> }).details ?? {};
      expect(details.key).toBe('com7');
      expect(details.holder).toMatchObject({ purpose: 'flash' });
    });
    await lease.release();
  });

  it('hands the port to a waiter as soon as the holder releases', async () => {
    const { coordinator } = harness();
    const first = await coordinator.acquire('COM7', 'flash');
    const queued = coordinator.acquire('COM7', 'monitor', { timeoutMs: 5000 });
    expect(coordinator.status()[0]?.waiting).toBe(1);

    await first.release();
    const second = await queued;
    expect(second.purpose).toBe('monitor');
    await second.release();
    expect(coordinator.status()).toEqual([]);
  });

  it('grants queued acquisitions in the order they asked', async () => {
    const { coordinator } = harness();
    const held = await coordinator.acquire('COM7', 'flash');
    const order: string[] = [];

    const a = coordinator.acquire('COM7', 'monitor', { timeoutMs: 5000 }).then(async (lease) => {
      order.push('first');
      await lease.release();
    });
    const b = coordinator.acquire('COM7', 'probe', { timeoutMs: 5000 }).then(async (lease) => {
      order.push('second');
      await lease.release();
    });

    await held.release();
    await Promise.all([a, b]);
    expect(order).toEqual(['first', 'second']);
  });

  it('treats two spellings of one port as one lock', async () => {
    const { coordinator } = harness();
    const lease = await coordinator.acquire('/dev/cu.usbserial-A1', 'flash');
    await expect(
      coordinator.acquire('/dev/tty.usbserial-A1', 'monitor', { timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: 'PORT_BUSY' });
    await lease.release();
  });
});

describe('related keys', () => {
  it('holds the debug probe and the virtual COM port together', async () => {
    // A Nucleo exposes both over one USB connection; flashing through the probe
    // disturbs the COM port.
    const { coordinator } = harness();
    const lease = await coordinator.acquire('/dev/cu.usbmodem14203', 'flash', {
      relatedKeys: ['/dev/cu.usbmodem14201'],
    });

    await expect(
      coordinator.acquire('/dev/cu.usbmodem14201', 'monitor', { timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: 'PORT_BUSY' });

    await lease.release();
    const after = await coordinator.acquire('/dev/cu.usbmodem14201', 'monitor', { timeoutMs: 50 });
    await after.release();
  });

  it('names the port that was asked for, not whichever key sorts first', async () => {
    const { coordinator } = harness();
    const lease = await coordinator.acquire('/dev/cu.usbmodem14203', 'flash', {
      relatedKeys: ['/dev/cu.usbmodem14201'],
    });
    expect(lease.key).toBe('dev:usbmodem14203');
    await lease.release();
  });

  it('suspends a session on a related port too', async () => {
    const { sessions, coordinator } = harness();
    const monitor = await sessions.open('/dev/cu.usbmodem14201', { baud: 115_200 });

    await coordinator.withPort(
      '/dev/cu.usbmodem14203',
      'flash',
      async () => {
        expect(sessions.list()[0]?.state).toBe('suspended');
      },
      { relatedKeys: ['/dev/cu.usbmodem14201'] },
    );

    expect(sessions.findByPortKey(monitor.portKey)?.state).toBe('open');
  });

  it('releases the first key when the second cannot be taken', async () => {
    const { coordinator } = harness();
    const blocker = await coordinator.acquire('COM8', 'flash');

    await expect(
      coordinator.acquire('COM7', 'flash', { relatedKeys: ['COM8'], timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: 'PORT_BUSY' });

    // COM7 must not have been left held by the acquisition that failed.
    const com7 = await coordinator.acquire('COM7', 'monitor', { timeoutMs: 20 });
    await com7.release();
    await blocker.release();
  });
});

describe('shutdown', () => {
  it('releases every outstanding lease', async () => {
    const { coordinator } = harness();
    await coordinator.acquire('COM7', 'flash');
    await coordinator.acquire('COM8', 'monitor');
    expect(coordinator.status()).toHaveLength(2);

    await coordinator.releaseAll();
    expect(coordinator.status()).toEqual([]);
  });
});

describe('device identity behind a port name', () => {
  const os = buildOsInfo('linux');
  const byId = '/dev/serial/by-id/usb-Arduino_Uno-if00';
  const links = { realpath: async (p: string) => (p === byId ? '/dev/ttyACM0' : p) };

  it('grants one device to one owner when it is named two different ways', async () => {
    const coordinator = new PortCoordinator({ logger: silentLogger(), os, fs: links });
    const first = await coordinator.acquire('/dev/ttyACM0', 'flash');
    await expect(coordinator.acquire(byId, 'probe', { timeoutMs: 1 })).rejects.toMatchObject({
      code: 'PORT_BUSY',
    });
    await first.release();
  });

  it('suspends a monitor opened on a by-id link when the flash names the real node', async () => {
    const backend = new FakeSerialBackend();
    const sessions = new SerialSessionManager({
      config: ConfigSchema.parse({}),
      logger: silentLogger(),
      backends: [backend],
      os,
      fs: links,
    });
    const coordinator = new PortCoordinator({ logger: silentLogger(), os, sessions, fs: links });
    await sessions.open(byId, { baud: 115_200 });

    const states: string[] = [];
    await coordinator.withPort('/dev/ttyACM0', 'flash', async () => {
      states.push(sessions.list()[0]?.state ?? 'missing');
    });

    expect(states).toEqual(['suspended']);
    expect(sessions.list()[0]?.state).toBe('open');
  });
});

describe('queue order with a slow link lookup', () => {
  it('keeps first come, first served when an earlier lookup finishes last', async () => {
    const delays = new Map([
      ['/dev/serial/by-id/slow', 30],
      ['/dev/serial/by-id/fast', 0],
    ]);
    const links = {
      realpath: async (p: string) => {
        await new Promise((resolve) => setTimeout(resolve, delays.get(p) ?? 0));
        return '/dev/ttyACM0';
      },
    };
    const coordinator = new PortCoordinator({
      logger: silentLogger(),
      os: buildOsInfo('linux'),
      fs: links,
    });
    const held = await coordinator.acquire('/dev/ttyACM0', 'flash');
    const order: string[] = [];
    const take = async (name: string, purpose: 'monitor' | 'probe') => {
      const lease = await coordinator.acquire(name, purpose, { timeoutMs: 2000 });
      order.push(purpose);
      await lease.release();
    };

    const slow = take('/dev/serial/by-id/slow', 'monitor');
    const fast = take('/dev/serial/by-id/fast', 'probe');
    await new Promise((resolve) => setTimeout(resolve, 60));
    await held.release();
    await Promise.all([slow, fast]);

    expect(order).toEqual(['monitor', 'probe']);
  });
});
