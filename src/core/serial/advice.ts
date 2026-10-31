/**
 * What silence means on each platform, and what to do about it.
 *
 * These are the failures that actually happen. On Windows the driver package was
 * never installed, so Device Manager holds the device under an unknown class. On
 * macOS the driver is usually already there and the accessory permission,
 * introduced with Apple silicon, was never granted. On Linux the drivers ship
 * with the kernel, so a missing node means something took the device or the
 * module did not load; the Linux probe usually names which, and these are the
 * steps for when it cannot.
 */

import type { OsInfo, PlatformId } from '../os/platform.js';
import type { DriverStatus } from './enumerator.js';
import type { DriverRef } from './usb-ids.js';

export const PLATFORM_ADVICE: Record<PlatformId, { reason: string; steps: string[] }> = {
  win32: {
    reason: 'Windows enumerated the device but assigned it no COM port.',
    steps: [
      'Unplug and re-plug the board: Windows binds the driver on the next enumeration.',
      'If Device Manager still shows a warning icon, uninstall the device there (ticking "delete the driver software for this device") and re-plug.',
    ],
  },
  darwin: {
    reason: 'macOS enumerated the device over USB but no serial port node appeared for it.',
    steps: [
      'On Apple silicon, macOS asks "Allow accessory to connect?" the first time a USB device is attached. Unplug, re-plug and accept it.',
      'Check System Settings, Privacy and Security, Accessories for a device that was denied.',
      'An old third-party kernel extension can also claim the device: remove stale Silicon Labs, FTDI or WCH kexts from /Library/Extensions and restart.',
    ],
  },
  linux: {
    reason: 'The device is attached over USB but no serial port node appeared for it.',
    steps: [
      'Run `dmesg | tail -n 30` straight after plugging in: it names the driver that bound, or what stopped it.',
    ],
  },
};

const BUNDLED_DRIVER_NOTE =
  'Recent versions of this operating system ship a driver for this chip already, so unplug and re-plug the board before installing anything.';
const CABLE_NOTE = 'Try a different USB cable: charge-only cables carry power but no data.';

export function remediationFor(
  os: OsInfo,
  ref: DriverRef | undefined,
  status: DriverStatus,
): string[] {
  const steps: string[] = [];
  if (ref && status !== 'ok') {
    steps.push(`Install the ${ref.name}: ${ref.url}`);
    if (ref.bundled === 'recent') steps.push(BUNDLED_DRIVER_NOTE);
  }
  steps.push(...PLATFORM_ADVICE[os.platform].steps, CABLE_NOTE);
  return steps;
}
