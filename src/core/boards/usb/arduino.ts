/**
 * Boards under Arduino's two vendor ids.
 *
 * Every id here is a `vid.N`/`pid.N` line in a core's `boards.txt`: arduino:avr,
 * arduino:zephyr and esp32:esp32 were read from an installed copy, the rest from
 * the upstream repositories. A board usually owns several ids, and which is
 * which decides `serialPort`:
 *
 * - SAMD and ATmega32U4: `build.pid` is 0x80xx, so that is the sketch, and 0x00xx
 *   is the double-tap bootloader. Both of those present CDC, so both expect a port.
 * - Renesas and Mbed H7: `upload.tool=dfu-util` with `upload.pid` 0x03xx. That id
 *   is a DFU endpoint, which has no serial interface.
 *
 * Ids a core lists without saying which mode they are stay unlabelled rather
 * than guessed at.
 */

import type { UsbDeviceInfo, UsbEntry } from './types.js';
import { NATIVE_USB_NOTE } from './types.js';

const VID = '2341';
const ORG_VID = '2a03';

const board = (
  name: string,
  commonBoards?: string[],
  extra?: Partial<UsbDeviceInfo>,
): UsbDeviceInfo => ({
  chip: name,
  vendor: 'Arduino',
  ...(commonBoards ? { commonBoards } : {}),
  ...extra,
});

// Only rows whose USB identity is a separate converter chip: the 16U2 or 8U2
// on the Uno and Mega, whose port survives a reset of the main MCU.
const bridged = (name: string, commonBoards: string[]): UsbDeviceInfo =>
  board(name, commonBoards, { link: 'uart-bridge' });

const nativeUsb = (name: string, label: string): UsbDeviceInfo =>
  board(name, [label], { macNote: NATIVE_USB_NOTE });

/** A board with a 0x80xx sketch id and a 0x00xx CDC bootloader id. */
const samdPair = (low: string, name: string, vid = VID): UsbEntry[] => {
  const label = name.replace(/^Arduino /, '');
  return [
    [vid, `80${low}`, nativeUsb(name, label)],
    [vid, `00${low}`, nativeUsb(`${name} (bootloader)`, label)],
  ];
};

/** Several ids for one board where the core does not say what separates them. */
const sameBoard = (pids: string[], name: string, vid = VID): UsbEntry[] =>
  pids.map((pid) => [vid, pid, nativeUsb(name, name.replace(/^Arduino /, ''))]);

const dfu = (pid: string, name: string, label: string): UsbEntry => [
  VID,
  pid,
  board(`${name} (DFU bootloader)`, [label], { serialPort: false }),
];

