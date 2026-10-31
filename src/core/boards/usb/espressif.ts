/**
 * Espressif's vendor id.
 *
 * 303a:1001 is fixed in silicon: every chip with the USB-Serial-JTAG peripheral
 * reports it, so a XIAO ESP32-C3 and an ESP32-P4 kit look identical and the id
 * can only narrow the search to a list. The 0x80xx range is sub-licensed per
 * product, and a board reports it only while running firmware that sets it.
 *
 * ESP32-C2 is missing on purpose: it has no USB peripheral, nor does the original
 * ESP32 or the ESP8266. Those are always seen through a bridge (see `bridges.ts`).
 *
 * Sources: esptool (`USB_JTAG_SERIAL_PID`), esp-usb-bridge Kconfig, esp_tinyusb's
 * `USB_TUSB_PID`, `espressif/usb-pids`, and esp32:esp32 `boards.txt`.
 * [R] Read, not observed on hardware.
 */

import type { UsbEntry } from './types.js';
import { NATIVE_USB_NOTE } from './types.js';

const VID = '303a';
const VENDOR = 'Espressif';

const product = (pid: string, chip: string, vendor: string): UsbEntry => [
  VID,
  pid,
  { chip, vendor, commonBoards: [chip], macNote: NATIVE_USB_NOTE },
];

export const ESPRESSIF_ENTRIES: readonly UsbEntry[] = [
  [
    VID,
    '1001',
    {
      chip: 'Espressif USB-Serial-JTAG',
      vendor: VENDOR,
      commonBoards: [
        'ESP32-S3',
        'ESP32-C3',
        'ESP32-C5',
        'ESP32-C6',
        'ESP32-H2',
        'ESP32-P4',
        'Seeed XIAO ESP32-C3',
      ],
      macNote: NATIVE_USB_NOTE,
    },
  ],
  [
    VID,
    '1002',
    {
      chip: 'ESP USB Bridge',
      vendor: VENDOR,
      commonBoards: ['ESP-Prog-2', 'ESP USB Bridge firmware'],
    },
  ],
  [
    VID,
    '0002',
    {
      chip: 'ESP32-S2 USB CDC',
      vendor: VENDOR,
      commonBoards: ['ESP32-S2', 'ESP32-S3 (USB-OTG)'],
      macNote: NATIVE_USB_NOTE,
    },
  ],
  [
    VID,
    '0003',
    {
      chip: 'ESP32-S2 Native USB',
      vendor: VENDOR,
      commonBoards: ['ESP32-S2'],
      macNote: NATIVE_USB_NOTE,
    },
  ],
  [
    VID,
    '4001',
    {
      // The default esp_tinyusb id with one CDC interface and nothing else. The
      // low bits are a class map, so a composite device gets a different id.
      chip: 'ESP-IDF TinyUSB CDC',
      vendor: VENDOR,
      commonBoards: ['ESP32-S2', 'ESP32-S3', 'ESP32-P4'],
      macNote: NATIVE_USB_NOTE,
    },
  ],

  product('8001', 'Unexpected Maker TinyS2', 'Unexpected Maker'),
  product('80d0', 'Unexpected Maker TinyS3', 'Unexpected Maker'),
  product('80d3', 'Unexpected Maker ProS3', 'Unexpected Maker'),
  product('80d6', 'Unexpected Maker FeatherS3', 'Unexpected Maker'),
  product('80c2', 'LOLIN S2 Mini', 'WEMOS'),
  product('80c5', 'LOLIN S2 Pico', 'WEMOS'),
  product('8161', 'LOLIN S3 Pro', 'WEMOS'),
  product('8167', 'LOLIN S3 Mini', 'WEMOS'),
  product('822b', 'Waveshare ESP32-S3-Zero', 'Waveshare'),
];
