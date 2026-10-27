/**
 * Choosing the serial port an ESP chip is on.
 *
 * Writing firmware to the wrong device is the failure this guards against, so
 * a port is only inferred when exactly one connected port sits behind a USB
 * bridge ESP boards actually use. esptool's own fallback, trying every port in
 * turn, is never used: it toggles DTR/RTS on each one (verified, the recorded
 * auto-scan opened COM1, COM2 and COM22), which resets whatever else is there.
 */

import { EmbeddedError } from '../../core/errors.js';
import type { PortEntry } from '../../core/serial/enumerator.js';
import { driverError } from '../../core/serial/enumerator.js';
import type { AdapterContext } from '../types.js';

/** Vendor ids of the bridges found on ESP boards, and Espressif's own native USB. */
export const ESP_USB_VENDORS: Record<string, string> = {
  '10c4': 'Silicon Labs CP210x',
  '1a86': 'WCH CH340/CH343/CH9102',
  '303a': 'Espressif native USB',
  '0403': 'FTDI',
};

export type PortSource = 'argument' | 'config' | 'detected';

export interface ResolvedPort {
  port: string;
  source: PortSource;
  /** What the enumerator knows about it, when it was inferred. */
  description?: string;
}

const MAX_PORT_LENGTH = 256;

/** The port reaches esptool as one argv element; this rejects what its parser would misread. */
export function assertPort(port: string): string {
  const trimmed = port.trim();
  const usable =
    trimmed.length > 0 &&
    trimmed.length <= MAX_PORT_LENGTH &&
    !trimmed.startsWith('-') &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
    !/[\u0000-\u001f\u007f]/.test(trimmed);
  if (usable) return trimmed;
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