export const ARDUINO_ENTRIES: readonly UsbEntry[] = [
  // ATmega328P and ATmega2560 behind an ATmega16U2 bridge: the port survives a reset.
  [VID, '0001', bridged('Arduino Uno', ['Uno R1', 'Uno R2'])],
  [VID, '0043', bridged('Arduino Uno', ['Uno R3'])],
  [VID, '0243', bridged('Arduino Uno', ['Uno R3'])],
  [VID, '006a', bridged('Arduino Uno', ['Uno R3'])],
  [VID, '0062', board('Arduino Uno Mini', ['Uno Mini'])],
  [VID, '0010', bridged('Arduino Mega 2560', ['Mega 2560'])],
  [VID, '0042', bridged('Arduino Mega 2560 R3', ['Mega 2560'])],
  [VID, '0210', bridged('Arduino Mega 2560', ['Mega 2560'])],
  [VID, '0242', bridged('Arduino Mega 2560', ['Mega 2560'])],
  [VID, '003f', bridged('Arduino Mega ADK', ['Mega ADK'])],
  [VID, '0044', bridged('Arduino Mega ADK', ['Mega ADK'])],

  // The Nano Every's SAMD11 bridge presents the same id in every mode.
  [VID, '0058', board('Arduino Nano Every', ['Nano Every'])],

  ...samdPair('36', 'Arduino Leonardo'),
  ...samdPair('37', 'Arduino Micro'),
  [VID, '0237', nativeUsb('Arduino Micro (bootloader)', 'Micro')],
  [VID, '8237', nativeUsb('Arduino Micro', 'Micro')],
  ...samdPair('38', 'Arduino Robot Control'),
  ...samdPair('39', 'Arduino Robot Motor'),
  ...samdPair('3c', 'Arduino Esplora'),
  ...samdPair('41', 'Arduino Yun'),
  [VID, '0c9f', board('Arduino Gemma (USBtiny bootloader)', ['Gemma'], { serialPort: false })],

  // The Due has two connectors with different identities and upload paths.
  [VID, '003d', board('Arduino Due (Programming Port)', ['Due'])],
  [VID, '003e', nativeUsb('Arduino Due (Native USB Port)', 'Due')],

  ...samdPair('4d', 'Arduino Zero'),
  [VID, '024d', nativeUsb('Arduino Zero (bootloader)', 'Zero')],
  [VID, '824d', nativeUsb('Arduino Zero', 'Zero')],
  ...samdPair('4e', 'Arduino MKR 1000'),
  [VID, '024e', nativeUsb('Arduino MKR 1000 (bootloader)', 'MKR 1000')],
  [VID, '824e', nativeUsb('Arduino MKR 1000', 'MKR 1000')],
  ...samdPair('4f', 'Arduino MKR Zero'),
  ...samdPair('50', 'Arduino MKR FOX 1200'),
  ...samdPair('52', 'Arduino MKR GSM 1400'),
  ...samdPair('53', 'Arduino MKR WAN 1300'),
  ...samdPair('54', 'Arduino MKR WiFi 1010'),
  ...samdPair('55', 'Arduino MKR NB 1500'),
  ...samdPair('56', 'Arduino MKR Vidor 4000'),
  ...samdPair('57', 'Arduino Nano 33 IoT'),
  ...samdPair('59', 'Arduino MKR WAN 1310'),

  // The Mbed core sets no `build.pid` for these, and an RP2040 has no CDC
  // bootloader, so the 0x80xx convention cannot be assumed to hold here.
  ...sameBoard(['005a', '805a', '015a', '025a'], 'Arduino Nano 33 BLE'),
  ...sameBoard(['005d', '805d'], 'Arduino Edge Control'),
  ...sameBoard(['005e', '805e', '015e', '025e'], 'Arduino Nano RP2040 Connect'),
  [VID, '0060', nativeUsb('Arduino Nicla Sense ME', 'Nicla Sense ME')],
  [VID, '0065', nativeUsb('Arduino Nicla Voice', 'Nicla Voice')],
  [VID, '0061', nativeUsb('Arduino Portenta X8', 'Portenta X8')],
  [VID, '0076', nativeUsb('Arduino Stella', 'Stella')],

  ...sameBoard(['025b', '045b', '055b'], 'Arduino Portenta H7'),
  dfu('035b', 'Arduino Portenta H7', 'Portenta H7'),
  ...sameBoard(['0266', '0466'], 'Arduino GIGA R1'),
  dfu('0366', 'Arduino GIGA R1', 'GIGA R1 WiFi'),
  ...sameBoard(['025f', '045f', '055f'], 'Arduino Nicla Vision'),
  dfu('035f', 'Arduino Nicla Vision', 'Nicla Vision'),
  ...sameBoard(['0064', '0164', '0264'], 'Arduino Opta'),
  dfu('0364', 'Arduino Opta', 'Opta'),

  [VID, '0069', nativeUsb('Arduino UNO R4 Minima', 'UNO R4 Minima')],
  dfu('0369', 'Arduino UNO R4 Minima', 'UNO R4 Minima'),
  // The R4 WiFi's ESP32-S3 bridge is also a CMSIS-DAP probe; pyOCD lists 1002 as one.
  [VID, '1002', board('Arduino UNO R4 WiFi', ['UNO R4 WiFi'])],
  [VID, '006d', board('Arduino UNO R4 WiFi', ['UNO R4 WiFi'])],
  [VID, '0074', nativeUsb('Arduino Nano R4', 'Nano R4')],
  dfu('0374', 'Arduino Nano R4', 'Nano R4'),
  [VID, '0068', nativeUsb('Arduino Portenta C33', 'Portenta C33')],
  dfu('0368', 'Arduino Portenta C33', 'Portenta C33'),
  ...sameBoard(['006e', '016e'], 'Arduino Opta Digital'),
  ...sameBoard(['0071', '0171'], 'Arduino Opta Analog'),

  [VID, '0070', nativeUsb('Arduino Nano ESP32', 'Nano ESP32')],
  [VID, '0078', nativeUsb('Arduino UNO Q', 'UNO Q')],

  // The arduino.org vendor id, from the same boards.txt files.
  [ORG_VID, '0043', bridged('Arduino Uno', ['Uno R3'])],
  [ORG_VID, '0010', bridged('Arduino Mega 2560', ['Mega 2560'])],
  [ORG_VID, '0042', bridged('Arduino Mega 2560 R3', ['Mega 2560'])],
  [ORG_VID, '003f', bridged('Arduino Mega ADK', ['Mega ADK'])],
  [ORG_VID, '0044', bridged('Arduino Mega ADK', ['Mega ADK'])],
  [ORG_VID, '003d', board('Arduino Due (Programming Port)', ['Due'])],
  [ORG_VID, '003e', nativeUsb('Arduino Due (Native USB Port)', 'Due')],
  [ORG_VID, '0057', board('Arduino Uno WiFi', ['Uno WiFi'])],
  ...samdPair('36', 'Arduino Leonardo', ORG_VID),
  ...samdPair('37', 'Arduino Micro', ORG_VID),
  ...samdPair('3c', 'Arduino Esplora', ORG_VID),
  ...samdPair('40', 'Arduino Leonardo ETH', ORG_VID),
  ...samdPair('41', 'Arduino Yun', ORG_VID),
  ...samdPair('4d', 'Arduino M0 Pro', ORG_VID),
  ...samdPair('4e', 'Arduino M0', ORG_VID),
  ...samdPair('50', 'Arduino Yun Mini', ORG_VID),
  ...samdPair('56', 'Arduino Industrial 101', ORG_VID),
];
