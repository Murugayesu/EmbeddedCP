/**
 * Port listing, the first thing anyone asks for.
 *
 * An empty list is a normal answer, not an error: no board is plugged in. The
 * distinction that matters is between "nothing connected" and "something
 * connected that this machine cannot talk to", so the result says which of
 * those it is.
 *
 * Plenty of real boards have no serial port at all: a Pico or XIAO in its
 * bootloader, an STM32 running a USB mass-storage example, a debug probe. A list
 * of serial ports alone reads as "not connected" for all of them, which is how a
 * connected STM32 went unreported on real hardware, so they are listed apart.
 */

import { z } from 'zod';
import type {
  PortEntry,
  SerialPortEnumerator,
  UnattachedDevice,
} from '../core/serial/enumerator.js';
import {
  describeDevice,
  isKnownDevVendor,
  lookupUsb,
  normalizeId,
} from '../core/serial/usb-ids.js';
import type { ToolRegistrar } from '../mcp/registrar.js';

export interface PortToolDeps {
  enumerator: SerialPortEnumerator;
}

/** Development hardware that is connected and working, with no serial port to open. */
interface PortlessBoard {
  description: string;
  vendorId: string;
  productId: string;
  serialNumber?: string;
}

interface PortListData {
  ports: PortEntry[];
  noSerialPort?: PortlessBoard[];
  backend: { native: string; detail?: string };
  /** Hardware attached with no port, which is a different answer from "nothing". */
  unattached?: UnattachedDevice[];
  hint?: string;
}

export function registerPortTools(reg: ToolRegistrar, deps: PortToolDeps): void {
  reg.tool({
    name: 'port_list',
    title: 'List serial ports',
    output: z.object({
      ports: z.array(
        z.object({
          path: z.string(),
          key: z.string(),
          friendlyName: z.string(),
          vendorId: z.string().optional(),
          productId: z.string().optional(),
          serialNumber: z.string().optional(),
          manufacturer: z.string().optional(),
          locationId: z.string().optional(),
          aliases: z.array(z.string()).optional(),
          chip: z.string().optional(),
          commonBoards: z.array(z.string()).optional(),
          likelyBoard: z.boolean(),
          driver: z.object({
            status: z.enum(['ok', 'missing', 'error', 'unknown']),
            hint: z.string().optional(),
            url: z.string().optional(),
          }),
          source: z.array(z.string()),
        }),
      ),
      noSerialPort: z
        .array(
          z.object({
            description: z.string(),
            vendorId: z.string(),
            productId: z.string(),
            serialNumber: z.string().optional(),
          }),
        )
        .optional(),
      backend: z.object({
        native: z.enum(['available', 'unavailable']),
        detail: z.string().optional(),
      }),
      unattached: z
        .array(
          z.object({
            description: z.string(),
            vendorId: z.string().optional(),
            productId: z.string().optional(),
            serialNumber: z.string().optional(),
            chip: z.string().optional(),
            commonBoards: z.array(z.string()).optional(),
            reason: z.string(),
            driver: z.object({
              status: z.enum(['ok', 'missing', 'error', 'unknown']),
              hint: z.string().optional(),
              url: z.string().optional(),
            }),
            remediation: z.array(z.string()),
            source: z.enum(['windows-pnp', 'macos-usb', 'linux-sysfs']),
          }),
        )
        .optional(),
      hint: z.string().optional(),
    }),
    description:
      'Lists the serial ports on this machine, with the USB chip and likely board for each, ' +
      'plus development boards that are connected but have no serial port, such as a board in ' +
      'its bootloader. Returns an empty list when no board is connected, which is not an error.',
    input: z.object({
      includeAll: z
        .boolean()
        .optional()
        .describe('Include Bluetooth and console pseudo-ports that are never development boards.'),
      refresh: z.boolean().optional().describe('Bypass the short enumeration cache.'),
    }),
    summarize: (data: PortListData) => {
      if (data.ports.length === 0) {
        return [
          'No serial ports found.',
          ...(data.unattached ?? []).map((d) => `- ${d.description}: ${d.reason}`),
          ...portlessLines(data),
          data.hint ?? 'Connect a board over USB, then list the ports again.',
        ].join('\n');
      }
      const lines = data.ports.map((p) => {
        const bits = [p.path, p.friendlyName];
        if (p.serialNumber) bits.push(`serial ${p.serialNumber}`);
        if (p.aliases?.length) bits.push(`also ${p.aliases.join(', ')}`);
        return `- ${bits.join(' — ')}`;
      });
      return [
        `${data.ports.length} serial port(s):`,
        ...lines,
        ...portlessLines(data),
        ...(data.hint ? [data.hint] : []),
      ].join('\n');
    },
    handler: async (args, ctx): Promise<PortListData> => {
      const ports = await deps.enumerator.list({
        includeAll: args.includeAll ?? false,
        refresh: args.refresh ?? false,
        signal: ctx.signal,
      });
      const backend = await deps.enumerator.backendStatus();

      const data: PortListData = { ports, backend };
      const noSerialPort = await boardsWithoutPorts(deps.enumerator, ports, ctx.signal);
      if (noSerialPort.length > 0) data.noSerialPort = noSerialPort;
      if (ports.length === 0) {
        const unattached = await deps.enumerator.devicesWithoutPorts({ signal: ctx.signal });
        if (unattached.length > 0) data.unattached = unattached;
        const probeIssue = deps.enumerator.probeIssue?.();
        data.hint =
          (await deps.enumerator.emptyListHint()) ??
          (probeIssue
            ? `The OS USB probe failed, so the port list may be incomplete: ${probeIssue}`
            : backend.native === 'available'
              ? 'No board is connected, or its USB driver is missing. Run embedded_doctor for driver diagnosis.'
              : 'The native serial backend could not be loaded and the OS probe found no ports. Run embedded_doctor for diagnosis.');
      } else {
        const probeIssue = deps.enumerator.probeIssue?.();
        if (probeIssue) {
          data.hint = `The OS USB probe failed, so additional boards may be missing: ${probeIssue}`;
        }
      }
      return data;
    },
  });
}

