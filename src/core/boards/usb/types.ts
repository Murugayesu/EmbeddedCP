/**
 * The shape of a USB identification row.
 *
 * Lives apart from `core/serial/usb-ids.ts` so the per-vendor tables can use it
 * without importing the lookup code that consumes them, which would be a cycle.
 */

import type { PlatformId } from '../../os/platform.js';

export interface DriverRef {
  name: string;
  url: string;
  /** Whether the platform already ships something that binds this chip. */
  bundled?: 'recent' | 'always';
}

export type DriverSet = Partial<Record<PlatformId, DriverRef>>;

export interface UsbDeviceInfo {
  chip: string;
  vendor: string;
  /** Boards this bridge commonly appears on, used to suggest a target. */
  commonBoards?: string[];
  /** Downloads per platform. A missing platform means the OS class driver binds it. */
  drivers?: DriverSet;
  macNote?: string;
  /**
   * Set only when the USB identity is a separate USB-to-UART converter chip, so
   * the host's open reaches the target MCU only through the DTR and RTS lines.
   */
  link?: 'uart-bridge';
  /**
   * False for endpoints that are not serial devices: a debug-only probe
   * interface, a DFU endpoint, a bootloader that presents as mass storage.
   */
  serialPort?: boolean;
}

/** One table row: vendor id, product id, what that pair means. */
export type UsbEntry = readonly [vid: string, pid: string, info: UsbDeviceInfo];

export interface VendorProfile {
  vendor: string;
  /** Whether an unrecognised product from this vendor should expose a port. */
  serialPort: boolean;
  drivers?: DriverSet;
}

export const NATIVE_USB_NOTE = 'Native USB: the port disappears and returns across a reset.';
