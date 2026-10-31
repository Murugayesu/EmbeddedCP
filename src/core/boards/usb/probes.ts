/**
 * Debug probes and on-board debuggers.
 *
 * This file is where `serialPort` matters most, because a probe with no VCP is
 * healthy and silent. A probe's VCP is an interface on the same id, so the rows
 * here state whether the id can carry one. Sources: OpenOCD and pyOCD udev rules,
 * pyedbglib `toolinfo.py`, avrdude's `avrdude.conf`, `usb.ids`, ch32-rs `wlink`
 * and `wchisp`, and Nordic's dongle documentation. [R] Read, not observed on hardware.
 *
 * Nordic ids 520f and c00a were dropped from this table: they claimed a DFU
 * bootloader and a CDC stack, and no source confirmed either. They now fall
 * through to the vendor profile, which says only "Nordic, unknown product".
 */

import { SEGGER } from './drivers.js';
import type { UsbEntry } from './types.js';

const NO_PORT = { serialPort: false } as const;

const ATMEL = '03eb';
const MICROCHIP = '04d8';
const MCHP = 'Microchip';

export const PROBE_ENTRIES: readonly UsbEntry[] = [
  ['1366', '0101', { chip: 'J-Link', vendor: 'SEGGER', drivers: SEGGER, ...NO_PORT }],
  // [R] Left as no-port from before this table was audited. Nothing confirms it
  // either way, and a false "driver missing" costs more than a missed hint.
  ['1366', '0105', { chip: 'J-Link', vendor: 'SEGGER', drivers: SEGGER, ...NO_PORT }],
  [
    '1366',
    '1015',
    {
      chip: 'J-Link OB',
      vendor: 'SEGGER',
      commonBoards: ['nRF52 DK', 'nRF52840 DK'],
      drivers: SEGGER,
    },
  ],
  [
    '1366',
    '1061',
    {
      chip: 'J-Link OB',
      vendor: 'SEGGER',
      commonBoards: ['nRF52840 DK'],
      drivers: SEGGER,
    },
  ],

  [
    '1915',
    '521f',
    {
      // Unlike most DFU modes this one is a CDC ACM device: nrfutil talks to it
      // over a serial port, so its absence would be a real fault.
      chip: 'nRF52840 Dongle (Open DFU bootloader)',
      vendor: 'Nordic Semiconductor',
      commonBoards: ['nRF52840 Dongle'],
    },
  ],

  [
    '0d28',
    '0204',
    {
      chip: 'DAPLink (CMSIS-DAP)',
      vendor: 'Arm',
      commonBoards: ['BBC micro:bit', 'NXP FRDM boards', 'mbed LPC1768'],
    },
  ],
  [
    '1fc9',
    '0090',
    { chip: 'LPC-Link2 (CMSIS-DAP)', vendor: 'NXP', commonBoards: ['LPCXpresso boards'] },
  ],
  ['1fc9', '0143', { chip: 'MCU-Link (CMSIS-DAP)', vendor: 'NXP' }],
  [
    '1fc9',
    '000c',
    {
      chip: 'LPC4330 DFU bootloader',
      vendor: 'NXP',
      commonBoards: ['LPC-Link2 awaiting firmware'],
      ...NO_PORT,
    },
  ],
  ['1d50', '6018', { chip: 'Black Magic Probe', vendor: 'Black Magic Debug' }],
  ['1d50', '6017', { chip: 'Black Magic Probe (DFU)', vendor: 'Black Magic Debug', ...NO_PORT }],
  ['0451', 'bef3', { chip: 'XDS110', vendor: 'Texas Instruments', commonBoards: ['LaunchPad'] }],

  // WCH-Link is a firmware switch between a RISC-V protocol and CMSIS-DAP.
  [
    '1a86',
    '8010',
    {
      chip: 'WCH-Link (RV mode)',
      vendor: 'WCH',
      commonBoards: ['CH32V003', 'CH32V203', 'CH32V307'],
    },
  ],
  ['1a86', '8011', { chip: 'WCH-Link (CMSIS-DAP)', vendor: 'WCH', commonBoards: ['CH32V'] }],
  ['1a86', '8012', { chip: 'WCH-Link (DAP mode)', vendor: 'WCH', commonBoards: ['CH32V'] }],
  [
    '1a86',
    '55e0',
    { chip: 'WCH ISP bootloader', vendor: 'WCH', commonBoards: ['CH32V', 'CH5xx'], ...NO_PORT },
  ],
  [
    '4348',
    '55e0',
    { chip: 'WCH ISP bootloader', vendor: 'WCH', commonBoards: ['CH32V', 'CH5xx'], ...NO_PORT },
  ],

  // EDBG family: the HID_CDC names in pyedbglib are what say a VCP exists.
  [ATMEL, '2111', { chip: 'EDBG', vendor: MCHP, commonBoards: ['Xplained Pro', 'Arduino M0 Pro'] }],
  [ATMEL, '2157', { chip: 'EDBG', vendor: MCHP, commonBoards: ['Arduino Zero'] }],
  [ATMEL, '216a', { chip: 'EDBG (public)', vendor: MCHP }],
  [
    ATMEL,
    '2145',
    { chip: 'mEDBG', vendor: MCHP, commonBoards: ['Xplained Mini', 'Arduino UNO WiFi Rev2'] },
  ],
  [ATMEL, '2175', { chip: 'nEDBG', vendor: MCHP, commonBoards: ['Curiosity Nano'] }],
  [ATMEL, '2144', { chip: 'Power Debugger', vendor: MCHP }],
  [ATMEL, '2140', { chip: 'JTAGICE3', vendor: MCHP, ...NO_PORT }],
  [ATMEL, '2141', { chip: 'Atmel-ICE', vendor: MCHP, ...NO_PORT }],
  [ATMEL, '2103', { chip: 'JTAGICE mkII', vendor: MCHP, ...NO_PORT }],
  [ATMEL, '2104', { chip: 'AVRISP mkII', vendor: MCHP, ...NO_PORT }],
  [ATMEL, '2107', { chip: 'AVR Dragon', vendor: MCHP, ...NO_PORT }],
  [ATMEL, '2177', { chip: 'PICkit 4 (AVR mode)', vendor: MCHP }],
  [ATMEL, '2180', { chip: 'MPLAB SNAP (AVR mode)', vendor: MCHP }],
  [ATMEL, '217c', { chip: 'MPLAB ICD 4 (AVR mode)', vendor: MCHP }],
  [ATMEL, '2193', { chip: 'MPLAB ICE 4 (AVR mode)', vendor: MCHP }],
  [ATMEL, '2ff4', { chip: 'ATmega32U4 DFU bootloader', vendor: MCHP, ...NO_PORT }],
  [ATMEL, '2ffa', { chip: 'AT90USB162 DFU bootloader', vendor: MCHP, ...NO_PORT }],
  [ATMEL, '6124', { chip: 'SAM-BA bootloader', vendor: MCHP, commonBoards: ['Arduino Due'] }],

  // In MPLAB mode the same tools are vendor-specific devices with no CDC.
  [MICROCHIP, '9012', { chip: 'PICkit 4 (MPLAB mode)', vendor: MCHP, ...NO_PORT }],
  [MICROCHIP, '9018', { chip: 'MPLAB SNAP (MPLAB mode)', vendor: MCHP, ...NO_PORT }],
  [MICROCHIP, '9036', { chip: 'PICkit 5', vendor: MCHP, ...NO_PORT }],
  [MICROCHIP, '900a', { chip: 'PICkit 3', vendor: MCHP, ...NO_PORT }],
  [MICROCHIP, '0033', { chip: 'PICkit 2', vendor: MCHP, ...NO_PORT }],
  [MICROCHIP, '9009', { chip: 'MPLAB ICD 3', vendor: MCHP, ...NO_PORT }],
  [MICROCHIP, '9015', { chip: 'MPLAB ICD 4', vendor: MCHP, ...NO_PORT }],

  // Cheap AVR programmers: raw USB with no serial interface.
  ['16c0', '05dc', { chip: 'USBasp programmer', vendor: 'USBasp', ...NO_PORT }],
  ['1781', '0c9f', { chip: 'USBtinyISP programmer', vendor: 'USBtiny', ...NO_PORT }],
  [
    '16d0',
    '0753',
    {
      chip: 'Micronucleus bootloader',
      vendor: 'Digistump',
      commonBoards: ['Digispark ATtiny85'],
      ...NO_PORT,
    },
  ],
];
