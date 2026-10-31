/**
 * Boards made by Arduino.
 *
 * FQBNs for arduino:avr came from `arduino-cli board listall`, and the rest from
 * each core's `boards.txt`. PlatformIO ids came from `pio boards --json-output`.
 * Where a toolchain has no id for a board the field is left out on purpose: a
 * made-up id fails later and further from the cause than a missing one.
 */

import type { BoardEntry, BoardFamily, PlatformIoTarget } from './types.js';

const ATMEGA328P = 'ATmega328P';
const ATMEGA32U4 = 'ATmega32U4';
const SAMD21 = 'ATSAMD21G18';
const USB_16U2 = 'Native USB is absent: the on-board ATmega16U2 is the USB-to-serial bridge.';
const DOUBLE_TAP = 'If the port vanishes, double-tap RESET to enter the bootloader, then retry.';
const CATERINA =
  'The port changes across upload: the sketch and the bootloader enumerate separately.';

interface Spec {
  family: BoardFamily;
  mcu: string;
  fqbn: string;
  aliases?: string[];
  pio?: PlatformIoTarget;
  usb?: string[];
  bridges?: string[];
  notes?: string[];
}

const pio = (board: string, platform: string): PlatformIoTarget => ({ board, platform });
const avrPio = (board: string) => pio(board, 'atmelavr');
const samPio = (board: string) => pio(board, 'atmelsam');

function arduino(id: string, name: string, spec: Spec): BoardEntry {
  const core = spec.fqbn.split(':').slice(0, 2).join(':');
  return {
    id,
    name,
    aliases: spec.aliases ?? [],
    family: spec.family,
    mcu: spec.mcu,
    arduino: { fqbn: spec.fqbn, core },
    ...(spec.pio ? { platformio: spec.pio } : {}),
    flash: spec.pio ? ['arduino_upload', 'pio_upload'] : ['arduino_upload'],
    recommended: 'arduino',
    ...(spec.usb ? { usb: spec.usb } : {}),
    ...(spec.bridges ? { bridges: spec.bridges } : {}),
    ...(spec.notes ? { notes: spec.notes } : {}),
  };
}

const mkr = (id: string, name: string, low: string, board: string, aliases: string[]) =>
  arduino(id, name, {
    family: 'samd',
    mcu: SAMD21,
    fqbn: `arduino:samd:${id.replace(/-/g, '')}`,
    aliases,
    pio: samPio(board),
    usb: [`2341:80${low}`, `2341:00${low}`],
    notes: [DOUBLE_TAP],
  });

