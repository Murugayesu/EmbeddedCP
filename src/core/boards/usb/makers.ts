/**
 * Maker boards with their own vendor ids: Teensy, Adafruit, Seeed, SparkFun,
 * Pololu and Particle.
 *
 * Adafruit, Seeed and SparkFun follow the SAMD convention of a 0x80xx sketch id
 * beside a 0x00xx bootloader id, and their UF2 bootloaders present both CDC and
 * mass storage, so a port is still expected. Teensy is the opposite: its PID
 * follows the "USB Type" chosen at compile time, and most of those types have no
 * CDC interface at all, so a Teensy built as MIDI or RawHID has no port and is
 * perfectly healthy.
 *
 * XIAO RP2040 and XIAO ESP32-C3/C6 are missing from Seeed's rows because they
 * report the chip vendor's ids (2e8a:000a and 303a:1001).
 *
 * Sources: `boards.txt` from each core, PJRC's `usb_desc.h`, CircuitPython's
 * `mpconfigboard.mk`, `particle-iot` device constants. [R] Read, not observed on hardware.
 */

import type { UsbDeviceInfo, UsbEntry } from './types.js';
import { NATIVE_USB_NOTE } from './types.js';

const native = (chip: string, vendor: string, extra?: Partial<UsbDeviceInfo>): UsbDeviceInfo => ({
  chip,
  vendor,
  commonBoards: [chip],
  macNote: NATIVE_USB_NOTE,
  ...extra,
});

const pair = (vid: string, vendor: string, low: string, name: string): UsbEntry[] => [
  [vid, `80${low}`, native(name, vendor)],
  [vid, `00${low}`, { ...native(name, vendor), chip: `${name} (bootloader)` }],
];

const adafruit = (low: string, name: string) => pair('239a', 'Adafruit', low, name);
const seeed = (low: string, name: string) => pair('2886', 'Seeed Studio', low, name);

const teensy = (pid: string, usbType: string, serialPort = true): UsbEntry => [
  '16c0',
  pid,
  {
    chip: `Teensy (${usbType})`,
    vendor: 'PJRC',
    commonBoards: ['Teensy 4.x', 'Teensy 3.x', 'Teensy 2.0'],
    ...(serialPort ? { macNote: NATIVE_USB_NOTE } : { serialPort: false }),
  },
];

const particle = (low: string, name: string): UsbEntry[] => [
  ['2b04', `c0${low}`, { chip: `Particle ${name}`, vendor: 'Particle', commonBoards: [name] }],
  [
    '2b04',
    `d0${low}`,
    {
      chip: `Particle ${name} (DFU)`,
      vendor: 'Particle',
      commonBoards: [name],
      serialPort: false,
    },
  ],
];

