/**
 * Maker boards: Teensy, Adafruit, Seeed, SparkFun, Pololu and Digispark.
 *
 * Most use a double-tap UF2 bootloader, but a Teensy's upload tool is a helper
 * program rather than a serial bootloader, which is the detail an assistant most
 * often gets wrong. [R] Upload behaviour is from vendor documentation; none has
 * been run.
 */

import { board, fqbn, nrf, sam } from './catalog-builder.js';
import type { ArduinoTarget, BoardEntry, BoardFamily, PlatformIoTarget } from './types.js';

const TEENSY_USB = ['16c0:0483', '16c0:0478'];
const TEENSY_NOTES = [
  'Upload goes through the Teensy Loader that ships with the core. If it waits, press the ' +
    'button on the board.',
  'The USB id follows the USB Type build option, and most types have no serial port.',
];

const teensy = (
  id: string,
  name: string,
  mcu: string,
  aliases: string[],
  fq: string,
  pio: string,
) =>
  board(id, name, 'teensy', mcu, {
    aliases,
    arduino: fqbn('teensy:avr', fq),
    pio: { board: pio, platform: 'teensy' },
    flash: ['arduino_upload', 'pio_upload'],
    recommended: 'arduino',
    usb: TEENSY_USB,
    notes: TEENSY_NOTES,
  });

const UF2 = 'Double-tap RESET for the UF2 bootloader, which is also a serial port and a drive.';
const AF_SAMD = 'adafruit:samd';
const AF_NRF = 'adafruit:nrf52';

const adafruit = (
  id: string,
  name: string,
  family: BoardFamily,
  mcu: string,
  aliases: string[],
  arduino: ArduinoTarget,
  pio: PlatformIoTarget,
  usb: string[],
) =>
  board(id, name, family, mcu, {
    aliases,
    arduino,
    pio,
    flash: ['arduino_upload', 'pio_upload'],
    recommended: 'arduino',
    usb,
    notes: [UF2],
  });

