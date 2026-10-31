/**
 * ST-Link generations and STM32 boot modes.
 *
 * ST-Link enumerates as a composite device, and the product id is what says
 * whether a VCP exists at all: the V1 and V2 dongles carry debug only, V2-1 and
 * V3 add a VCP interface on the same id, and the two loader ids are firmware
 * update modes. Names follow OpenOCD's `stlink_usb.c` and stlink-org's `usb.h`.
 *
 * A Blue Pill has no USB identity of its own. With factory firmware its USB
 * connector does nothing, it is programmed through a separate ST-Link dongle
 * (usually a clone reporting 3748), and only firmware on the chip gives it an id:
 * 5740 from STM32duino CDC, or the Maple ids from the STM32duino bootloader.
 * [R] Read, not observed on hardware.
 */

import { STLINK } from './drivers.js';
import type { UsbEntry } from './types.js';
import { NATIVE_USB_NOTE } from './types.js';

const VID = '0483';
const VENDOR = 'STMicroelectronics';

export const STM_ENTRIES: readonly UsbEntry[] = [
  [VID, '3744', { chip: 'ST-Link/V1', vendor: VENDOR, drivers: STLINK, serialPort: false }],
  [
    VID,
    '3748',
    {
      chip: 'ST-Link/V2',
      vendor: VENDOR,
      commonBoards: ['ST-Link dongle', 'Blue Pill programmer', 'STM32 Discovery (older)'],
      drivers: STLINK,
      serialPort: false,
    },
  ],
  [VID, '374a', { chip: 'ST-Link/V2 (audio)', vendor: VENDOR, drivers: STLINK, serialPort: false }],
  [
    VID,
    '374b',
    {
      chip: 'ST-Link/V2-1',
      vendor: VENDOR,
      commonBoards: ['Nucleo-64', 'Nucleo-144', 'Discovery'],
      drivers: STLINK,
    },
  ],
  [
    VID,
    '3752',
    {
      chip: 'ST-Link/V2-1 (no mass storage)',
      vendor: VENDOR,
      commonBoards: ['Nucleo-64', 'Discovery'],
      drivers: STLINK,
    },
  ],
  [
    VID,
    '374d',
    {
      chip: 'STLINK-V3 (firmware loader)',
      vendor: VENDOR,
      drivers: STLINK,
      serialPort: false,
    },
  ],
  [
    VID,
    '374e',
    {
      chip: 'STLINK-V3E',
      vendor: VENDOR,
      commonBoards: ['Nucleo-144 (V3E on-board)', 'Nucleo-H7', 'STM32U5 Discovery'],
      drivers: STLINK,
    },
  ],
  [
    VID,
    '374f',
    { chip: 'STLINK-V3S', vendor: VENDOR, commonBoards: ['STLINK-V3SET'], drivers: STLINK },
  ],
  [VID, '3753', { chip: 'STLINK-V3 (dual VCP)', vendor: VENDOR, drivers: STLINK }],
  [VID, '3754', { chip: 'STLINK-V3E (no mass storage)', vendor: VENDOR, drivers: STLINK }],
  [
    VID,
    '3755',
    {
      chip: 'STLINK-V3PWR (firmware loader)',
      vendor: VENDOR,
      drivers: STLINK,
      serialPort: false,
    },
  ],
  [VID, '3757', { chip: 'STLINK-V3PWR', vendor: VENDOR, drivers: STLINK }],

  [
    'c251',
    '1c03',
    {
      // Seen on a real board: Keil's USB Memory example, whose drive holds a
      // ReadMe naming the MCBSTM32 and the STM32F103RBT6.
      chip: 'Keil USB Memory example firmware',
      vendor: 'Keil',
      commonBoards: ['MCBSTM32', 'STM32F103 boards'],
      serialPort: false,
    },
  ],
  [
    VID,
    'df11',
    {
      chip: 'STM32 DFU bootloader',
      vendor: VENDOR,
      commonBoards: ['Black Pill', 'any STM32 held in BOOT0'],
      serialPort: false,
    },
  ],
  [
    VID,
    '5740',
    {
      chip: 'STM32 virtual COM port',
      vendor: VENDOR,
      commonBoards: ['Black Pill', 'Blue Pill', 'STM32duino USB CDC'],
      macNote: NATIVE_USB_NOTE,
    },
  ],

  // STM32duino bootloader, the usual Blue Pill reflash.
  [
    '1eaf',
    '0003',
    {
      chip: 'Maple DFU bootloader',
      vendor: 'LeafLabs',
      commonBoards: ['Blue Pill (STM32duino bootloader)', 'Maple Mini'],
      serialPort: false,
    },
  ],
  [
    '1eaf',
    '0004',
    {
      chip: 'Maple serial',
      vendor: 'LeafLabs',
      commonBoards: ['Blue Pill (STM32duino bootloader)', 'Maple Mini'],
      macNote: NATIVE_USB_NOTE,
    },
  ],
  [
    '1209',
    'beba',
    {
      chip: 'STM32 HID bootloader',
      vendor: 'Serasidis',
      commonBoards: ['Blue Pill (HID bootloader)', 'Black Pill (HID bootloader)'],
      serialPort: false,
    },
  ],

  // GD32VF103 is the part on the Sipeed Longan Nano; it is listed in usb.ids.
  [
    '28e9',
    '0189',
    {
      chip: 'GD32 DFU bootloader',
      vendor: 'GigaDevice',
      commonBoards: ['Sipeed Longan Nano'],
      serialPort: false,
    },
  ],
];
