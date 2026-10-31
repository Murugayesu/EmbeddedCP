/**
 * Every USB row, and the vendors treated as development hardware.
 *
 * The tables stay separate so each vendor's evidence sits beside its ids. A
 * vendor with a profile is one where any device is development hardware. Shared
 * vendor ids deliberately have none: 1d6b is every Linux root hub, 0a5c is
 * Broadcom Bluetooth in a laptop, and 0525, 1209, 1d50 and 16d0 are sub-licensed
 * to unrelated products. Those match only on an exact vid:pid row, otherwise a
 * laptop's Bluetooth radio would be reported as a board with a missing driver.
 */

import { ARDUINO_ENTRIES } from './arduino.js';
import { BRIDGE_ENTRIES } from './bridges.js';
import { FTDI, SEGGER, SILABS, STLINK, WCH } from './drivers.js';
import { ESPRESSIF_ENTRIES } from './espressif.js';
import { MAKER_ENTRIES } from './makers.js';
import { PROBE_ENTRIES } from './probes.js';
import { RASPBERRY_PI_ENTRIES } from './raspberrypi.js';
import { STM_ENTRIES } from './stm.js';
import type { UsbEntry, VendorProfile } from './types.js';

export type { DriverRef, DriverSet, UsbDeviceInfo, UsbEntry, VendorProfile } from './types.js';

export const USB_ENTRIES: readonly UsbEntry[] = [
  ...BRIDGE_ENTRIES,
  ...ARDUINO_ENTRIES,
  ...ESPRESSIF_ENTRIES,
  ...STM_ENTRIES,
  ...RASPBERRY_PI_ENTRIES,
  ...PROBE_ENTRIES,
  ...MAKER_ENTRIES,
];

/** Vendors whose devices are development hardware, used when the exact PID is unknown. */
export const VENDOR_PROFILES: ReadonlyMap<string, VendorProfile> = new Map<string, VendorProfile>([
  ['2341', { vendor: 'Arduino', serialPort: true }],
  ['2a03', { vendor: 'Arduino', serialPort: true }],
  ['303a', { vendor: 'Espressif', serialPort: true }],
  ['0483', { vendor: 'STMicroelectronics', serialPort: true, drivers: STLINK }],
  ['1366', { vendor: 'SEGGER', serialPort: false, drivers: SEGGER }],
  ['1915', { vendor: 'Nordic Semiconductor', serialPort: true }],
  ['239a', { vendor: 'Adafruit', serialPort: true }],
  ['1b4f', { vendor: 'SparkFun', serialPort: true }],
  ['2886', { vendor: 'Seeed Studio', serialPort: true }],
  ['2e8a', { vendor: 'Raspberry Pi', serialPort: true }],
  ['16c0', { vendor: 'PJRC', serialPort: true }],
  ['1ffb', { vendor: 'Pololu', serialPort: true }],
  ['2b04', { vendor: 'Particle', serialPort: true }],
  ['1eaf', { vendor: 'LeafLabs', serialPort: true }],
  ['1a86', { vendor: 'WCH', serialPort: true, drivers: WCH }],
  ['10c4', { vendor: 'Silicon Labs', serialPort: true, drivers: SILABS }],
  ['0403', { vendor: 'FTDI', serialPort: true, drivers: FTDI }],
  ['067b', { vendor: 'Prolific', serialPort: true }],
  ['0d28', { vendor: 'Arm', serialPort: true }],
  // Mostly debuggers and DFU modes, so an unlisted id says nothing about a port.
  ['03eb', { vendor: 'Microchip', serialPort: false }],
  ['04d8', { vendor: 'Microchip', serialPort: false }],
  ['1fc9', { vendor: 'NXP', serialPort: false }],
]);
