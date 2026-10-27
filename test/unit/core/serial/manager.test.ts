import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';

interface Harness {
  manager: SerialSessionManager;
  backend: FakeSerialBackend;
  advance(ms: number): void;
}

function harness(overrides: Record<string, unknown> = {}): Harness {
  const backend = new FakeSerialBackend();
  let clock = 1_000_000;
  const manager = new SerialSessionManager({
    config: ConfigSchema.parse(overrides),
    logger: silentLogger(),
    backends: [backend],
    now: () => clock,
  });
  return {
    manager,
    backend,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('session limits', () => {
  it('refuses to open more than maxSessions', async () => {
    const { manager } = harness({ serial: { maxSessions: 2 } });
    await manager.open('/dev/cu.usbmodem1', { baud: 115_200 });
    await manager.open('/dev/cu.usbmodem2', { baud: 115_200 });

    // Not PORT_BUSY: the port is free, we simply hold no more slots.
    await expect(manager.open('/dev/cu.usbmodem3', { baud: 115_200 })).rejects.toMatchObject({
      code: 'SESSION_LIMIT',
    });
    expect(manager.list()).toHaveLength(2);
  });

  it('frees a slot when a session is closed', async () => {
    const { manager } = harness({ serial: { maxSessions: 1 } });
    const first = await manager.open('/dev/cu.usbmodem1', { baud: 115_200 });
    await manager.close(first.sessionId);
    await expect(manager.open('/dev/cu.usbmodem2', { baud: 115_200 })).resolves.toMatchObject({
      state: 'open',
    });
  });

  it('refuses a second session on the same device under another spelling', async () => {
    // The dial-in and call-out nodes are one piece of hardware.
    const { manager } = harness();
    await manager.open('/dev/cu.usbserial-A1', { baud: 9600 });
    await expect(manager.open('/dev/tty.usbserial-A1', { baud: 9600 })).rejects.toMatchObject({
      code: 'PORT_BUSY',
    });
  });

  it('opens the call-out node when handed the dial-in one', async () => {
    // The dial-in node blocks until carrier detect, which a board never asserts.
    const { manager, backend } = harness();
    const info = await manager.open('/dev/tty.usbserial-A1', { baud: 9600 });
    expect(info.port).toBe('/dev/cu.usbserial-A1');
    expect(backend.attempts[0]?.port).toBe('/dev/cu.usbserial-A1');
  });

  it('rejects a port name that is not one', async () => {
    const { manager } = harness();
    await expect(manager.open('/etc/passwd; rm -rf /', { baud: 9600 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });
});

describe('the idle sweeper', () => {
  it('closes a session nobody has read or written', async () => {
    const { manager, backend, advance } = harness({ serial: { idleTtlMs: 10_000 } });
    await manager.open('/dev/cu.usbmodem1', { baud: 115_200 });

    advance(11_000);
    await manager.sweepIdle();

    expect(manager.list()[0]?.state).toBe('closed');
    expect(backend.latest().isOpen).toBe(false);
  });

  it('counts incoming data as idle, because nobody is reading it', async () => {
    // A board printing once a minute into a monitor no one polls is still
    // holding the port away from the next upload.
    const { manager, backend, advance } = harness({ serial: { idleTtlMs: 10_000 } });
    await manager.open('/dev/cu.usbmodem1', { baud: 115_200 });
    advance(6000);
    backend.latest().emit('still alive\n');
    advance(6000);

    await manager.sweepIdle();
    expect(manager.list()[0]?.state).toBe('closed');
  });

  it('leaves a session alone while it is being read', async () => {
    const { manager, advance } = harness({ serial: { idleTtlMs: 10_000 } });
    const info = await manager.open('/dev/cu.usbmodem1', { baud: 115_200 });
    advance(6000);
    await manager.read(info.sessionId);
    advance(6000);

    await manager.sweepIdle();
    expect(manager.list()[0]?.state).toBe('open');
  });

  it('forgets a closed session once its window has passed', async () => {
    const { manager, advance } = harness({ serial: { idleTtlMs: 10_000 } });
    const info = await manager.open('/dev/cu.usbmodem1', { baud: 115_200 });
    await manager.close(info.sessionId);

    // Still readable straight after closing: the tail of the log is the point.
    await expect(manager.read(info.sessionId)).resolves.toMatchObject({ state: 'closed' });

    advance(11_000);
    await manager.sweepIdle();
    expect(manager.list()).toHaveLength(0);
  });
});

describe('writing', () => {
  it('appends the session line ending', async () => {
    const { manager, backend } = harness();
    const info = await manager.open('/dev/cu.usbmodem1', { baud: 9600, newline: 'crlf' });
    const result = await manager.write(info.sessionId, 'AT');
    expect(backend.latest().writtenText).toBe('AT\r\n');
    expect(result.bytes).toBe(4);
  });

  it('lets a single call override the line ending', async () => {
    const { manager, backend } = harness();
    const info = await manager.open('/dev/cu.usbmodem1', { baud: 9600 });
    await manager.write(info.sessionId, 'raw', { newline: 'none' });
    expect(backend.latest().writtenText).toBe('raw');
  });

  it('sends hex payloads as bytes', async () => {
    const { manager, backend } = harness();
    const info = await manager.open('/dev/cu.usbmodem1', { baud: 9600 });
    await manager.write(info.sessionId, '48 65 6c 6c 6f', { hex: true });
    expect(backend.latest().writtenText).toBe('Hello');
  });

  it('rejects a hex payload that is not whole bytes', async () => {
    const { manager } = harness();
    const info = await manager.open('/dev/cu.usbmodem1', { baud: 9600 });
    await expect(manager.write(info.sessionId, 'abc', { hex: true })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });
});

describe('lookups and lifecycle', () => {
  it('reports SESSION_NOT_FOUND for an id it never issued', async () => {
    const { manager } = harness();
    await expect(manager.read('session-99')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  });

  it('finds a session by the canonical port key', async () => {
    const { manager } = harness();
    const info = await manager.open('COM7', { baud: 9600 });
    expect(manager.findByPortKey('com7')?.sessionId).toBe(info.sessionId);
    expect(manager.findByPortKey('com8')).toBeUndefined();
  });

  it('does not report a closed session as holding its port', async () => {
    const { manager } = harness();
    const info = await manager.open('COM7', { baud: 9600 });
    await manager.close(info.sessionId);
    expect(manager.findByPortKey('com7')).toBeUndefined();
  });

  it('closes everything on shutdown', async () => {
    const { manager, backend } = harness();
    await manager.open('/dev/cu.usbmodem1', { baud: 9600 });
    await manager.open('/dev/cu.usbmodem2', { baud: 9600 });
    await manager.closeAll();

    expect(manager.list()).toHaveLength(0);
    expect(backend.connections.every((c) => !c.isOpen)).toBe(true);
  });

  it('long-polls through the manager and returns when data arrives', async () => {
    const { manager, backend } = harness();
    const info = await manager.open('/dev/cu.usbmodem1', { baud: 9600 });
    setTimeout(() => backend.latest().emit('hello\n'), 20);

    const result = await manager.read(info.sessionId, { sinceCursor: 0, waitMs: 5000 });
    expect(result.lines).toEqual(['hello']);
  });
});

describe('backend resolution', () => {
  it('reports a clear error when nothing is available', async () => {
    const backend = new FakeSerialBackend();
    backend.setAvailable(false);
    const manager = new SerialSessionManager({
      config: ConfigSchema.parse({}),
      logger: silentLogger(),
      backends: [backend],
    });
    await expect(manager.open('COM7', { baud: 9600 })).rejects.toMatchObject({
      code: 'SERIAL_BACKEND_UNAVAILABLE',
    });
  });

  it('will not substitute another backend for an explicit choice', async () => {
    const manager = new SerialSessionManager({
      config: ConfigSchema.parse({ serial: { backend: 'native' } }),
      logger: silentLogger(),
      backends: [new FakeSerialBackend()],
    });
    await expect(manager.open('COM7', { baud: 9600 })).rejects.toMatchObject({
      code: 'SERIAL_BACKEND_UNAVAILABLE',
    });
  });
});
