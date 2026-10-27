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

import type { PlatformId } from '../os/platform.js';

export interface DriverRef {
  name: string;
  url: string;
  /** Whether the platform already ships something that binds this chip. */
  bundled?: 'recent' | 'always';
}

export interface UsbDeviceInfo {
  chip: string;
  vendor: string;
  /** Boards this bridge commonly appears on, used to suggest a target. */
  commonBoards?: string[];
  /** Downloads per platform. A missing platform means the OS class driver binds it. */
  drivers?: Partial<Record<PlatformId, DriverRef>>;
  macNote?: string;
  /**
   * False for endpoints that are not serial devices: a debug-only probe
   * interface, a DFU endpoint, a bootloader that presents as mass storage.
   */
  serialPort?: boolean;
}

const key = (vid: string, pid: string) => `${vid.toLowerCase()}:${pid.toLowerCase()}`;

const WCH: Partial<Record<PlatformId, DriverRef>> = {
  win32: {
    name: 'WCH CH34x VCP driver',
    url: 'https://www.wch-ic.com/downloads/CH341SER_EXE.html',
  },
  darwin: {
    name: 'WCH CH34x VCP driver for macOS',
    url: 'https://www.wch-ic.com/downloads/CH34XSER_MAC_ZIP.html',
    bundled: 'recent',
  },
};
const SILABS_URL = 'https://www.silabs.com/developer-tools/usb-to-uart-bridge-vcp-drivers';
const SILABS: Partial<Record<PlatformId, DriverRef>> = {
  win32: { name: 'Silicon Labs CP210x VCP driver', url: SILABS_URL },
  darwin: { name: 'Silicon Labs CP210x VCP driver', url: SILABS_URL, bundled: 'recent' },
};
const FTDI_URL = 'https://ftdichip.com/drivers/vcp-drivers/';
const FTDI: Partial<Record<PlatformId, DriverRef>> = {
  win32: { name: 'FTDI VCP driver', url: FTDI_URL },
  darwin: { name: 'FTDI VCP driver', url: FTDI_URL, bundled: 'always' },
};
const STLINK: Partial<Record<PlatformId, DriverRef>> = {
  win32: {
    name: 'ST-LINK USB driver (STSW-LINK009)',
    url: 'https://www.st.com/en/development-tools/stsw-link009.html',
  },
};
const SEGGER: Partial<Record<PlatformId, DriverRef>> = {
  win32: {
    name: 'SEGGER J-Link software and drivers',
    url: 'https://www.segger.com/downloads/jlink/',
  },
};

const NATIVE_USB_NOTE = 'Native USB: the port disappears and returns across a reset.';