export const ARDUINO_BOARDS: readonly BoardEntry[] = [
  arduino('arduino-uno', 'Arduino Uno R3', {
    family: 'avr',
    mcu: ATMEGA328P,
    fqbn: 'arduino:avr:uno',
    aliases: ['uno', 'uno r3', 'arduino uno', 'uno clone', 'genuino uno'],
    pio: avrPio('uno'),
    usb: ['2341:0043', '2341:0001', '2341:0243', '2341:006a', '2a03:0043'],
    bridges: ['1a86:7523'],
    notes: [USB_16U2, 'Clones usually carry a CH340, which needs a driver on Windows.'],
  }),
  arduino('arduino-nano', 'Arduino Nano', {
    family: 'avr',
    mcu: ATMEGA328P,
    fqbn: 'arduino:avr:nano',
    aliases: ['nano', 'nano v3', 'arduino nano', 'nano clone'],
    pio: avrPio('nanoatmega328new'),
    bridges: ['0403:6001', '1a86:7523'],
    notes: [
      'A sync error on upload usually means the old bootloader: retry with ' +
        'fqbn arduino:avr:nano:cpu=atmega328old (PlatformIO board nanoatmega328).',
    ],
  }),
  arduino('arduino-mega', 'Arduino Mega 2560', {
    family: 'avr',
    mcu: 'ATmega2560',
    fqbn: 'arduino:avr:mega',
    aliases: ['mega', 'mega 2560', 'mega2560', 'arduino mega'],
    pio: avrPio('megaatmega2560'),
    usb: ['2341:0042', '2341:0010', '2341:0210', '2341:0242', '2a03:0042', '2a03:0010'],
    bridges: ['1a86:7523'],
  }),
  arduino('arduino-leonardo', 'Arduino Leonardo', {
    family: 'avr',
    mcu: ATMEGA32U4,
    fqbn: 'arduino:avr:leonardo',
    aliases: ['leonardo', 'arduino leonardo'],
    pio: avrPio('leonardo'),
    usb: ['2341:8036', '2341:0036', '2a03:8036', '2a03:0036'],
    notes: [CATERINA],
  }),
  arduino('arduino-micro', 'Arduino Micro', {
    family: 'avr',
    mcu: ATMEGA32U4,
    fqbn: 'arduino:avr:micro',
    aliases: ['micro', 'arduino micro'],
    pio: avrPio('micro'),
    usb: ['2341:8037', '2341:0037', '2341:8237', '2341:0237', '2a03:8037', '2a03:0037'],
    notes: [CATERINA],
  }),
  arduino('arduino-pro-mini', 'Arduino Pro Mini', {
    family: 'avr',
    mcu: ATMEGA328P,
    fqbn: 'arduino:avr:pro',
    aliases: ['pro mini', 'arduino pro mini', 'promini'],
    pio: avrPio('pro16MHzatmega328'),
    bridges: ['0403:6001', '1a86:7523'],
    notes: [
      'Has no USB: wire a 3.3V or 5V USB-serial adapter, including DTR for auto-reset.',
      'The 3.3V 8 MHz board needs fqbn arduino:avr:pro:cpu=8MHzatmega328 ' +
        '(PlatformIO board pro8MHzatmega328).',
    ],
  }),
  arduino('arduino-yun', 'Arduino Yun', {
    family: 'avr',
    mcu: ATMEGA32U4,
    fqbn: 'arduino:avr:yun',
    aliases: ['yun', 'arduino yun'],
    pio: avrPio('yun'),
    usb: ['2341:8041', '2341:0041', '2a03:8041', '2a03:0041'],
  }),
  arduino('arduino-lilypad-usb', 'LilyPad Arduino USB', {
    family: 'avr',
    mcu: ATMEGA32U4,
    fqbn: 'arduino:avr:LilyPadUSB',
    aliases: ['lilypad usb', 'lilypad'],
    pio: avrPio('LilyPadUSB'),
    usb: ['1b4f:9208', '1b4f:9207'],
  }),
  arduino('arduino-uno-wifi-rev2', 'Arduino UNO WiFi Rev2', {
    family: 'megaavr',
    mcu: 'ATmega4809',
    fqbn: 'arduino:megaavr:uno2018',
    aliases: ['uno wifi rev2', 'uno wifi r2', 'uno wifi'],
    pio: pio('uno_wifi_rev2', 'atmelmegaavr'),
    usb: ['03eb:2145'],
  }),
  arduino('arduino-nano-every', 'Arduino Nano Every', {
    family: 'megaavr',
    mcu: 'ATmega4809',
    fqbn: 'arduino:megaavr:nona4809',
    aliases: ['nano every', 'every'],
    pio: pio('nano_every', 'atmelmegaavr'),
    usb: ['2341:0058'],
  }),
  arduino('arduino-uno-r4-minima', 'Arduino UNO R4 Minima', {
    family: 'renesas',
    mcu: 'Renesas RA4M1',
    fqbn: 'arduino:renesas_uno:minima',
    aliases: ['uno r4 minima', 'r4 minima', 'minima'],
    pio: pio('uno_r4_minima', 'renesas-ra'),
    usb: ['2341:0069', '2341:0369'],
    notes: [
      'Uploads through DFU at 2341:0369, which has no serial port. If it stalls, ' +
        'double-tap RESET to enter DFU.',
    ],
  }),
  arduino('arduino-uno-r4-wifi', 'Arduino UNO R4 WiFi', {
    family: 'renesas',
    mcu: 'Renesas RA4M1',
    fqbn: 'arduino:renesas_uno:unor4wifi',
    aliases: ['uno r4 wifi', 'r4 wifi', 'uno r4'],
    pio: pio('uno_r4_wifi', 'renesas-ra'),
    usb: ['2341:1002', '2341:006d'],
    notes: ['An on-board ESP32-S3 is the USB bridge, and it also presents CMSIS-DAP.'],
  }),
  arduino('arduino-nano-r4', 'Arduino Nano R4', {
    family: 'renesas',
    mcu: 'Renesas RA4M1',
    fqbn: 'arduino:renesas_uno:nanor4',
    aliases: ['nano r4'],
    pio: pio('nano_r4', 'renesas-ra'),
    usb: ['2341:0074', '2341:0374'],
  }),
  arduino('arduino-uno-q', 'Arduino UNO Q', {
    family: 'stm32u5',
    mcu: 'STM32U585 with Qualcomm QRB2210',
    fqbn: 'arduino:zephyr:unoq',
    aliases: ['uno q', 'unoq'],
    pio: pio('uno_q', 'arduinoq'),
    usb: ['2341:0078'],
    notes: [
      'Two processors: the sketch runs on the STM32, uploaded by the core through ' +
        'the Linux side, not over a plain serial bootloader.',
    ],
  }),
  arduino('arduino-due', 'Arduino Due', {
    family: 'sam',
    mcu: 'ATSAM3X8E',
    fqbn: 'arduino:sam:arduino_due_x_dbg',
    aliases: ['due', 'arduino due'],
    pio: samPio('due'),
    usb: ['2341:003d', '2341:003e', '2a03:003d', '2a03:003e'],
    notes: [
      'Two USB ports with different targets. Programming Port (2341:003d) uses this ' +
        'fqbn; Native USB (2341:003e) uses arduino:sam:arduino_due_x and PlatformIO dueUSB.',
    ],
  }),
  arduino('arduino-zero', 'Arduino Zero', {
    family: 'samd',
    mcu: SAMD21,
    fqbn: 'arduino:samd:arduino_zero_edbg',
    aliases: ['zero', 'arduino zero'],
    pio: samPio('zero'),
    usb: ['03eb:2157', '2341:804d', '2341:004d'],
    notes: [
      'Two USB ports. Programming Port is an EDBG debugger (03eb:2157) and uses this ' +
        'fqbn; Native USB uses arduino:samd:arduino_zero_native and PlatformIO zeroUSB.',
    ],
  }),
  mkr('mkrzero', 'Arduino MKR Zero', '4f', 'mkrzero', ['mkr zero', 'mkrzero']),
  mkr('mkr1000', 'Arduino MKR 1000 WiFi', '4e', 'mkr1000USB', ['mkr 1000', 'mkr1000']),
  mkr('mkrwifi1010', 'Arduino MKR WiFi 1010', '54', 'mkrwifi1010', ['mkr wifi 1010', 'mkr1010']),
  mkr('mkrfox1200', 'Arduino MKR FOX 1200', '50', 'mkrfox1200', ['mkr fox 1200', 'mkrfox']),
  mkr('mkrwan1300', 'Arduino MKR WAN 1300', '53', 'mkrwan1300', ['mkr wan 1300']),
  mkr('mkrwan1310', 'Arduino MKR WAN 1310', '59', 'mkrwan1310', ['mkr wan 1310']),
  mkr('mkrgsm1400', 'Arduino MKR GSM 1400', '52', 'mkrgsm1400', ['mkr gsm 1400']),
  mkr('mkrnb1500', 'Arduino MKR NB 1500', '55', 'mkrnb1500', ['mkr nb 1500']),
  mkr('mkrvidor4000', 'Arduino MKR Vidor 4000', '56', 'mkrvidor4000', ['mkr vidor 4000']),
  arduino('arduino-nano-33-iot', 'Arduino Nano 33 IoT', {
    family: 'samd',
    mcu: SAMD21,
    fqbn: 'arduino:samd:nano_33_iot',
    aliases: ['nano 33 iot', 'nano33 iot'],
    pio: samPio('nano_33_iot'),
    usb: ['2341:8057', '2341:0057'],
    notes: [DOUBLE_TAP],
  }),
  arduino('arduino-nano-33-ble', 'Arduino Nano 33 BLE', {
    family: 'nrf52',
    mcu: 'nRF52840',
    fqbn: 'arduino:mbed_nano:nano33ble',
    aliases: ['nano 33 ble', 'nano 33 ble sense', 'nano33ble'],
    pio: pio('nano33ble', 'nordicnrf52'),
    usb: ['2341:805a', '2341:005a', '2341:015a', '2341:025a'],
    notes: [DOUBLE_TAP],
  }),
  arduino('arduino-nano-rp2040-connect', 'Arduino Nano RP2040 Connect', {
    family: 'rp2040',
    mcu: 'RP2040',
    fqbn: 'arduino:mbed_nano:nanorp2040connect',
    aliases: ['nano rp2040 connect', 'nano rp2040'],
    pio: pio('nanorp2040connect', 'raspberrypi'),
    usb: ['2341:005e', '2341:805e', '2341:015e', '2341:025e'],
  }),
  arduino('arduino-nano-esp32', 'Arduino Nano ESP32', {
    family: 'esp32-s3',
    mcu: 'ESP32-S3',
    fqbn: 'esp32:esp32:nano_nora',
    aliases: ['nano esp32', 'nano nora'],
    pio: pio('arduino_nano_esp32', 'espressif32'),
    usb: ['2341:0070'],
  }),
  arduino('arduino-portenta-h7', 'Arduino Portenta H7', {
    family: 'stm32h7',
    mcu: 'STM32H747',
    fqbn: 'arduino:mbed_portenta:envie_m7',
    aliases: ['portenta', 'portenta h7'],
    pio: pio('portenta_h7_m7', 'ststm32'),
    usb: ['2341:025b', '2341:035b', '2341:045b', '2341:055b'],
    notes: ['Uploads through DFU at 2341:035b, which has no serial port. Double-tap RESET.'],
  }),
  arduino('arduino-portenta-c33', 'Arduino Portenta C33', {
    family: 'renesas',
    mcu: 'Renesas RA6M5',
    fqbn: 'arduino:renesas_portenta:portenta_c33',
    aliases: ['portenta c33'],
    pio: pio('portenta_c33', 'renesas-ra'),
    usb: ['2341:0068', '2341:0368'],
  }),
  arduino('arduino-giga-r1', 'Arduino GIGA R1 WiFi', {
    family: 'stm32h7',
    mcu: 'STM32H747',
    fqbn: 'arduino:mbed_giga:giga',
    aliases: ['giga', 'giga r1', 'giga r1 wifi'],
    pio: pio('giga_r1_m7', 'ststm32'),
    usb: ['2341:0266', '2341:0366', '2341:0466'],
    notes: ['Uploads through DFU at 2341:0366, which has no serial port. Double-tap RESET.'],
  }),
  arduino('arduino-nicla-vision', 'Arduino Nicla Vision', {
    family: 'stm32h7',
    mcu: 'STM32H747',
    fqbn: 'arduino:mbed_nicla:nicla_vision',
    aliases: ['nicla vision', 'nicla'],
    pio: pio('nicla_vision', 'ststm32'),
    usb: ['2341:025f', '2341:035f', '2341:045f', '2341:055f'],
  }),
];
