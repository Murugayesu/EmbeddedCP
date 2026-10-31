/**
 * USB identifiers for the bridges and probes that show up in embedded work.
 *
 * Three jobs. First, turning a bare `COM7` into something a person recognises
 * ("CP2102 USB-to-UART, likely an ESP32 board"). Second, driver diagnosis,
 * where the difference between "no board plugged in" and "board plugged in and
 * the driver is missing" is invisible without this mapping, and where the fix
 * is a specific download rather than general advice. Third, deciding whether a
 * device is even supposed to expose a serial port: an ST-Link's debug endpoint,
 * an STM32 in DFU and a Pico in BOOTSEL never do, so their absence from the
 * port list is correct behaviour and must not be reported as a fault.
 */

import type { DriverRef, UsbDeviceInfo } from '../boards/usb/index.js';
import { USB_ENTRIES, VENDOR_PROFILES } from '../boards/usb/index.js';
import type { PlatformId } from '../os/platform.js';

export type { DriverRef, UsbDeviceInfo } from '../boards/usb/index.js';

const key = (vid: string, pid: string) => `${vid.toLowerCase()}:${pid.toLowerCase()}`;

/** The rows live in `core/boards/usb/`, one file per vendor group with its sources. */
const TABLE = new Map<string, UsbDeviceInfo>(
  USB_ENTRIES.map(([vid, pid, info]) => [key(vid, pid), info]),
);

export function lookupUsb(vendorId?: string, productId?: string): UsbDeviceInfo | undefined {
  if (!vendorId) return undefined;
  const vid = normalizeId(vendorId);
  if (productId) {
    const exact = TABLE.get(key(vid, normalizeId(productId)));
    if (exact) return exact;
  }
  const profile = VENDOR_PROFILES.get(vid);
  if (!profile) return undefined;
  const info: UsbDeviceInfo = { chip: 'Unknown', vendor: profile.vendor };
  if (profile.drivers) info.drivers = profile.drivers;
  return info;
}

/**
 * True when this device is development hardware.
 *
 * A bare vendor id only counts for vendors with a profile. Shared ids such as
 * 1d6b (every Linux root hub) and 0a5c (Broadcom Bluetooth) need the product id
 * as well, or ordinary laptop hardware would be diagnosed as a broken board.
 */
export function isKnownDevVendor(vendorId?: string, productId?: string): boolean {
  if (!vendorId) return false;
  const vid = normalizeId(vendorId);
  if (VENDOR_PROFILES.has(vid)) return true;
  return productId !== undefined && TABLE.has(key(vid, normalizeId(productId)));
}

/** Every vid:pid in the table, for the catalog's own consistency checks. */
export function knownUsbIds(): string[] {
  return [...TABLE.keys()];
}

/**
 * Whether this device should show up as a serial port when it is working.
 *
 * The point of the question is what silence means. An ST-Link debug endpoint or
 * a Pico in BOOTSEL is absent from the port list because it has nothing to
 * offer, not because anything is wrong, and telling a user to install a driver
 * for it would send them chasing a fault that does not exist.
 */
export function expectsSerialPort(vendorId?: string, productId?: string): boolean {
  if (!vendorId) return false;
  const vid = normalizeId(vendorId);
  if (productId) {
    const exact = TABLE.get(key(vid, normalizeId(productId)));
    if (exact) return exact.serialPort !== false;
  }
  return VENDOR_PROFILES.get(vid)?.serialPort ?? false;
}

/** The driver a user has to install for this device on this platform, if any. */
export function driverFor(
  platform: PlatformId,
  vendorId?: string,
  productId?: string,
): DriverRef | undefined {
  return lookupUsb(vendorId, productId)?.drivers?.[platform];
}

/** Strips an 0x prefix and pads to four hex digits. */
export function normalizeId(id: string): string {
  return id.replace(/^0x/i, '').toLowerCase().padStart(4, '0');
}

export function describeDevice(info: UsbDeviceInfo | undefined): string {
  if (!info) return 'Unknown USB serial device';
  const boards = info.commonBoards?.length ? ` (commonly ${info.commonBoards.join(', ')})` : '';
  return `${info.chip} by ${info.vendor}${boards}`;
}
