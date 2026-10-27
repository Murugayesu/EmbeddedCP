/**
 * Which serial ports belong to which ST-Link.
 *
 * On a Nucleo or Discovery board the ST-Link's debug interface and its virtual
 * COM port are two interfaces of one USB device. Flashing must hold both in the
 * port coordinator, so an open serial monitor on the VCP is suspended for the
 * flash and resumed to show the new firmware booting.
 *
 * The link is the USB serial number. STM32_Programmer_CLI prints the probe's
 * serial, and the native serial binding reports the same string for the VCP:
 * on Windows the VCP is a child interface whose own instance id carries no
 * serial, but `@serialport/bindings-cpp` 13 walks to the composite parent by
 * ContainerID and reports the parent's (read from its source,
 * `getSerialNumber` in serialport_win.cpp). [R] Not yet seen with a real
 * ST-Link attached.
 *
 * When serials do not line up (the PowerShell fallback cannot see the parent's
 * serial on Windows) the only safe inference is the unambiguous one: a single
 * probe that should have a VCP and a single ST-Link VCP on the machine.
 */

import type { PortEntry } from '../../core/serial/enumerator.js';
import { normalizeId } from '../../core/serial/usb-ids.js';
import type { StLinkProbe } from './parse.js';

export const ST_VENDOR_ID = '0483';

/**
 * ST-Link product ids that carry a VCP, from `src/core/serial/usb-ids.ts`. The
 * plain V2 (3748) has none.
 */
const STLINK_VCP_PRODUCTS = new Set([
  '374b',
  '374d',
  '374e',
  '374f',
  '3752',
  '3753',
  '3754',
  '3757',
]);

export type VcpMatch = 'serial' | 'only-candidate' | 'none';

export interface VcpResolution {
  ports: string[];
  match: VcpMatch;
}

export function isStLinkVcp(port: PortEntry): boolean {
  if (!port.vendorId || normalizeId(port.vendorId) !== ST_VENDOR_ID) return false;
  return port.productId !== undefined && STLINK_VCP_PRODUCTS.has(normalizeId(port.productId));
}

/**
 * The VCP ports of the probe with `serial`.
 *
 * `probeCount` is how many ST-Links the programmer can see right now, or
 * undefined when that is unknown because the caller named the probe and no
 * listing was taken; the fallback needs to know there is only one.
 */
export function resolveVcp(
  serial: string,
  ports: readonly PortEntry[],
  probeCount: number | undefined,
  probe?: StLinkProbe,
): VcpResolution {
  const wanted = serial.toLowerCase();
  // A V3 with two VCPs (0483:3754) reports both under one serial.
  const exact = ports.filter(
    (p) =>
      isStLinkVcp(p) && p.serialNumber !== undefined && p.serialNumber.toLowerCase() === wanted,
  );
  if (exact.length > 0) return { ports: exact.map((p) => p.path), match: 'serial' };

  if (probe?.firmware?.hasVcp === false) return { ports: [], match: 'none' };
  const candidates = ports.filter(isStLinkVcp);
  const only = candidates[0];
  // Even a VCP whose serial is spelled differently is taken here: with one
  // probe and one ST-Link VCP on the machine they are the same device, and the
  // cost of being wrong is only a monitor paused for the length of a flash.
  if (probeCount === 1 && candidates.length === 1 && only) {
    return { ports: [only.path], match: 'only-candidate' };
  }
  return { ports: [], match: 'none' };
}

/** The coordinator key for a probe. Lowercased by `portKey` either way. */
export function probeKey(serial: string): string {
  return `stlink:${serial.toLowerCase()}`;
}
