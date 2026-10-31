/**
 * Raspberry Pi: RP2 microcontrollers and Linux boards in USB gadget mode.
 *
 * The ids a Pico reports depend on the firmware, not the board. The official
 * list (`raspberrypi/usb-pid`) gives the SDK, MicroPython and CircuitPython ids;
 * the f0xx ids are arduino-pico's way of telling the wireless boards apart.
 *
 * 2e8a:000f is overloaded and the row below has to allow for it: the official
 * list assigns it to the RP2350 boot ROM, and arduino-pico's boards.txt also uses
 * it for a Pico 2 running a sketch. `serialPort: false` is still right for both,
 * because it only stops a missing port being called a fault; a port that does
 * exist is listed regardless.
 *
 * A Linux single-board computer is a host, so it has an identity here only when
 * a Pi Zero style board is run as a USB device. Sources: Linux `usb.ids`, and
 * `raspberrypi/usbboot` for the Broadcom ROM ids. [R] Read, not observed on hardware.
 */

import type { UsbDeviceInfo, UsbEntry } from './types.js';
import { NATIVE_USB_NOTE } from './types.js';

const VID = '2e8a';
const VENDOR = 'Raspberry Pi';

const native = (chip: string, commonBoards: string[]): UsbDeviceInfo => ({
  chip,
  vendor: VENDOR,
  commonBoards,
  macNote: NATIVE_USB_NOTE,
});

const GADGET = 'Linux USB gadget';
const PI_ZERO = ['Raspberry Pi Zero', 'Raspberry Pi Zero 2 W'];

export const RASPBERRY_PI_ENTRIES: readonly UsbEntry[] = [
  [
    VID,
    '0003',
    {
      // In BOOTSEL the chip is a USB mass-storage drive waiting for a .uf2.
      // No serial port exists, and that is the normal, working state.
      chip: 'RP2040 boot ROM (BOOTSEL)',
      vendor: VENDOR,
      commonBoards: ['Pico', 'Pico W', 'RP2040 boards'],
      serialPort: false,
    },
  ],
  [
    VID,
    '000f',
    {
      chip: 'RP2350 boot ROM (BOOTSEL)',
      vendor: VENDOR,
      commonBoards: ['Pico 2', 'Pico 2 W', 'RP2350 boards'],
      serialPort: false,
    },
  ],
  [VID, '0004', { chip: 'Picoprobe (obsolete)', vendor: VENDOR, commonBoards: ['Pico'] }],
  [VID, '0005', native('MicroPython on RP2', ['Pico', 'Pico W', 'Pico 2', 'Pico 2 W'])],
  [VID, '0009', native('Pico SDK USB serial (RP2350)', ['Pico 2', 'Pico 2 W'])],
  [VID, '000a', native('RP2040 USB serial', ['Pico', 'Pico W', 'Seeed XIAO RP2040'])],
  [VID, '000b', native('CircuitPython on RP2', ['Pico 2'])],
  [
    VID,
    '000c',
    { chip: 'Debug Probe (CMSIS-DAP)', vendor: VENDOR, commonBoards: ['Raspberry Pi Debug Probe'] },
  ],
  [VID, 'f00a', native('RP2040 USB serial (arduino-pico)', ['Pico W'])],
  [VID, 'f00f', native('RP2350 USB serial (arduino-pico)', ['Pico 2 W'])],
  [
    VID,
    '0013',
    { chip: 'USB Ethernet gadget', vendor: VENDOR, commonBoards: PI_ZERO, serialPort: false },
  ],

  // Reached over the network, so `usb0` rather than a serial port is the goal.
  [
    '0525',
    'a4a2',
    { chip: 'Linux USB Ethernet gadget', vendor: GADGET, commonBoards: PI_ZERO, serialPort: false },
  ],
  ['0525', 'a4a6', { chip: 'Linux USB serial gadget', vendor: GADGET, commonBoards: PI_ZERO }],
  [
    '0525',
    'a4a7',
    { chip: 'Linux USB serial gadget (CDC ACM)', vendor: GADGET, commonBoards: PI_ZERO },
  ],
  [
    '0525',
    'a4aa',
    {
      chip: 'Linux USB composite gadget (Ethernet and ACM)',
      vendor: GADGET,
      commonBoards: PI_ZERO,
    },
  ],
  [
    '1d6b',
    '0104',
    {
      // libcomposite's default, used for whatever a configfs gadget was built
      // with: the id alone cannot say a serial function exists.
      chip: 'Linux USB composite gadget',
      vendor: GADGET,
      commonBoards: PI_ZERO,
      serialPort: false,
    },
  ],

  // BCM boot ROM, waiting for rpiboot. Only a mass-storage or firmware path.
  [
    '0a5c',
    '2763',
    {
      chip: 'Broadcom USB boot ROM',
      vendor: 'Broadcom',
      commonBoards: ['Raspberry Pi Zero', 'Compute Module 3'],
      serialPort: false,
    },
  ],
  [
    '0a5c',
    '2764',
    {
      chip: 'Broadcom USB boot ROM',
      vendor: 'Broadcom',
      commonBoards: ['Raspberry Pi Zero 2 W', 'Compute Module 3'],
      serialPort: false,
    },
  ],
  [
    '0a5c',
    '2711',
    {
      chip: 'BCM2711 USB boot ROM',
      vendor: 'Broadcom',
      commonBoards: ['Compute Module 4'],
      serialPort: false,
    },
  ],
  [
    '0a5c',
    '2712',
    {
      chip: 'BCM2712 USB boot ROM',
      vendor: 'Broadcom',
      commonBoards: ['Raspberry Pi 5', 'Compute Module 5'],
      serialPort: false,
    },
  ],
];