const TABLE = new Map<string, UsbDeviceInfo>([
  [
    key('1a86', '7523'),
    {
      chip: 'CH340',
      vendor: 'WCH',
      commonBoards: ['Arduino Uno clone', 'ESP32 dev board', 'NodeMCU'],
      drivers: WCH,
    },
  ],
  [key('1a86', '7522'), { chip: 'CH340K', vendor: 'WCH', drivers: WCH }],
  [key('1a86', '5523'), { chip: 'CH341', vendor: 'WCH', drivers: WCH }],
  [
    key('1a86', '55d4'),
    { chip: 'CH9102', vendor: 'WCH', commonBoards: ['ESP32-S3 dev board'], drivers: WCH },
  ],
  [key('1a86', '55d3'), { chip: 'CH343', vendor: 'WCH', drivers: WCH }],
  [
    key('10c4', 'ea60'),
    {
      chip: 'CP2102/CP2104',
      vendor: 'Silicon Labs',
      commonBoards: ['ESP32 DevKitC', 'NodeMCU'],
      drivers: SILABS,
    },
  ],
  [key('10c4', 'ea70'), { chip: 'CP2105', vendor: 'Silicon Labs', drivers: SILABS }],
  [key('10c4', 'ea71'), { chip: 'CP2108', vendor: 'Silicon Labs', drivers: SILABS }],
  [
    key('0403', '6001'),
    { chip: 'FT232R', vendor: 'FTDI', commonBoards: ['Arduino Nano (older)'], drivers: FTDI },
  ],
  [
    key('0403', '6010'),
    { chip: 'FT2232', vendor: 'FTDI', commonBoards: ['JTAG adapters'], drivers: FTDI },
  ],
  [key('0403', '6011'), { chip: 'FT4232', vendor: 'FTDI', drivers: FTDI }],
  [key('0403', '6014'), { chip: 'FT232H', vendor: 'FTDI', drivers: FTDI }],
  [key('0403', '6015'), { chip: 'FT231X', vendor: 'FTDI', drivers: FTDI }],

  [
    key('303a', '1001'),
    {
      chip: 'Espressif USB-Serial-JTAG',
      vendor: 'Espressif',
      commonBoards: ['ESP32-S3', 'ESP32-C3', 'ESP32-C6'],
      macNote: NATIVE_USB_NOTE,
    },
  ],
  [
    key('303a', '0002'),
    { chip: 'ESP32-S2 USB CDC', vendor: 'Espressif', macNote: NATIVE_USB_NOTE },
  ],

  [key('2341', '0043'), { chip: 'Arduino Uno', vendor: 'Arduino', commonBoards: ['Uno R3'] }],
  [key('2341', '0001'), { chip: 'Arduino Uno', vendor: 'Arduino', commonBoards: ['Uno R3'] }],
  [
    key('2a03', '0043'),
    { chip: 'Arduino Uno', vendor: 'Arduino (arduino.org)', commonBoards: ['Uno R3'] },
  ],
  [
    key('2341', '0036'),
    { chip: 'Arduino Leonardo (bootloader)', vendor: 'Arduino', commonBoards: ['Leonardo'] },
  ],
  [
    key('2341', '8036'),
    { chip: 'Arduino Leonardo', vendor: 'Arduino', commonBoards: ['Leonardo'] },
  ],
  [
    key('2341', '0010'),
    { chip: 'Arduino Mega 2560', vendor: 'Arduino', commonBoards: ['Mega 2560'] },
  ],
  [
    key('2341', '0042'),
    { chip: 'Arduino Mega 2560 R3', vendor: 'Arduino', commonBoards: ['Mega 2560'] },
  ],
  [
    key('2341', '0070'),
    { chip: 'Arduino Nano ESP32', vendor: 'Arduino', commonBoards: ['Nano ESP32'] },
  ],

  // ST-Link enumerates as a composite device. The debug endpoint below carries
  // no serial interface at all; only the V2-1 and V3 variants add a VCP, and
  // that VCP is a separate interface on the same vid:pid.
  [
    key('0483', '3748'),
    { chip: 'ST-Link/V2', vendor: 'STMicroelectronics', drivers: STLINK, serialPort: false },
  ],
  [
    key('0483', '374b'),
    {
      chip: 'ST-Link/V2-1',
      vendor: 'STMicroelectronics',
      commonBoards: ['Nucleo', 'Discovery'],
      drivers: STLINK,
    },
  ],
  [
    key('0483', '374d'),
    { chip: 'STLINK-V3 (no MSD)', vendor: 'STMicroelectronics', drivers: STLINK },
  ],
  [key('0483', '374e'), { chip: 'STLINK-V3', vendor: 'STMicroelectronics', drivers: STLINK }],
  [key('0483', '374f'), { chip: 'STLINK-V3', vendor: 'STMicroelectronics', drivers: STLINK }],
  [
    key('0483', '3752'),
    { chip: 'STLINK-V3 (no MSD)', vendor: 'STMicroelectronics', drivers: STLINK },
  ],
  [
    key('0483', '3753'),
    {
      chip: 'STLINK-V3E',
      vendor: 'STMicroelectronics',
      commonBoards: ['Nucleo (V3E on-board)'],
      drivers: STLINK,
    },
  ],
  [
    key('0483', '3754'),
    { chip: 'STLINK-V3 (dual VCP)', vendor: 'STMicroelectronics', drivers: STLINK },
  ],
  [key('0483', '3757'), { chip: 'STLINK-V3PWR', vendor: 'STMicroelectronics', drivers: STLINK }],
  [
    key('0483', 'df11'),
    { chip: 'STM32 DFU bootloader', vendor: 'STMicroelectronics', serialPort: false },
  ],
  [key('0483', '5740'), { chip: 'STM32 virtual COM port', vendor: 'STMicroelectronics' }],

  [key('1366', '0105'), { chip: 'J-Link', vendor: 'SEGGER', drivers: SEGGER, serialPort: false }],
  [
    key('1366', '1015'),
    {
      chip: 'J-Link OB',
      vendor: 'SEGGER',
      commonBoards: ['nRF52 DK', 'nRF53 DK'],
      drivers: SEGGER,
    },
  ],

  // Nordic ships boards behind a SEGGER J-Link OB, but its own vid appears on
  // the Dongle and on anything running the Nordic USB CDC stack.
  [
    key('1915', '520f'),
    { chip: 'nRF5 DFU bootloader', vendor: 'Nordic Semiconductor', serialPort: false },
  ],
  [
    key('1915', '521f'),
    {
      chip: 'nRF52840 Dongle (bootloader)',
      vendor: 'Nordic Semiconductor',
      commonBoards: ['nRF52840 Dongle'],
    },
  ],
  [key('1915', 'c00a'), { chip: 'nRF USB CDC', vendor: 'Nordic Semiconductor' }],

  [
    key('2e8a', '000a'),
    { chip: 'RP2040 USB serial', vendor: 'Raspberry Pi', commonBoards: ['Pico'] },
  ],
  [
    key('2e8a', '0003'),
    {
      chip: 'RP2 boot ROM (BOOTSEL)',
      vendor: 'Raspberry Pi',
      commonBoards: ['Pico', 'Pico 2'],
      // In BOOTSEL the chip is a USB mass-storage drive waiting for a .uf2.
      // No serial port exists, and that is the normal, working state.
      serialPort: false,
    },
  ],
  [key('2e8a', '000c'), { chip: 'Debug Probe (CMSIS-DAP)', vendor: 'Raspberry Pi' }],
  [key('0d28', '0204'), { chip: 'DAPLink (CMSIS-DAP)', vendor: 'Arm' }],

  [key('16c0', '0478'), { chip: 'Teensy HalfKay bootloader', vendor: 'PJRC', serialPort: false }],
  [
    key('16c0', '0483'),
    { chip: 'Teensy', vendor: 'PJRC', commonBoards: ['Teensy 4.x', 'Teensy 3.x'] },
  ],
  [key('16c0', '0486'), { chip: 'Teensy RawHID', vendor: 'PJRC', serialPort: false }],
  [key('16c0', '0487'), { chip: 'Teensy Serial+HID', vendor: 'PJRC' }],

  [key('239a', '0029'), { chip: 'Adafruit nRF52840 bootloader', vendor: 'Adafruit' }],
  [key('1b4f', '9203'), { chip: 'SparkFun Pro Micro (bootloader)', vendor: 'SparkFun' }],
  [key('1b4f', '9205'), { chip: 'SparkFun Pro Micro', vendor: 'SparkFun' }],
  [key('1b4f', '9207'), { chip: 'SparkFun Pro Micro 5V (bootloader)', vendor: 'SparkFun' }],
  [key('1b4f', '9208'), { chip: 'SparkFun Pro Micro 5V', vendor: 'SparkFun' }],
]);