function portlessLines(data: PortListData): string[] {
  const boards = data.noSerialPort ?? [];
  if (boards.length === 0) return [];
  return [
    'Connected, no serial port:',
    ...boards.map((b) => `- ${b.description} (USB ${b.vendorId}:${b.productId})`),
  ];
}

/**
 * Attached hardware the USB probe knows and no port accounts for.
 *
 * Windows lists a composite device once for the parent and again per interface,
 * so one physical board arrives as several rows that share a vid:pid.
 */
async function boardsWithoutPorts(
  enumerator: SerialPortEnumerator,
  ports: PortEntry[],
  signal?: AbortSignal,
): Promise<PortlessBoard[]> {
  const withPort = new Set(
    ports.flatMap((p) => (p.vendorId && p.productId ? [`${p.vendorId}:${p.productId}`] : [])),
  );
  const found = new Map<string, PortlessBoard>();
  for (const device of await enumerator.usbDevices(signal ? { signal } : {})) {
    if (device.portPath || device.problem || !device.vendorId || !device.productId) continue;
    if (!isKnownDevVendor(device.vendorId, device.productId)) continue;
    const vendorId = normalizeId(device.vendorId);
    const productId = normalizeId(device.productId);
    const id = `${vendorId}:${productId}`;
    if (withPort.has(id) || found.has(id)) continue;
    const usb = lookupUsb(vendorId, productId);
    found.set(id, {
      description: usb ? describeDevice(usb) : device.description,
      vendorId,
      productId,
      ...(device.serialNumber ? { serialNumber: device.serialNumber } : {}),
    });
  }
  return [...found.values()];
}
