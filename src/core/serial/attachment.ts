/**
 * Deciding whether a USB device already has a working serial port.
 *
 * The native binding and the platform probe describe the same hardware without
 * sharing an identifier, so the link between a port and its device has to be
 * rebuilt from vendor, product and serial number.
 */

import type { PortEntry, ProbedUsbDevice } from './enumerator.js';
import { normalizeId } from './usb-ids.js';

export interface Attachment {
  /** vid:pid of hardware that has at least one working port. */
  anyPid: Set<string>;
  /** vid:pid for which at least one working port also reported a serial number. */
  withSerialKnown: Set<string>;
  /** vid:pid:serial of hardware that has a working port. */
  exact: Set<string>;
}

export function attachmentIndex(ports: PortEntry[], devices: ProbedUsbDevice[]): Attachment {
  const index: Attachment = { anyPid: new Set(), withSerialKnown: new Set(), exact: new Set() };
  const add = (vid?: string, pid?: string, serial?: string) => {
    if (!vid || !pid) return;
    const vp = `${normalizeId(vid)}:${normalizeId(pid)}`;
    index.anyPid.add(vp);
    if (serial) {
      index.withSerialKnown.add(vp);
      index.exact.add(`${vp}:${serial.toLowerCase()}`);
    }
  };
  for (const p of ports) add(p.vendorId, p.productId, p.serialNumber);
  for (const d of devices) {
    if (d.portPath) add(d.vendorId, d.productId, d.serialNumber);
  }
  return index;
}

/**
 * Whether a port already exists for this hardware.
 *
 * Serial numbers are the reliable link, but a Windows composite device splits
 * into interfaces and only the parent carries one, so the vid:pid fallback is
 * what stops an ST-Link parent being reported as broken while its own VCP child
 * holds COM7. The fallback is skipped once serial numbers are known for that
 * vid:pid, so two identical CH340 boards, one working and one not, stay apart.
 */
export function isAttached(dev: ProbedUsbDevice, index: Attachment): boolean {
  if (!dev.vendorId || !dev.productId) return false;
  const vp = `${normalizeId(dev.vendorId)}:${normalizeId(dev.productId)}`;
  if (dev.serialNumber && index.withSerialKnown.has(vp)) {
    return index.exact.has(`${vp}:${dev.serialNumber.toLowerCase()}`);
  }
  return index.anyPid.has(vp);
}