interface VendorProfile {
  vendor: string;
  /** Whether an unrecognised product from this vendor should expose a port. */
  serialPort: boolean;
  drivers?: Partial<Record<PlatformId, DriverRef>>;
}

/** Vendors whose devices are development hardware, used when the exact PID is unknown. */
const VENDOR_PROFILES = new Map<string, VendorProfile>([
  ['2341', { vendor: 'Arduino', serialPort: true }],
  ['2a03', { vendor: 'Arduino', serialPort: true }],
  ['303a', { vendor: 'Espressif', serialPort: true }],
  ['0483', { vendor: 'STMicroelectronics', serialPort: true, drivers: STLINK }],
  ['1366', { vendor: 'SEGGER', serialPort: false, drivers: SEGGER }],
  ['1915', { vendor: 'Nordic Semiconductor', serialPort: true }],
  ['239a', { vendor: 'Adafruit', serialPort: true }],
  ['1b4f', { vendor: 'SparkFun', serialPort: true }],
  ['2e8a', { vendor: 'Raspberry Pi', serialPort: true }],
  ['16c0', { vendor: 'PJRC', serialPort: true }],
  ['1a86', { vendor: 'WCH', serialPort: true, drivers: WCH }],
  ['10c4', { vendor: 'Silicon Labs', serialPort: true, drivers: SILABS }],
  ['0403', { vendor: 'FTDI', serialPort: true, drivers: FTDI }],
  ['0d28', { vendor: 'Arm', serialPort: true }],
]);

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

/** True when this vendor makes development boards or debug probes. */
export function isKnownDevVendor(vendorId?: string): boolean {
  if (!vendorId) return false;
  const v = normalizeId(vendorId);
  return VENDOR_PROFILES.has(v) || [...TABLE.keys()].some((k) => k.startsWith(`${v}:`));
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