export const MAKER_BOARDS: readonly BoardEntry[] = [
  teensy('teensy-2', 'Teensy 2.0', 'ATmega32U4', ['teensy 2', 'teensy2'], 'teensy2', 'teensy2'),
  teensy(
    'teensy-pp2',
    'Teensy++ 2.0',
    'AT90USB1286',
    ['teensy++ 2', 'teensy pp'],
    'teensypp2',
    'teensy2pp',
  ),
  teensy('teensy-lc', 'Teensy LC', 'MKL26Z64', ['teensy lc'], 'teensyLC', 'teensylc'),
  teensy(
    'teensy-32',
    'Teensy 3.2 / 3.1',
    'MK20DX256',
    ['teensy 3.2', 'teensy 3.1', 'teensy 3'],
    'teensy31',
    'teensy31',
  ),
  teensy('teensy-35', 'Teensy 3.5', 'MK64FX512', ['teensy 3.5'], 'teensy35', 'teensy35'),
  teensy('teensy-36', 'Teensy 3.6', 'MK66FX1M0', ['teensy 3.6'], 'teensy36', 'teensy36'),
  teensy(
    'teensy-40',
    'Teensy 4.0',
    'i.MX RT1062',
    ['teensy 4', 'teensy 4.0', 'teensy40'],
    'teensy40',
    'teensy40',
  ),
  teensy(
    'teensy-41',
    'Teensy 4.1',
    'i.MX RT1062',
    ['teensy 4.1', 'teensy41'],
    'teensy41',
    'teensy41',
  ),

  adafruit(
    'feather-m0',
    'Adafruit Feather M0',
    'samd',
    'ATSAMD21G18',
    ['feather m0'],
    fqbn(AF_SAMD, 'adafruit_feather_m0'),
    sam('adafruit_feather_m0'),
    ['239a:800b', '239a:000b'],
  ),
  adafruit(
    'feather-m0-express',
    'Adafruit Feather M0 Express',
    'samd',
    'ATSAMD21G18',
    ['feather m0 express'],
    fqbn(AF_SAMD, 'adafruit_feather_m0_express'),
    sam('adafruit_feather_m0_express'),
    ['239a:801b', '239a:001b'],
  ),
  adafruit(
    'feather-m4-express',
    'Adafruit Feather M4 Express',
    'samd',
    'ATSAMD51J19',
    ['feather m4', 'feather m4 express'],
    fqbn(AF_SAMD, 'adafruit_feather_m4'),
    sam('adafruit_feather_m4'),
    ['239a:8022', '239a:0022', '239a:8026'],
  ),
  adafruit(
    'itsybitsy-m0',
    'Adafruit ItsyBitsy M0 Express',
    'samd',
    'ATSAMD21G18',
    ['itsybitsy m0'],
    fqbn(AF_SAMD, 'adafruit_itsybitsy_m0'),
    sam('adafruit_itsybitsy_m0'),
    ['239a:800f', '239a:000f'],
  ),
  adafruit(
    'itsybitsy-m4',
    'Adafruit ItsyBitsy M4',
    'samd',
    'ATSAMD51G19',
    ['itsybitsy m4'],
    fqbn(AF_SAMD, 'adafruit_itsybitsy_m4'),
    sam('adafruit_itsybitsy_m4'),
    ['239a:802b', '239a:002b'],
  ),
  adafruit(
    'metro-m0',
    'Adafruit Metro M0 Express',
    'samd',
    'ATSAMD21G18',
    ['metro m0'],
    fqbn(AF_SAMD, 'adafruit_metro_m0'),
    sam('adafruit_metro_m0'),
    ['239a:8013', '239a:0013'],
  ),
  adafruit(
    'metro-m4',
    'Adafruit Metro M4',
    'samd',
    'ATSAMD51J19',
    ['metro m4'],
    fqbn(AF_SAMD, 'adafruit_metro_m4'),
    sam('adafruit_metro_m4'),
    ['239a:8020', '239a:0020'],
  ),
  adafruit(
    'qtpy-m0',
    'Adafruit QT Py M0',
    'samd',
    'ATSAMD21E18',
    ['qt py', 'qtpy', 'qt py m0'],
    fqbn(AF_SAMD, 'adafruit_qtpy_m0'),
    sam('adafruit_qt_py_m0'),
    ['239a:80cb', '239a:00cb'],
  ),
  adafruit(
    'trinket-m0',
    'Adafruit Trinket M0',
    'samd',
    'ATSAMD21E18',
    ['trinket m0'],
    fqbn(AF_SAMD, 'adafruit_trinket_m0'),
    sam('adafruit_trinket_m0'),
    ['239a:801e', '239a:001e'],
  ),
  adafruit(
    'cpx',
    'Adafruit Circuit Playground Express',
    'samd',
    'ATSAMD21G18',
    ['circuit playground express', 'cpx', 'circuit playground'],
    fqbn(AF_SAMD, 'adafruit_circuitplayground_m0'),
    sam('adafruit_circuitplayground_m0'),
    ['239a:8018', '239a:0018'],
  ),
  adafruit(
    'feather-nrf52840',
    'Adafruit Feather nRF52840 Express',
    'nrf52',
    'nRF52840',
    ['feather nrf52840', 'feather nrf52'],
    fqbn(AF_NRF, 'feather52840'),
    nrf('adafruit_feather_nrf52840'),
    ['239a:8029', '239a:0029'],
  ),
  adafruit(
    'feather-nrf52840-sense',
    'Adafruit Feather nRF52840 Sense',
    'nrf52',
    'nRF52840',
    ['feather sense', 'feather nrf52840 sense'],
    fqbn(AF_NRF, 'feather52840sense'),
    nrf('adafruit_feather_nrf52840_sense'),
    ['239a:8087', '239a:0087'],
  ),
  adafruit(
    'itsybitsy-nrf52840',
    'Adafruit ItsyBitsy nRF52840 Express',
    'nrf52',
    'nRF52840',
    ['itsybitsy nrf52840'],
    fqbn(AF_NRF, 'itsybitsy52840'),
    nrf('adafruit_itsybitsy_nrf52840'),
    ['239a:8051', '239a:0051'],
  ),

  board('xiao-samd21', 'Seeed XIAO SAMD21', 'samd', 'ATSAMD21G18', {
    aliases: ['xiao', 'seeed xiao', 'seeeduino xiao', 'xiao samd21', 'xiao m0'],
    arduino: fqbn('Seeeduino:samd', 'seeed_XIAO_m0'),
    pio: sam('seeed_xiao'),
    flash: ['arduino_upload', 'pio_upload'],
    recommended: 'arduino',
    usb: ['2886:802f', '2886:002f'],
    notes: ['Short the two RST pads twice quickly to enter the UF2 bootloader.'],
  }),
  board('xiao-nrf52840', 'Seeed XIAO nRF52840', 'nrf52', 'nRF52840', {
    aliases: ['xiao nrf52840', 'xiao ble', 'seeed xiao nrf52840'],
    arduino: fqbn('Seeeduino:nrf52', 'xiaonRF52840'),
    flash: ['arduino_upload'],
    recommended: 'arduino',
    usb: ['2886:8044', '2886:0044'],
    notes: ['Double-tap RESET for the UF2 bootloader. PlatformIO has no official board for it.'],
  }),
  board('xiao-nrf52840-sense', 'Seeed XIAO nRF52840 Sense', 'nrf52', 'nRF52840', {
    aliases: ['xiao nrf52840 sense', 'xiao ble sense'],
    arduino: fqbn('Seeeduino:nrf52', 'xiaonRF52840Sense'),
    flash: ['arduino_upload'],
    recommended: 'arduino',
    usb: ['2886:8045', '2886:0045'],
    notes: ['Double-tap RESET for the UF2 bootloader. PlatformIO has no official board for it.'],
  }),
  board('wio-terminal', 'Seeed Wio Terminal', 'samd', 'ATSAMD51P19', {
    aliases: ['wio terminal', 'seeed wio'],
    arduino: fqbn('Seeeduino:samd', 'seeed_wio_terminal'),
    pio: sam('seeed_wio_terminal'),
    flash: ['arduino_upload', 'pio_upload'],
    recommended: 'arduino',
    usb: ['2886:802d', '2886:002d'],
  }),

  board('sparkfun-pro-micro-5v', 'SparkFun Pro Micro 5V/16MHz', 'avr', 'ATmega32U4', {
    aliases: ['pro micro', 'sparkfun pro micro', 'pro micro 5v', 'promicro'],
    arduino: fqbn('SparkFun:avr', 'promicro:cpu=16MHzatmega32U4'),
    pio: { board: 'sparkfun_promicro16', platform: 'atmelavr' },
    flash: ['arduino_upload', 'pio_upload'],
    recommended: 'arduino',
    usb: ['1b4f:9206', '1b4f:9205'],
    notes: [
      'Short RST to GND twice for an 8 second bootloader window. Building for the wrong ' +
        'voltage variant bricks USB until the bootloader is reached this way.',
    ],
  }),
  board('sparkfun-pro-micro-3v3', 'SparkFun Pro Micro 3.3V/8MHz', 'avr', 'ATmega32U4', {
    aliases: ['pro micro 3.3v', 'pro micro 8mhz'],
    arduino: fqbn('SparkFun:avr', 'promicro:cpu=8MHzatmega32U4'),
    pio: { board: 'sparkfun_promicro8', platform: 'atmelavr' },
    flash: ['arduino_upload', 'pio_upload'],
    recommended: 'arduino',
    usb: ['1b4f:9204', '1b4f:9203'],
  }),
  board('sparkfun-redboard', 'SparkFun RedBoard', 'avr', 'ATmega328P', {
    aliases: ['redboard', 'sparkfun redboard'],
    arduino: fqbn('SparkFun:avr', 'RedBoard'),
    pio: { board: 'sparkfun_redboard', platform: 'atmelavr' },
    flash: ['arduino_upload', 'pio_upload'],
    recommended: 'arduino',
    bridges: ['0403:6015', '1a86:7523'],
  }),
  board('sparkfun-redboard-turbo', 'SparkFun RedBoard Turbo', 'samd', 'ATSAMD21G18', {
    aliases: ['redboard turbo'],
    arduino: fqbn('SparkFun:samd', 'RedBoard_Turbo'),
    pio: sam('sparkfun_redboard_turbo'),
    flash: ['arduino_upload', 'pio_upload'],
    recommended: 'arduino',
    usb: ['1b4f:f015', '1b4f:0015'],
  }),
  board('pololu-a-star-32u4', 'Pololu A-Star 32U4', 'avr', 'ATmega32U4', {
    aliases: ['a-star', 'a star', 'pololu a-star'],
    pio: { board: 'a-star32U4', platform: 'atmelavr' },
    arduino: fqbn('pololu-a-star:avr', 'a-star32U4'),
    flash: ['arduino_upload', 'pio_upload'],
    recommended: 'arduino',
    usb: ['1ffb:2300', '1ffb:0101'],
  }),
  board('digispark', 'Digispark ATtiny85', 'avr', 'ATtiny85', {
    aliases: ['digispark', 'attiny85 usb'],
    pio: { board: 'digispark-tiny', platform: 'atmelavr' },
    flash: ['pio_upload'],
    recommended: 'platformio',
    usb: ['16d0:0753'],
    notes: ['Plug it in only when the upload asks: the bootloader lasts about five seconds.'],
  }),
];