export const MAKER_ENTRIES: readonly UsbEntry[] = [
  [
    '16c0',
    '0478',
    {
      chip: 'Teensy HalfKay bootloader',
      vendor: 'PJRC',
      commonBoards: ['Teensy 4.x', 'Teensy 3.x', 'Teensy 2.0'],
      serialPort: false,
    },
  ],
  teensy('0483', 'Serial'),
  teensy('048b', 'Dual Serial'),
  teensy('048c', 'Triple Serial'),
  teensy('0487', 'Serial + HID'),
  teensy('0489', 'MIDI + Serial'),
  teensy('048a', 'MIDI + Audio + Serial'),
  teensy('04d5', 'MTP + Serial'),
  teensy('0482', 'HID', false),
  teensy('0485', 'MIDI', false),
  teensy('0486', 'RawHID', false),
  teensy('0488', 'Flight Sim', false),
  teensy('04d0', 'Keyboard', false),
  teensy('04d1', 'MTP', false),
  teensy('04d2', 'Audio', false),
  teensy('04d3', 'Touchscreen', false),
  teensy('04d4', 'HID + Touchscreen', false),

  ...adafruit('0b', 'Adafruit Feather M0'),
  ...adafruit('1b', 'Adafruit Feather M0 Express'),
  ...adafruit('22', 'Adafruit Feather M4 Express'),
  ['239a', '8026', native('Adafruit Feather M4 Express', 'Adafruit')],
  ...adafruit('0f', 'Adafruit ItsyBitsy M0 Express'),
  ...adafruit('2b', 'Adafruit ItsyBitsy M4'),
  ...adafruit('13', 'Adafruit Metro M0 Express'),
  ...adafruit('20', 'Adafruit Metro M4'),
  ...adafruit('cb', 'Adafruit QT Py M0'),
  ...adafruit('1e', 'Adafruit Trinket M0'),
  ...adafruit('1c', 'Adafruit Gemma M0'),
  ...adafruit('18', 'Adafruit Circuit Playground Express'),
  ...adafruit('45', 'Adafruit Circuit Playground Bluefruit'),
  ...adafruit('29', 'Adafruit Feather nRF52840 Express'),
  ...adafruit('87', 'Adafruit Feather nRF52840 Sense'),
  ...adafruit('51', 'Adafruit ItsyBitsy nRF52840 Express'),
  ...adafruit('71', 'Adafruit CLUE'),
  ...adafruit('eb', 'Adafruit Feather ESP32-S2'),
  ['239a', '80f1', native('Adafruit Feather RP2040', 'Adafruit')],
  ['239a', '80f7', native('Adafruit QT Py RP2040', 'Adafruit')],
  ['239a', '80fd', native('Adafruit ItsyBitsy RP2040', 'Adafruit')],
  ['239a', '8113', native('Adafruit Feather ESP32-S3', 'Adafruit')],
  ['239a', '8111', native('Adafruit QT Py ESP32-S2', 'Adafruit')],
  // CircuitPython identifies a Pico under Adafruit's id, not Raspberry Pi's.
  ['239a', '80f4', native('Raspberry Pi Pico (CircuitPython)', 'Adafruit')],
  ['239a', '8120', native('Raspberry Pi Pico W (CircuitPython)', 'Adafruit')],

  ...seeed('2f', 'Seeed XIAO SAMD21'),
  ...seeed('3f', 'Seeed XIAO M0 Plus'),
  ...seeed('44', 'Seeed XIAO nRF52840'),
  ...seeed('45', 'Seeed XIAO nRF52840 Sense'),
  ...seeed('56', 'Seeed XIAO ESP32-S3'),
  ...seeed('58', 'Seeed XIAO RP2350'),
  ...seeed('2d', 'Seeed Wio Terminal'),
  ...seeed('0b', 'Seeeduino Zero'),

  // Bootloader then sketch in each pair, per the promicro `build.pid.N` lines.
  ['1b4f', '9203', native('SparkFun Pro Micro 3.3V (bootloader)', 'SparkFun')],
  ['1b4f', '9204', native('SparkFun Pro Micro 3.3V', 'SparkFun')],
  ['1b4f', '9205', native('SparkFun Pro Micro 5V (bootloader)', 'SparkFun')],
  ['1b4f', '9206', native('SparkFun Pro Micro 5V', 'SparkFun')],
  ['1b4f', '9207', native('LilyPad Arduino USB (bootloader)', 'SparkFun')],
  ['1b4f', '9208', native('LilyPad Arduino USB', 'SparkFun')],
  ['1b4f', 'f100', native('SparkFun Fio v3 (bootloader)', 'SparkFun')],
  ['1b4f', 'f101', native('SparkFun Fio v3', 'SparkFun')],
  ['1b4f', '0d21', native('SparkFun SAMD21 Dev (bootloader)', 'SparkFun')],
  ['1b4f', '8d21', native('SparkFun SAMD21 Dev', 'SparkFun')],
  ['1b4f', '0015', native('SparkFun RedBoard Turbo (bootloader)', 'SparkFun')],
  ['1b4f', 'f015', native('SparkFun RedBoard Turbo', 'SparkFun')],
  ['1b4f', '0026', native('SparkFun Pro Micro RP2040', 'SparkFun')],

  ['1ffb', '0101', native('Pololu A-Star 32U4 (bootloader)', 'Pololu')],
  ['1ffb', '2300', native('Pololu A-Star 32U4', 'Pololu')],
  ['1ffb', '0081', { chip: 'Pololu USB AVR Programmer', vendor: 'Pololu' }],
  ['1ffb', '00b0', { chip: 'Pololu USB AVR Programmer v2', vendor: 'Pololu' }],

  ...particle('06', 'Photon'),
  ...particle('08', 'P1'),
  ...particle('0a', 'Electron'),
  ...particle('0c', 'Argon'),
  ...particle('0d', 'Boron'),
  ...particle('0e', 'Xenon'),
  ...particle('17', 'B-SoM'),
  ...particle('1a', 'Tracker'),
  ...particle('20', 'Photon 2'),
  ...particle('23', 'M-SoM'),
];
