/**
 * Session taps.
 *
 * A tap exists so telemetry can watch a session without calling read(), which
 * consumes events. The guarantee under test is therefore twofold: the tap sees
 * everything, and the session behaves byte-for-byte as if it were absent.
 */

import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';
import { SerialSession } from '../../../../src/core/serial/session.js';
import type { SessionEvent, SessionState, SessionTap } from '../../../../src/core/serial/types.js';

async function openSession(bufferBytes = 4096) {
  const backend = new FakeSerialBackend();
  let clock = 1000;
  const session = new SerialSession({
    id: 'session-1',
    port: '/dev/cu.usbmodem1101',
    options: { baud: 115_200, bufferBytes },
    backend,
    logger: silentLogger(),
    now: () => clock,
    sleep: async () => {},
  });
  await session.start();
  return {
    backend,
    session,
    connection: backend.latest(),
    setClock: (t: number) => {
      clock = t;
    },
  };
}

function recorder() {
  const chunks: Array<{ text: string; at: number }> = [];
  const events: Array<{ type: SessionEvent['type']; state: SessionState }> = [];
  let retired = 0;
  const tap: SessionTap = {
    onData: (chunk, at) => chunks.push({ text: chunk.toString('utf8'), at }),
    onEvent: (event, state) => events.push({ type: event.type, state }),
    onRetired: () => {
      retired++;
    },
  };
  return { tap, chunks, events, retired: () => retired };
}

async function script(session: SerialSession, connection: { emit(c: string): void }) {
  connection.emit('alpha\nbe');
  connection.emit('ta\n');
  await session.suspend();
  await session.resume();
  connection.emit('x'.repeat(5000));
  connection.emit('tail\n');
  return [
    await session.read({ sinceCursor: 0 }),
    await session.read({ sinceCursor: 3 }),
    await session.read(),
  ];
}

describe('tapping a session', () => {
  it('leaves serial_read output, cursor, dropped and events identical', async () => {
    const plain = await openSession();
    const tapped = await openSession();
    tapped.session.tap(recorder().tap);

    expect(await script(tapped.session, tapped.connection)).toEqual(
      await script(plain.session, plain.connection),
    );
  });

  it('delivers each chunk with the timestamp stored as lastDataAt', async () => {
    const { session, connection, setClock } = await openSession();
    const rec = recorder();
    session.tap(rec.tap);
    setClock(2500);
    connection.emit('hello\n');
    expect(rec.chunks).toEqual([{ text: 'hello\n', at: 2500 }]);
    expect(session.info().lastDataAt).toBe(2500);
  });

  it('survives a tap that throws without disturbing reads or other taps', async () => {
    const { session, connection } = await openSession();
    const rec = recorder();
    session.tap({
      onData: () => {
        throw new Error('boom');
      },
      onEvent: () => {
        throw new Error('boom');
      },
      onRetired: () => {
        throw new Error('boom');
      },
    });
    session.tap(rec.tap);

    connection.emit('line\n');
    await session.suspend();
    session.retire();

    expect(rec.chunks).toHaveLength(1);
    expect(rec.events.map((e) => e.type)).toEqual(['suspended']);
    expect(rec.retired()).toBe(1);
    const result = await session.read({ sinceCursor: 0 });
    expect(result.lines).toEqual(['line']);
  });

  it('reports suspended, resumed, closed and disconnected with the state already updated', async () => {
    const first = await openSession();
    const rec = recorder();
    first.session.tap(rec.tap);
    await first.session.suspend();
    await first.session.resume();
    await first.session.close();
    expect(rec.events).toEqual([
      { type: 'suspended', state: 'suspended' },
      { type: 'resumed', state: 'open' },
      { type: 'closed', state: 'closed' },
    ]);

    const second = await openSession();
    const lost = recorder();
    second.session.tap(lost.tap);
    second.connection.disconnect();
    expect(lost.events).toEqual([{ type: 'disconnected', state: 'error' }]);
  });

  it('still hands every event to read() exactly once', async () => {
    const { session } = await openSession();
    session.tap(recorder().tap);
    await session.suspend();
    const first = await session.read();
    const second = await session.read();
    expect(first.events.map((e) => e.type)).toEqual(['opened', 'suspended']);
    expect(second.events).toEqual([]);
  });

  it('returns a copy of the retained bytes from buffered()', async () => {
    const { session, connection } = await openSession(8);
    const handle = session.tap(recorder().tap);
    connection.emit('0123456789');
    const bytes = handle.buffered();
    expect(bytes.toString('utf8')).toBe('23456789');
    bytes.fill(0);
    expect(handle.buffered().toString('utf8')).toBe('23456789');
  });

  it('retires each tap once and forgets it afterwards', async () => {
    const { session, connection } = await openSession();
    const rec = recorder();
    session.tap(rec.tap);
    session.retire();
    session.retire();
    connection.emit('late\n');
    expect(rec.retired()).toBe(1);
    expect(rec.chunks).toEqual([]);
  });
});

describe('tapping through the manager', () => {
  function harness() {
    let clock = 0;
    const backend = new FakeSerialBackend();
    const manager = new SerialSessionManager({
      config: ConfigSchema.parse({ serial: { idleTtlMs: 10_000 } }),
      logger: silentLogger(),
      backends: [backend],
      now: () => clock,
    });
    return { backend, manager, advance: (ms: number) => (clock += ms) };
  }

  it('throws SESSION_NOT_FOUND for an unknown id', () => {
    const { manager } = harness();
    expect(() => manager.tap('nope', recorder().tap)).toThrowError(
      expect.objectContaining({ code: 'SESSION_NOT_FOUND' }),
    );
  });

  it('retires the tap when the sweeper forgets a closed session', async () => {
    const { manager, advance } = harness();
    const info = await manager.open('/dev/cu.usbmodem1', { baud: 115_200 });
    const rec = recorder();
    manager.tap(info.sessionId, rec.tap);
    await manager.close(info.sessionId);
    expect(rec.retired()).toBe(0);

    advance(11_000);
    await manager.sweepIdle();
    expect(manager.list()).toHaveLength(0);
    expect(rec.retired()).toBe(1);
  });

  it('retires every tap on closeAll', async () => {
    const { manager } = harness();
    const info = await manager.open('/dev/cu.usbmodem1', { baud: 115_200 });
    const rec = recorder();
    manager.tap(info.sessionId, rec.tap);
    await manager.closeAll();
    expect(rec.events.map((e) => e.type)).toEqual(['closed']);
    expect(rec.retired()).toBe(1);
  });

  it('refreshes the idle timer through touch and rejects an unknown id', async () => {
    const { manager, advance } = harness();
    const info = await manager.open('/dev/cu.usbmodem1', { baud: 115_200 });
    advance(6000);
    manager.touch(info.sessionId);
    advance(6000);
    await manager.sweepIdle();
    expect(manager.list()[0]?.state).toBe('open');
    expect(() => manager.touch('nope')).toThrowError(
      expect.objectContaining({ code: 'SESSION_NOT_FOUND' }),
    );
  });
});
