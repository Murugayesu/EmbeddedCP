/**
 * What serial_open tells a caller about resetting the board.
 *
 * The finding: a XIAO ESP32-C3 reset on open with dtr:false while the tool said
 * it would not. Ports here come from a stub enumerator, never a real one.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigSchema } from '../../../src/core/config/schema.js';
import { silentLogger } from '../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../src/core/serial/backends/fake.js';
import type { PortEntry } from '../../../src/core/serial/enumerator.js';
import { SerialSessionManager } from '../../../src/core/serial/manager.js';
import { createRegistrar } from '../../../src/mcp/registrar.js';
import { registerSerialTools, type SerialToolDeps } from '../../../src/tools/serial.js';
import { createFakeServer } from '../../helpers/fake-mcp-server.js';

const CU = '/dev/cu.usbmodem1101';

function entry(vendorId: string, productId: string, path = CU, aliases?: string[]): PortEntry {
  return {
    path,
    key: `dev:${path.replace(/^\/dev\/(?:cu|tty)\./, '').toLowerCase()}`,
    friendlyName: 'test',
    vendorId,
    productId,
    ...(aliases ? { aliases } : {}),
    likelyBoard: true,
    driver: { status: 'ok' },
    source: [],
  } as PortEntry;
}

function setup(enumerator?: SerialToolDeps['enumerator'], calls: string[] = []) {
  const config = ConfigSchema.parse({});
  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({
    config,
    logger: silentLogger(),
    backends: [backend],
  });
  const realOpen = sessions.open.bind(sessions);
  sessions.open = async (...args) => {
    calls.push('open');
    return realOpen(...args);
  };
  const fake = createFakeServer();
  const reg = createRegistrar({ server: fake.server, config, logger: silentLogger() });
  registerSerialTools(reg, { sessions, config, ...(enumerator ? { enumerator } : {}) });
  const open = async (args: Record<string, unknown>) => {
    const tool = fake.tools.get('serial_open');
    if (!tool) throw new Error('serial_open was not registered');
    const result = await tool.call(args);
    const data = (result.structuredContent as { data: Record<string, unknown> }).data;
    return { data, text: result.content[0]?.text ?? '', isError: result.isError ?? false };
  };
  return { backend, fake, open };
}

const stub = (...entries: PortEntry[]): SerialToolDeps['enumerator'] => ({
  list: async () => entries,
});

afterEach(() => vi.useRealTimers());

describe('serial_open reset reporting', () => {
  it('reports a reset on USB-Serial-JTAG even with dtr:false and rts:false', async () => {
    const { open } = setup(stub(entry('303a', '1001')));
    const { data, text } = await open({ port: CU, dtr: false, rts: false });
    expect(data.resetLikely).toBe(true);
    expect(text).toContain('even with dtr:false');
  });

  it.each([
    ['a Pico running MicroPython', '2e8a', '0005'],
    ['a Leonardo', '2341', '8036'],
  ])('reports unknown for %s, with and without dtr:false', async (_name, vid, pid) => {
    const { open } = setup(stub(entry(vid, pid)));
    expect((await open({ port: CU, dtr: false })).data.resetLikely).toBe('unknown');
    const second = setup(stub(entry(vid, pid)));
    expect((await second.open({ port: CU })).data.resetLikely).toBe('unknown');
  });

  it('says a CP2102 is not reset with dtr:false, and adds no reset text', async () => {
    const { open } = setup(stub(entry('10c4', 'ea60')));
    const { data, text } = await open({ port: CU, dtr: false });
    expect(data.resetLikely).toBe(false);
    expect(text).not.toMatch(/reset/i);
  });

  it('says a CP2102 is reset with the default DTR', async () => {
    const { open } = setup(stub(entry('10c4', 'ea60')));
    const { data, text } = await open({ port: CU });
    expect(data.resetLikely).toBe(true);
    expect(text).toContain(String(data.resetReason));
  });

  it('reports unknown for a port the enumerator does not list', async () => {
    const { open } = setup(stub(entry('303a', '1001', '/dev/cu.other')));
    expect((await open({ port: CU, dtr: false })).data.resetLikely).toBe('unknown');
  });

  it('reports unknown when no enumerator is configured', async () => {
    const { open } = setup();
    expect((await open({ port: CU, dtr: false })).data.resetLikely).toBe('unknown');
  });

  it('matches the tty spelling of a port the enumerator lists as cu', async () => {
    const { open } = setup(stub(entry('303a', '1001')));
    const { data } = await open({ port: '/dev/tty.usbmodem1101', dtr: false });
    expect(data.resetLikely).toBe(true);
  });

  it('matches a port by one of its aliases', async () => {
    const alias = '/dev/serial/by-id/usb-Espressif_USB_JTAG-if00';
    const { open } = setup(stub(entry('303a', '1001', '/dev/ttyACM0', [alias])));
    expect((await open({ port: alias, dtr: false })).data.resetLikely).toBe(true);
  });

  it('still opens the session when the lookup rejects', async () => {
    const { open, backend } = setup({
      list: async () => {
        throw new Error('probe failed');
      },
    });
    const { data, isError } = await open({ port: CU, dtr: false });
    expect(isError).toBe(false);
    expect(data.resetLikely).toBe('unknown');
    expect(backend.connections).toHaveLength(1);
  });

  it('still opens the session when the lookup never resolves', async () => {
    vi.useFakeTimers();
    const { open, backend } = setup({ list: () => new Promise<PortEntry[]>(() => {}) });
    const pending = open({ port: CU, dtr: false });
    await vi.advanceTimersByTimeAsync(1500);
    const { data } = await pending;
    expect(data.resetLikely).toBe('unknown');
    expect(backend.connections).toHaveLength(1);
  });

  it('looks the port up before it opens it', async () => {
    const calls: string[] = [];
    const { open } = setup(
      {
        list: async () => {
          calls.push('list');
          return [];
        },
      },
      calls,
    );
    await open({ port: CU });
    expect(calls).toEqual(['list', 'open']);
  });

  it('reports the risk on a dry run and opens nothing', async () => {
    const { open, backend } = setup(stub(entry('303a', '1001')));
    const { data, text } = await open({ port: CU, dtr: false, dryRun: true });
    const plan = data.dryRun as { resetLikely: unknown; resetReason: string };
    expect(plan.resetLikely).toBe(true);
    expect(text).toContain(plan.resetReason);
    expect(backend.connections).toHaveLength(0);
  });
});

describe('serial_open description', () => {
  it('states that dtr:false does not avoid a reset on native USB boards', () => {
    const { fake } = setup();
    const description = fake.tools.get('serial_open')?.config.description ?? '';
    expect(description).toContain('does not avoid a reset on');
    expect(description).toContain('USB-Serial-JTAG');
    expect(description).toContain('USB-to-UART bridge');
  });
});
