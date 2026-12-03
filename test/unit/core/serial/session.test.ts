/**
 * Session behaviour, driven entirely through the scripted backend.
 *
 * Every chunk boundary here is one a real board produces at an inconvenient
 * moment: mid-line, mid-character, and mid-session.
 */

import { describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSession } from '../../../../src/core/serial/session.js';
import type { SerialOpenOptions } from '../../../../src/core/serial/types.js';

async function openSession(options: Partial<SerialOpenOptions> = {}) {
  const backend = new FakeSerialBackend();
  const session = new SerialSession({
    id: 'session-1',
    port: '/dev/cu.usbmodem1101',
    options: { baud: 115_200, bufferBytes: 4096, ...options },
    backend,
    logger: silentLogger(),
  });
  await session.start();
  return { backend, session, connection: backend.latest() };
}

describe('reading a session', () => {
  it('rejoins a line split across two chunks', async () => {
    const { session, connection } = await openSession();
    connection.emit('Setup ');
    connection.emit('complete\n');
    const result = await session.read({ sinceCursor: 0 });
    expect(result.lines).toEqual(['Setup complete']);
    expect(result.partial).toBe('');
  });

  it('rejoins a multi-byte character split across two chunks', async () => {
    const { session, connection } = await openSession();
    const bytes = Buffer.from('température: 21\n', 'utf8');
    connection.emit(bytes.subarray(0, 3));
    connection.emit(bytes.subarray(3));
    const result = await session.read({ sinceCursor: 0 });
    expect(result.lines).toEqual(['température: 21']);
  });

  it('terminates a progress line on a bare carriage return', async () => {
    const { session, connection } = await openSession();
    connection.emit('Writing 10%\rWriting 20%\r');
    const result = await session.read({ sinceCursor: 0 });
    expect(result.lines).toEqual(['Writing 10%', 'Writing 20%']);
  });

  it('hands back a cursor that neither repeats nor skips', async () => {
    const { session, connection } = await openSession();
    connection.emit('one\ntwo\n');
    const first = await session.read({ sinceCursor: 0 });
    expect(first.lines).toEqual(['one', 'two']);

    connection.emit('three\n');
    const second = await session.read({ sinceCursor: first.cursor });
    expect(second.lines).toEqual(['three']);
  });

  it('reports dropped bytes when the buffer wrapped before the read', async () => {
    const { session, connection } = await openSession({ bufferBytes: 32 });
    connection.emit(`${'a'.repeat(40)}\n`);
    const result = await session.read({ sinceCursor: 0 });
    expect(result.dropped).toBeGreaterThan(0);
  });
});

