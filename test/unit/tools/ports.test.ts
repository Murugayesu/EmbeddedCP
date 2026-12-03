/**
 * `port_list` for boards with no serial port.
 *
 * The cases come from real hardware: an STM32 running Keil's USB Memory example,
 * and an RP2040 in its bootloader, which Windows lists as a composite device.
 */

import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../src/core/config/schema.js';
import { silentLogger } from '../../../src/core/logging.js';
import type {
  PortEntry,
  ProbedUsbDevice,
  SerialPortEnumerator,
} from '../../../src/core/serial/enumerator.js';
import { createRegistrar } from '../../../src/mcp/registrar.js';
import { registerPortTools } from '../../../src/tools/ports.js';
import { createFakeServer } from '../../helpers/fake-mcp-server.js';

interface Result {
  structuredContent?: { data?: { ports: unknown[]; noSerialPort?: unknown[]; hint?: string } };
  content?: Array<{ text?: string }>;
}

const com13 = {
  path: 'COM13',
  key: 'com13',
  friendlyName: 'CH340',
  vendorId: '1a86',
  productId: '7523',
  likelyBoard: true,
  driver: { status: 'ok' },
  source: ['serialport'],
} as PortEntry;

async function listPorts(
  ports: PortEntry[],
  usb: ProbedUsbDevice[],
  probeIssue?: string,
): Promise<Result> {
  const fake = createFakeServer();
  const reg = createRegistrar({
    server: fake.server,
    config: ConfigSchema.parse({}),
    logger: silentLogger(),
  });
  const enumerator = {
    list: async () => ports,
    backendStatus: async () => ({ native: 'available' }),
    usbDevices: async () => usb,
    devicesWithoutPorts: async () => [],
    emptyListHint: async () => undefined,
    probeIssue: () => probeIssue,
  } as unknown as SerialPortEnumerator;
  registerPortTools(reg, { enumerator });
  const tool = fake.tools.get('port_list');
  if (!tool) throw new Error('port_list was not registered');
  return (await tool.call({})) as Result;
}

describe('port_list with hardware that has no serial port', () => {
  it('explains when OS probing failed instead of claiming no board is connected', async () => {
    const result = await listPorts([], [], 'PnP service unavailable');
    expect(result.structuredContent?.data?.hint).toContain('PnP service unavailable');
    expect(result.content?.[0]?.text).toContain('port list may be incomplete');
  });

  it('warns that additional boards may be missing when a known port still works', async () => {
    const result = await listPorts([com13], [], 'PnP service unavailable');
    expect(result.structuredContent?.data?.ports).toHaveLength(1);
    expect(result.structuredContent?.data?.hint).toContain('PnP service unavailable');
    expect(result.content?.[0]?.text).toContain('additional boards may be missing');
  });

  it('reports a connected STM32 running a USB storage example', async () => {
    const result = await listPorts(
      [com13],
      [{ description: 'USB Mass Storage', vendorId: 'c251', productId: '1c03' }],
    );
    const text = result.content?.[0]?.text ?? '';

    expect(text).toContain('Connected, no serial port:');
    expect(text).toContain('Keil USB Memory example firmware');
    expect(text).toContain('c251:1c03');
  });

  it('shows one row for a composite board that Windows lists per interface', async () => {
    const boot = { description: 'RP2 Boot', vendorId: '2e8a', productId: '0003' };
    const result = await listPorts([], [boot, { ...boot }, { ...boot }]);

    expect(result.structuredContent?.data?.noSerialPort).toHaveLength(1);
  });

  it('does not repeat a board that already has a serial port', async () => {
    const result = await listPorts(
      [com13],
      [{ description: 'CH340', vendorId: '1a86', productId: '7523' }],
    );

    expect(result.structuredContent?.data?.ports).toHaveLength(1);
    expect(result.structuredContent?.data?.noSerialPort).toBeUndefined();
  });

  it('leaves out ordinary USB hardware such as a keyboard', async () => {
    const result = await listPorts(
      [com13],
      [{ description: 'Keyboard', vendorId: '1a2c', productId: '95f4' }],
    );

    expect(result.structuredContent?.data?.noSerialPort).toBeUndefined();
  });

  it('leaves faulted devices to the driver diagnosis rather than listing them twice', async () => {
    const result = await listPorts(
      [],
      [
        {
          description: 'CH340',
          vendorId: '1a86',
          productId: '7522',
          problem: { code: '28', explanation: 'no driver', driverMissing: true },
        },
      ],
    );

    expect(result.structuredContent?.data?.noSerialPort).toBeUndefined();
  });

  it('reports OS probe fallback accurately when native backend is unavailable and no ports are found', async () => {
    const fake = createFakeServer();
    const reg = createRegistrar({
      server: fake.server,
      config: ConfigSchema.parse({}),
      logger: silentLogger(),
    });
    const enumerator = {
      list: async () => [],
      backendStatus: async () => ({ native: 'unavailable', detail: 'missing prebuild' }),
      usbDevices: async () => [],
      devicesWithoutPorts: async () => [],
      emptyListHint: async () => undefined,
    } as unknown as SerialPortEnumerator;
    registerPortTools(reg, { enumerator });
    const tool = fake.tools.get('port_list');
    if (!tool) throw new Error('port_list was not registered');
    const result = (await tool.call({})) as Result & {
      structuredContent?: { data?: { hint?: string } };
    };
    const hint = result.structuredContent?.data?.hint ?? '';
    expect(hint).toContain('OS probe found no ports');
    expect(hint).not.toContain('no ports can be listed');
  });
});
