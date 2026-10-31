/**
 * Choosing the serial port an ESP chip is on.
 *
 * Writing firmware to the wrong device is the failure this guards against. A
 * port is only suggested when exactly one connected port sits behind a USB bridge
 * ESP boards actually use, and a suggestion is never acted on: anything that opens
 * the port needs it named. "Only one candidate" says nothing about what that board
 * is, because a CH340 on an Arduino clone looks the same, and an upload that picked
 * its own port has overwritten a real board's firmware this way. esptool's own
 * fallback, trying every port in turn, is never used either: it toggles DTR/RTS on
 * each one (verified, the recorded auto-scan opened COM1, COM2 and COM22), which
 * resets whatever else is there.
 */

import { EmbeddedError } from '../../core/errors.js';
import { isValidPortName } from '../../core/os/ports.js';
import type { PortEntry } from '../../core/serial/enumerator.js';
import { driverError } from '../../core/serial/enumerator.js';
import type { AdapterContext } from '../types.js';

/** Espressif's own vendor id: the port is the chip's USB, not a bridge in front of it. */
export const ESP_NATIVE_USB_VENDOR = '303a';

/** Vendor ids of the bridges found on ESP boards, and Espressif's own native USB. */
export const ESP_USB_VENDORS: Record<string, string> = {
  '10c4': 'Silicon Labs CP210x',
  '1a86': 'WCH CH340/CH343/CH9102',
  [ESP_NATIVE_USB_VENDOR]: 'Espressif native USB',
  '0403': 'FTDI',
};

export type PortSource = 'argument' | 'config' | 'detected';

export interface ResolvedPort {
  port: string;
  source: PortSource;
  /** What the enumerator knows about it, when it was inferred. */
  description?: string;
}

export function assertPort(port: string): string {
  if (isValidPortName(port)) return port;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${port}\` is not a usable serial port.`, {
    remediation: [
      'Use the port exactly as port_list reports it, e.g. COM5 or /dev/cu.usbserial-0001.',
    ],
    details: { port },
  });
}

export function isEspBridge(entry: Pick<PortEntry, 'vendorId'>): boolean {
  return entry.vendorId !== undefined && entry.vendorId.toLowerCase() in ESP_USB_VENDORS;
}

/**
 * Refuses to act on a port nobody chose. A dry run skips this, so a preview can
 * show the suggestion that the caller then confirms by passing it as `port`.
 */
export function assertPortChosen(resolved: ResolvedPort): void {
  if (resolved.source !== 'detected') return;
  const name = resolved.description ? `${resolved.port} (${resolved.description})` : resolved.port;
  throw new EmbeddedError(
    'PORT_AMBIGUOUS',
    `${name} could be an ESP board, but no port was named, so nothing was opened.`,
    {
      hint: 'Opening a port resets the board on it, and the USB bridge does not prove which board that is.',
      remediation: [
        `If ${resolved.port} is the board you mean, call again with \`port\` set to it.`,
        'Run port_list first if you are not sure which board that is.',
      ],
      details: { suggestedPort: resolved.port, description: resolved.description },
    },
  );
}

export async function resolveEspPort(
  ctx: AdapterContext,
  explicit: string | undefined,
): Promise<ResolvedPort> {
  if (explicit) return { port: assertPort(explicit), source: 'argument' };
  if (ctx.config.defaults.port) {
    return { port: assertPort(ctx.config.defaults.port), source: 'config' };
  }

  const all = await ctx.enumerator.list({ refresh: true, includeAll: true });
  const candidates = all.filter(isEspBridge);
  const only = candidates[0];
  if (candidates.length === 1 && only) {
    return { port: only.path, source: 'detected', description: only.friendlyName };
  }

  if (candidates.length === 0) {
    const stranded = (await ctx.enumerator.devicesWithoutPorts({ refresh: false })).find(
      (d) => d.vendorId !== undefined && d.vendorId.toLowerCase() in ESP_USB_VENDORS,
    );
    if (stranded) throw driverError(stranded);
    throw new EmbeddedError('PORT_NOT_FOUND', 'No ESP board was found, and no port was given.', {
      remediation: [
        'Connect the board with a data-capable USB cable, then call again.',
        'If it is connected, pass `port` explicitly: run port_list to see every serial port.',
        'Run embedded_doctor if the board is plugged in but no port appears; it checks for missing USB-serial drivers.',
      ],
      details: {
        ports: all.map((p) => ({ port: p.path, vendorId: p.vendorId, name: p.friendlyName })),
        recognisedVendors: ESP_USB_VENDORS,
      },
    });
  }

  throw new EmbeddedError(
    'PORT_AMBIGUOUS',
    `${candidates.length} connected ports could be an ESP board, so the target is ambiguous.`,
    {
      hint: 'Flashing the wrong one would overwrite firmware the user did not mean to replace.',
      remediation: [
        `Pass one of these as \`port\`: ${candidates.map((c) => c.path).join(', ')}`,
        'Unplug the boards you are not targeting if you cannot tell them apart.',
      ],
      details: {
        candidates: candidates.map((c) => ({
          port: c.path,
          bridge: c.chip ?? ESP_USB_VENDORS[c.vendorId?.toLowerCase() ?? ''],
          serialNumber: c.serialNumber,
        })),
      },
    },
  );
}