describe('until matching', () => {
  it('matches a line assembled from two chunks', async () => {
    const { session, connection } = await openSession();
    connection.emit('ESP-ROM:esp32');
    connection.emit('-20240101\nrst:0x1\n');
    const result = await session.read({ sinceCursor: 0, until: 'ESP-ROM:.*20240101' });
    expect(result.matched?.line).toBe('ESP-ROM:esp32-20240101');
    expect(result.lines).toContain('rst:0x1');
  });

  it('returns early as soon as the pattern arrives', async () => {
    const { session, connection } = await openSession();
    setTimeout(() => connection.emit('boot\nready>\n'), 20);
    const started = Date.now();
    const result = await session.read({ sinceCursor: 0, waitMs: 5000, until: 'ready>' });
    expect(result.matched?.line).toBe('ready>');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('waits out the poll and reports no match rather than failing', async () => {
    const { session, connection } = await openSession();
    connection.emit('nothing useful\n');
    const result = await session.read({ sinceCursor: 0, waitMs: 40, until: 'never' });
    expect(result.matched).toBeUndefined();
    expect(result.lines).toEqual(['nothing useful']);
  });

  it('rejects a pattern that is not a regular expression', async () => {
    const { session } = await openSession();
    await expect(session.read({ until: '([unclosed' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });
});

describe('long polling', () => {
  it('returns as soon as output arrives', async () => {
    const { session, connection } = await openSession();
    setTimeout(() => connection.emit('late line\n'), 25);
    const started = Date.now();
    const result = await session.read({ sinceCursor: 0, waitMs: 5000 });
    expect(result.lines).toEqual(['late line']);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('returns empty when nothing arrives before the deadline', async () => {
    const { session } = await openSession();
    const started = Date.now();
    const result = await session.read({ sinceCursor: 0, waitMs: 40 });
    expect(result.lines).toEqual([]);
    expect(result.partial).toBe('');
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
  });

  it('does not wait at all once the session is no longer open', async () => {
    const { session } = await openSession();
    await session.close();
    const started = Date.now();
    const result = await session.read({ sinceCursor: 0, waitMs: 5000 });
    expect(result.state).toBe('closed');
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('suspend and resume', () => {
  it('keeps the buffer and the cursor across a suspension', async () => {
    const { session, connection } = await openSession();
    connection.emit('before flash\n');
    await session.suspend();
    expect(session.currentState).toBe('suspended');

    const buffered = await session.read({ sinceCursor: 0 });
    expect(buffered.lines).toEqual(['before flash']);

    await session.resume();
    expect(session.currentState).toBe('open');
    expect(session.info().cursor).toBe(buffered.cursor);
  });

  it('records the transitions so a reader can see the reset happened', async () => {
    const { session, connection } = await openSession();
    await session.read({ sinceCursor: 0 });
    await session.suspend();
    await session.resume();

    const result = await session.read({ sinceCursor: 0 });
    expect(result.events.map((e) => e.type)).toEqual(['suspended', 'resumed']);
    expect(connection.isOpen).toBe(false);
  });

  it('reports each event once rather than on every poll', async () => {
    const { session } = await openSession();
    const first = await session.read({ sinceCursor: 0 });
    expect(first.events.map((e) => e.type)).toEqual(['opened']);
    const second = await session.read({ sinceCursor: 0 });
    expect(second.events).toEqual([]);
  });

  it('keeps retrying while a reset board re-enumerates', async () => {
    const { session, backend } = await openSession();
    await session.suspend();
    // The board is still coming back on the USB bus for the first few tries.
    backend.failOpens(3, 'ENOENT');
    await session.resume();
    expect(session.currentState).toBe('open');
    expect(backend.attempts.length).toBe(5);
  });

  it('gives up with an actionable error when the board never returns', async () => {
    const backend = new FakeSerialBackend();
    let clock = 0;
    const session = new SerialSession({
      id: 'session-1',
      port: '/dev/cu.usbmodem1101',
      options: { baud: 115_200 },
      backend,
      logger: silentLogger(),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    await session.start();
    await session.suspend();
    backend.failOpens(100, 'ENOENT');

    await expect(session.resume()).rejects.toMatchObject({ code: 'PORT_OPEN_FAILED' });
    expect(session.currentState).toBe('error');
  });

  it('aborts and keeps state closed when close() runs while resume() is sleeping', async () => {
    const backend = new FakeSerialBackend();
    let releaseSleep: (() => void) | undefined;
    const session = new SerialSession({
      id: 'session-1',
      port: '/dev/cu.usbmodem1101',
      options: { baud: 115_200 },
      backend,
      logger: silentLogger(),
      sleep: () =>
        new Promise<void>((resolve) => {
          releaseSleep = resolve;
        }),
    });
    await session.start();
    await session.suspend();
    backend.failOpens(1, 'ENOENT');

    const resuming = session.resume();
    await vi.waitFor(() => expect(releaseSleep).toBeDefined());
    const attemptsBeforeClose = backend.attempts.length;

    await session.close();
    releaseSleep?.();
    await resuming;

    expect(session.currentState).toBe('closed');
    expect(backend.attempts.length).toBe(attemptsBeforeClose);
  });

  it('closes the newly opened connection and keeps state closed when close() runs mid-connect', async () => {
    const inner = new FakeSerialBackend();
    let gateOpen: (() => void) | undefined;
    const backend: typeof inner = Object.create(inner);
    backend.open = async (port, options) => {
      if (gateOpen === undefined && inner.attempts.length >= 1) {
        await new Promise<void>((resolve) => {
          gateOpen = resolve;
        });
      }
      return inner.open(port, options);
    };

    const session = new SerialSession({
      id: 'session-1',
      port: '/dev/cu.usbmodem1101',
      options: { baud: 115_200 },
      backend,
      logger: silentLogger(),
    });
    await session.start();
    await session.suspend();

    const resuming = session.resume();
    await vi.waitFor(() => expect(gateOpen).toBeDefined());

    await session.close();
    gateOpen?.();
    await resuming;

    expect(session.currentState).toBe('closed');
    expect(inner.latest().isOpen).toBe(false);
  });
});

describe('a device that disappears mid-session', () => {
  it('moves to error, keeps what it captured, and says so', async () => {
    const { session, connection } = await openSession();
    connection.emit('boot ok\n');
    connection.disconnect('device disconnected');

    const result = await session.read({ sinceCursor: 0 });
    expect(result.state).toBe('error');
    expect(result.lines).toEqual(['boot ok']);
    expect(result.events.map((e) => e.type)).toContain('disconnected');
  });

  it('refuses a write with a code the caller can act on', async () => {
    const { session, connection } = await openSession();
    connection.disconnect();
    await expect(session.write(Buffer.from('x'))).rejects.toMatchObject({
      code: 'SERIAL_DISCONNECTED',
    });
  });
});

describe('opening a port that is not free', () => {
  it('surfaces a port held by another program as PORT_BUSY_EXTERNAL', async () => {
    const backend = new FakeSerialBackend();
    backend.failOpens(1, 'EBUSY');
    const session = new SerialSession({
      id: 'session-1',
      port: 'COM7',
      options: { baud: 9600 },
      backend,
      logger: silentLogger(),
    });
    await expect(session.start()).rejects.toMatchObject({ code: 'PORT_BUSY_EXTERNAL' });
  });
});
