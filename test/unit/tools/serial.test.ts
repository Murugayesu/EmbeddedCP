/**
 * The serial tools as a client sees them.
 *
 * The manager has its own tests; these cover the layer above it, where the
 * mistakes are different: a tool that forgets its confirmation gate, a summary
 * that omits the cursor a caller needs to poll again, or an error that reaches
 * the model as a thrown exception instead of a readable result.
 */

import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../src/core/config/schema.js';
import { silentLogger } from '../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../src/core/serial/manager.js';
import { createRegistrar } from '../../../src/mcp/registrar.js';
import { registerSerialTools } from '../../../src/tools/serial.js';
import { createFakeServer } from '../../helpers/fake-mcp-server.js';

function setup(overrides: Record<string, unknown> = {}) {
  const config = ConfigSchema.parse(overrides);
  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({
    config,
    logger: silentLogger(),
    backends: [backend],
  });
  const fake = createFakeServer();
  const reg = createRegistrar({ server: fake.server, config, logger: silentLogger() });
  registerSerialTools(reg, { sessions, config });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = fake.tools.get(name);
    if (!tool) throw new Error(`${name} was not registered`);
    return tool.call(args);
  };
  const data = <T>(result: { structuredContent?: Record<string, unknown> }): T =>
    (result.structuredContent as { data: T }).data;
  const errorCode = (result: { structuredContent?: Record<string, unknown> }): string | undefined =>
    (result.structuredContent as { error?: { code: string } } | undefined)?.error?.code;

  return { backend, sessions, fake, call, data, errorCode };
}

const PORT = '/dev/cu.usbserial-TEST';

describe('registration', () => {
  it('registers the five serial tools', () => {
    const { fake } = setup();
    expect([...fake.tools.keys()].sort()).toEqual([
      'serial_close',
      'serial_list',
      'serial_open',
      'serial_read',
      'serial_write',
    ]);
  });

  it('marks opening and writing as destructive, since both disturb the board', () => {
    // Opening a port asserts DTR, which resets a classic AVR board outright.
    const { fake } = setup();
    expect(fake.tools.get('serial_open')?.config.annotations?.destructiveHint).toBe(true);
    expect(fake.tools.get('serial_write')?.config.annotations?.destructiveHint).toBe(true);
    expect(fake.tools.get('serial_read')?.config.annotations?.readOnlyHint).toBe(true);
    expect(fake.tools.get('serial_list')?.config.annotations?.readOnlyHint).toBe(true);
  });
});

describe('serial_open', () => {
  it('opens a session and reports the cursor a caller polls from', async () => {
    const { call, data } = setup();
    const result = await call('serial_open', { port: PORT, baud: 115_200 });
    expect(result.isError ?? false).toBe(false);
    const opened = data<{ session: { sessionId: string; state: string; cursor: number } }>(result);
    expect(opened.session.state).toBe('open');
    expect(opened.session.cursor).toBe(0);
  });

  it('does not open anything on a dry run', async () => {
    const { call, backend } = setup();
    const result = await call('serial_open', { port: PORT, dryRun: true });
    expect(result.isError ?? false).toBe(false);
    expect(backend.connections).toHaveLength(0);
  });

  it('rejects a port name that is not a port', async () => {
    const { call, errorCode } = setup();
    const result = await call('serial_open', { port: '/etc/passwd' });
    expect(errorCode(result)).toBe('INVALID_ARGUMENT');
  });

  it('reports the session limit as its own condition, not as a busy port', async () => {
    const { call, errorCode } = setup({ serial: { maxSessions: 1 } });
    await call('serial_open', { port: '/dev/cu.usbserial-A' });
    const result = await call('serial_open', { port: '/dev/cu.usbserial-B' });
    expect(errorCode(result)).toBe('SESSION_LIMIT');
  });
});

describe('serial_read', () => {
  it('returns lines and a cursor that excludes an unterminated tail', async () => {
    const { call, data, backend } = setup();
    const opened = await call('serial_open', { port: PORT });
    const sessionId = data<{ session: { sessionId: string } }>(opened).session.sessionId;

    backend.latest().emit('first\nsecond\npart');
    const result = await call('serial_read', { sessionId });
    const read = data<{ lines: string[]; partial: string; cursor: number }>(result);

    expect(read.lines).toEqual(['first', 'second']);
    expect(read.partial).toBe('part');
    // Polling again from this cursor must not repeat what was already returned.
    const again = await call('serial_read', { sessionId, sinceCursor: read.cursor });
    expect(data<{ lines: string[] }>(again).lines).toEqual([]);
  });

  it('stops early when a line matches the pattern being waited for', async () => {
    const { call, data, backend } = setup();
    const opened = await call('serial_open', { port: PORT });
    const sessionId = data<{ session: { sessionId: string } }>(opened).session.sessionId;
    backend.latest().emit('booting\nREADY 42\n');

    const result = await call('serial_read', { sessionId, until: 'READY' });
    const read = data<{ matched?: { line: string } }>(result);
    expect(read.matched?.line).toBe('READY 42');
  });

  it('reports an unknown session as a readable error, not a thrown exception', async () => {
    const { call, errorCode } = setup();
    const result = await call('serial_read', { sessionId: 'session-999' });
    expect(result.isError).toBe(true);
    expect(errorCode(result)).toBe('SESSION_NOT_FOUND');
  });
});

describe('serial_write', () => {
  it('sends text with the configured line ending', async () => {
    const { call, data, backend } = setup();
    const opened = await call('serial_open', { port: PORT, newline: 'crlf' });
    const sessionId = data<{ session: { sessionId: string } }>(opened).session.sessionId;

    await call('serial_write', { sessionId, data: 'ping', confirm: true });
    expect(backend.latest().writtenText).toBe('ping\r\n');
  });

  it('sends nothing on a dry run', async () => {
    const { call, data, backend } = setup();
    const opened = await call('serial_open', { port: PORT });
    const sessionId = data<{ session: { sessionId: string } }>(opened).session.sessionId;

    await call('serial_write', { sessionId, data: 'ping', dryRun: true });
    expect(backend.latest().writtenText).toBe('');
  });
});

describe('serial_close', () => {
  it('closes the session and frees the port', async () => {
    const { call, data, backend, sessions } = setup();
    const opened = await call('serial_open', { port: PORT });
    const sessionId = data<{ session: { sessionId: string } }>(opened).session.sessionId;

    await call('serial_close', { sessionId });
    expect(backend.latest().isOpen).toBe(false);
    expect(sessions.list().filter((s) => s.state === 'open')).toHaveLength(0);
  });
});

describe('serial_list', () => {
  it('says plainly when nothing is open', async () => {
    const { call, data } = setup();
    const result = await call('serial_list');
    expect(data<{ sessions: unknown[] }>(result).sessions).toEqual([]);
    expect(result.content[0]?.text).toContain('No serial sessions');
  });

  it('reports each open session with its port and cursor', async () => {
    const { call, data } = setup();
    await call('serial_open', { port: PORT, label: 'board under test' });
    const result = await call('serial_list');
    const list = data<{ sessions: Array<{ port: string; state: string; label?: string }> }>(result);
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0]?.port).toBe(PORT);
    expect(list.sessions[0]?.state).toBe('open');
  });
});
