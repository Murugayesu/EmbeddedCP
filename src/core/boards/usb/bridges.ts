/**
 * USB-to-UART bridges.
 *
 * A bridge identifies the chip on the board, never the board: a CH340 can sit
 * on an Uno clone, a NodeMCU or a bare adapter. ESP8266 and classic ESP32 boards
 * have no USB of their own, so this is the only identity they ever show, which
 * is why `commonBoards` is a list of suggestions rather than an answer.
 *
 * Sources: Linux `ch341.c`, `cp210x.c`, `pl2303.h` and `usb.ids`, and WCH's own
 * `ch343ser_linux` id table. [R] Read, not observed on hardware.
 */

import { FTDI, SILABS, WCH, WCH_CDC } from './drivers.js';
import type { UsbDeviceInfo, UsbEntry } from './types.js';

const wch = (pid: string, chip: string, commonBoards?: string[]): UsbEntry => [
  '1a86',
  pid,
  {
    chip,
    vendor: 'WCH',
    link: 'uart-bridge',
    drivers: WCH,
    ...(commonBoards ? { commonBoards } : {}),
  },
];

const wchCdc = (pid: string, chip: string, commonBoards?: string[]): UsbEntry => [
  '1a86',
  pid,
  {
    chip,
    vendor: 'WCH',
    link: 'uart-bridge',
    drivers: WCH_CDC,
    ...(commonBoards ? { commonBoards } : {}),
  },
];

const silabs = (pid: string, chip: string, commonBoards?: string[]): UsbEntry => [
  '10c4',
  pid,
  {
    chip,
    vendor: 'Silicon Labs',
    link: 'uart-bridge',
    drivers: SILABS,
    ...(commonBoards ? { commonBoards } : {}),
  },
];

const ftdi = (pid: string, chip: string, commonBoards?: string[]): UsbEntry => [
  '0403',
  pid,
  {
    chip,
    vendor: 'FTDI',
    link: 'uart-bridge',
    drivers: FTDI,
    ...(commonBoards ? { commonBoards } : {}),
  },
];

// Prolific carries no driver reference: Windows Update delivers one, and the
// vendor's download page that used to be linked for it now returns 404.
const prolific = (pid: string, chip: string): UsbEntry => [
  '067b',
  pid,
  { chip, vendor: 'Prolific', link: 'uart-bridge' } satisfies UsbDeviceInfo,
];

const ESP_DEV = 'ESP32 dev board';

export const BRIDGE_ENTRIES: readonly UsbEntry[] = [
  wch('7523', 'CH340', [
    'Arduino Uno clone',
    'Arduino Nano clone',
    ESP_DEV,
    'NodeMCU',
    'Wemos D1 mini',
  ]),
  wch('7522', 'CH340K'),
  wch('5523', 'CH341'),
  wchCdc('55d2', 'CH342'),
  wchCdc('55d3', 'CH343', ['ESP32-S3 DevKit', 'ESP32-C3 DevKit']),
  wchCdc('55d4', 'CH9102', [ESP_DEV, 'ESP32-S3 dev board', 'M5Stack Core2']),
  wchCdc('55d5', 'CH344'),
  wchCdc('55d6', 'CH9143'),
  wchCdc('55d7', 'CH9103'),
  wchCdc('55d8', 'CH9101'),
  wchCdc('55df', 'CH9104'),
  wchCdc('55da', 'CH347T (mode 0)'),
  wchCdc('55db', 'CH347T (mode 1)'),
  wchCdc('55dd', 'CH347T (mode 3)'),
  wchCdc('55de', 'CH347F'),
  [
    '1a86',
    '5512',
    {
      // The same silicon as 5523 strapped for I2C and SPI, as on the common
      // CH341A flash programmer. There is no UART to enumerate in this mode.
      chip: 'CH341 (EPP/I2C/SPI mode)',
      vendor: 'WCH',
      commonBoards: ['CH341A programmer'],
      serialPort: false,
    },
  ],

  silabs('ea60', 'CP210x (CP2102/CP2102N/CP2104)', [
    'ESP32 DevKitC',
    'ESP32 DOIT DevKit',
    'NodeMCU',
    'ESP32-C3-DevKitM-1',
    'Adafruit Feather HUZZAH',
  ]),
  silabs('ea61', 'CP210x (factory default)'),
  silabs('ea63', 'CP210x (Windows Update id)'),
  silabs('ea70', 'CP2105'),
  silabs('ea71', 'CP2108'),
  silabs('ea7a', 'CP2105 (Windows Update id)'),
  silabs('ea7b', 'CP2108 (Windows Update id)'),

  ftdi('6001', 'FT232R', ['Arduino Nano (older)', 'Arduino Duemilanove', 'FTDI cable']),
  ftdi('6010', 'FT2232', ['ESP-Prog', 'JTAG adapters', 'Sipeed RV-Debugger', 'Sipeed Tang Nano']),
  ftdi('6011', 'FT4232'),
  ftdi('6014', 'FT232H', ['Adafruit FT232H breakout']),
  ftdi('6015', 'FT231X/FT230X', ['SparkFun RedBoard', 'SparkFun FTDI Basic']),

  prolific('2303', 'PL2303'),
  prolific('2304', 'PL2303TB'),
  prolific('23a3', 'PL2303GC'),
  prolific('23b3', 'PL2303GB'),
  prolific('23c3', 'PL2303GT'),
  prolific('23d3', 'PL2303GL'),
  prolific('23e3', 'PL2303GE'),
  prolific('23f3', 'PL2303GS'),
];
