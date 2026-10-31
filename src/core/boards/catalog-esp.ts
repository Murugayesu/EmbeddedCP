/**
 * Espressif boards.
 *
 * ESP8266 and the classic ESP32 have no USB peripheral, so they can only ever be
 * told apart from other boards by what the user says: the id seen on the host is
 * the bridge. PlatformIO's official `espressif32` platform lists no ESP32-C2, C5,
 * H2 or P4 board, so those entries have no `platformio` target rather than a
 * guessed one. arduino-esp32 lists no ESP32-C2 board either.
 */

import type { BoardEntry, BoardFamily, FlashMethod } from './types.js';

const BOOT_BUTTON =
  'If esptool cannot connect, hold BOOT, tap RESET, release BOOT, then flash again.';
const NATIVE_JTAG =
  'USB-Serial-JTAG reports 303a:1001 on every chip, so the id cannot name the board.';
const NO_USB = 'No native USB: the host only sees the USB-to-serial bridge chip.';

const JTAG = '303a:1001';
const CH340 = '1a86:7523';
const CP210X = '10c4:ea60';
const CH9102 = '1a86:55d4';

interface Spec {
  aliases: string[];
  target?: string;
  fqbn?: string;
  pio?: string;
  usb?: string[];
  bridges?: string[];
  notes?: string[];
  recommended?: BoardEntry['recommended'];
  micropython?: boolean;
}

function esp(id: string, name: string, family: BoardFamily, mcu: string, spec: Spec): BoardEntry {
  const flash: FlashMethod[] = [];
  if (spec.target) flash.push('esp_flash');
  if (spec.fqbn) flash.push('arduino_upload');
  if (spec.pio) flash.push('pio_upload');
  if (spec.micropython !== false) flash.push('mpy_put');
  return {
    id,
    name,
    aliases: spec.aliases,
    family,
    mcu,
    ...(spec.fqbn ? { arduino: { fqbn: spec.fqbn, core: 'esp32:esp32' } } : {}),
    ...(spec.pio ? { platformio: { board: spec.pio, platform: 'espressif32' } } : {}),
    ...(spec.target ? { espIdfTarget: spec.target } : {}),
    flash,
    recommended: spec.recommended ?? 'espidf',
    ...(spec.usb ? { usb: spec.usb } : {}),
    ...(spec.bridges ? { bridges: spec.bridges } : {}),
    ...(spec.notes ? { notes: spec.notes } : {}),
  };
}

function esp8266(
  id: string,
  name: string,
  aliases: string[],
  fqbnBoard: string,
  pio: string,
  bridges: string[],
  notes: string[] = [],
): BoardEntry {
  return {
    id,
    name,
    aliases,
    family: 'esp8266',
    mcu: 'ESP8266',
    arduino: { fqbn: `esp8266:esp8266:${fqbnBoard}`, core: 'esp8266:esp8266' },
    platformio: { board: pio, platform: 'espressif8266' },
    flash: ['arduino_upload', 'pio_upload', 'mpy_put'],
    recommended: 'arduino',
    bridges,
    notes: [NO_USB, ...notes],
  };
}

export const ESP_BOARDS: readonly BoardEntry[] = [
  esp('esp32-devkitc', 'ESP32 DevKitC', 'esp32', 'ESP32', {
    aliases: ['esp32', 'esp32 dev module', 'esp32 devkit', 'esp32 wroom', 'esp32 wroom 32'],
    target: 'esp32',
    fqbn: 'esp32:esp32:esp32',
    pio: 'esp32dev',
    bridges: [CP210X, CH340, CH9102],
    notes: [NO_USB, BOOT_BUTTON],
  }),
  esp('esp32-doit-devkit-v1', 'DOIT ESP32 DevKit V1', 'esp32', 'ESP32', {
    aliases: ['doit devkit', 'esp32 doit', 'doit esp32'],
    target: 'esp32',
    fqbn: 'esp32:esp32:esp32doit-devkit-v1',
    pio: 'esp32doit-devkit-v1',
    bridges: [CP210X, CH340],
    notes: [NO_USB, BOOT_BUTTON],
  }),
  esp('esp32-wrover-kit', 'ESP-WROVER-KIT', 'esp32', 'ESP32', {
    aliases: ['wrover kit', 'esp wrover'],
    target: 'esp32',
    fqbn: 'esp32:esp32:esp32wroverkit',
    pio: 'esp-wrover-kit',
    bridges: ['0403:6010'],
    notes: [NO_USB],
  }),
  esp('esp32-s2-saola', 'ESP32-S2-Saola-1', 'esp32-s2', 'ESP32-S2', {
    aliases: ['esp32-s2', 'esp32s2', 'saola'],
    target: 'esp32s2',
    fqbn: 'esp32:esp32:esp32s2',
    pio: 'esp32-s2-saola-1',
    usb: ['303a:0002'],
    bridges: [CP210X],
    notes: [BOOT_BUTTON],
  }),
  esp('esp32-s3-devkitc', 'ESP32-S3-DevKitC-1', 'esp32-s3', 'ESP32-S3', {
    aliases: ['esp32-s3', 'esp32s3', 's3 devkit', 'esp32 s3 devkitc'],
    target: 'esp32s3',
    fqbn: 'esp32:esp32:esp32s3',
    pio: 'esp32-s3-devkitc-1',
    usb: [JTAG],
    bridges: ['1a86:55d3', CP210X],
    notes: [
      'Two USB connectors: UART through a bridge, and USB through USB-Serial-JTAG.',
      BOOT_BUTTON,
    ],
  }),
  esp('esp32-c2-devkit', 'ESP8684-DevKitM-1 (ESP32-C2)', 'esp32-c2', 'ESP32-C2', {
    aliases: ['esp32-c2', 'esp32c2', 'esp8684'],
    target: 'esp32c2',
    bridges: [CP210X, CH340],
    micropython: false,
    notes: [NO_USB, 'ESP-IDF only: arduino-esp32 and PlatformIO list no ESP32-C2 board.'],
  }),
  esp('esp32-c3-devkitm', 'ESP32-C3-DevKitM-1', 'esp32-c3', 'ESP32-C3', {
    aliases: ['esp32-c3', 'esp32c3', 'c3 devkit'],
    target: 'esp32c3',
    fqbn: 'esp32:esp32:esp32c3',
    pio: 'esp32-c3-devkitm-1',
    usb: [JTAG],
    bridges: [CP210X],
    notes: [NATIVE_JTAG, BOOT_BUTTON],
  }),
  esp('esp32-c5-devkitc', 'ESP32-C5-DevKitC-1', 'esp32-c5', 'ESP32-C5', {
    aliases: ['esp32-c5', 'esp32c5'],
    target: 'esp32c5',
    fqbn: 'esp32:esp32:esp32c5',
    usb: [JTAG],
    micropython: false,
    notes: [NATIVE_JTAG, 'PlatformIO lists no ESP32-C5 board.'],
  }),
  esp('esp32-c6-devkitc', 'ESP32-C6-DevKitC-1', 'esp32-c6', 'ESP32-C6', {
    aliases: ['esp32-c6', 'esp32c6', 'c6 devkit'],
    target: 'esp32c6',
    fqbn: 'esp32:esp32:esp32c6',
    pio: 'esp32-c6-devkitc-1',
    usb: [JTAG],
    notes: [NATIVE_JTAG, BOOT_BUTTON],
  }),
  esp('esp32-h2-devkitm', 'ESP32-H2-DevKitM-1', 'esp32-h2', 'ESP32-H2', {
    aliases: ['esp32-h2', 'esp32h2'],
    target: 'esp32h2',
    fqbn: 'esp32:esp32:esp32h2',
    usb: [JTAG],
    micropython: false,
    notes: [NATIVE_JTAG, 'No Wi-Fi. PlatformIO lists no ESP32-H2 board.'],
  }),
  esp('esp32-p4-function-ev', 'ESP32-P4-Function-EV-Board', 'esp32-p4', 'ESP32-P4', {
    aliases: ['esp32-p4', 'esp32p4', 'p4 function ev'],
    target: 'esp32p4',
    fqbn: 'esp32:esp32:esp32p4',
    usb: [JTAG],
    micropython: false,
    notes: [NATIVE_JTAG, 'No radio on the chip. PlatformIO lists no ESP32-P4 board.'],
  }),
  esp('lolin-s2-mini', 'LOLIN S2 Mini', 'esp32-s2', 'ESP32-S2', {
    aliases: ['s2 mini', 'wemos s2 mini'],
    target: 'esp32s2',
    fqbn: 'esp32:esp32:lolin_s2_mini',
    pio: 'lolin_s2_mini',
    usb: ['303a:80c2', '303a:0002'],
    recommended: 'arduino',
    notes: ['Native USB only: hold 0, tap RST to enter download mode.'],
  }),
  esp('lolin-s3-mini', 'LOLIN S3 Mini', 'esp32-s3', 'ESP32-S3', {
    aliases: ['s3 mini', 'wemos s3 mini'],
    target: 'esp32s3',
    fqbn: 'esp32:esp32:lolin_s3_mini',
    pio: 'lolin_s3_mini',
    usb: ['303a:8167', JTAG],
    recommended: 'arduino',
  }),
  esp('lolin-c3-mini', 'LOLIN C3 Mini', 'esp32-c3', 'ESP32-C3', {
    aliases: ['c3 mini', 'wemos c3 mini'],
    target: 'esp32c3',
    fqbn: 'esp32:esp32:lolin_c3_mini',
    pio: 'lolin_c3_mini',
    usb: [JTAG],
    recommended: 'arduino',
  }),
  esp('xiao-esp32c3', 'Seeed XIAO ESP32-C3', 'esp32-c3', 'ESP32-C3', {
    aliases: ['xiao esp32c3', 'xiao c3', 'seeed xiao esp32-c3'],
    target: 'esp32c3',
    fqbn: 'esp32:esp32:XIAO_ESP32C3',
    pio: 'seeed_xiao_esp32c3',
    usb: [JTAG],
    recommended: 'arduino',
    notes: [NATIVE_JTAG, BOOT_BUTTON],
  }),
  esp('xiao-esp32s3', 'Seeed XIAO ESP32-S3', 'esp32-s3', 'ESP32-S3', {
    aliases: ['xiao esp32s3', 'xiao s3', 'seeed xiao esp32-s3'],
    target: 'esp32s3',
    fqbn: 'esp32:esp32:XIAO_ESP32S3',
    pio: 'seeed_xiao_esp32s3',
    usb: ['2886:8056', '2886:0056'],
    recommended: 'arduino',
    notes: [BOOT_BUTTON],
  }),
  esp('xiao-esp32c6', 'Seeed XIAO ESP32-C6', 'esp32-c6', 'ESP32-C6', {
    aliases: ['xiao esp32c6', 'xiao c6', 'seeed xiao esp32-c6'],
    target: 'esp32c6',
    fqbn: 'esp32:esp32:XIAO_ESP32C6',
    pio: 'seeed_xiao_esp32c6',
    usb: [JTAG],
    recommended: 'arduino',
    notes: [NATIVE_JTAG],
  }),
  esp('adafruit-feather-esp32s3', 'Adafruit Feather ESP32-S3', 'esp32-s3', 'ESP32-S3', {
    aliases: ['feather esp32-s3', 'feather s3'],
    target: 'esp32s3',
    fqbn: 'esp32:esp32:adafruit_feather_esp32s3',
    pio: 'adafruit_feather_esp32s3',
    usb: ['239a:8113'],
    recommended: 'arduino',
  }),
  esp('adafruit-feather-esp32s2', 'Adafruit Feather ESP32-S2', 'esp32-s2', 'ESP32-S2', {
    aliases: ['feather esp32-s2', 'feather s2'],
    target: 'esp32s2',
    fqbn: 'esp32:esp32:adafruit_feather_esp32s2',
    pio: 'adafruit_feather_esp32s2',
    usb: ['239a:80eb', '239a:00eb'],
    recommended: 'arduino',
  }),
  esp('adafruit-feather-esp32', 'Adafruit HUZZAH32 ESP32 Feather', 'esp32', 'ESP32', {
    aliases: ['huzzah32', 'feather esp32'],
    target: 'esp32',
    fqbn: 'esp32:esp32:featheresp32',
    pio: 'featheresp32',
    bridges: [CP210X],
    recommended: 'arduino',
    notes: [NO_USB],
  }),
  esp('heltec-lora32-v3', 'Heltec WiFi LoRa 32 (V3)', 'esp32-s3', 'ESP32-S3', {
    aliases: ['heltec v3', 'heltec lora 32', 'wifi lora 32'],
    target: 'esp32s3',
    fqbn: 'esp32:esp32:heltec_wifi_lora_32_V3',
    pio: 'heltec_wifi_lora_32_V3',
    bridges: [CP210X],
    recommended: 'arduino',
  }),
  esp('m5stack-core', 'M5Stack Core', 'esp32', 'ESP32', {
    aliases: ['m5stack', 'm5 core', 'm5stack basic'],
    target: 'esp32',
    fqbn: 'esp32:esp32:m5stack_core',
    pio: 'm5stack-core-esp32',
    bridges: [CP210X, CH9102],
    recommended: 'arduino',
    notes: [NO_USB],
  }),
  esp('m5stack-atoms3', 'M5Stack AtomS3', 'esp32-s3', 'ESP32-S3', {
    aliases: ['atoms3', 'm5 atom s3'],
    target: 'esp32s3',
    fqbn: 'esp32:esp32:m5stack_atoms3',
    pio: 'm5stack-atoms3',
    usb: [JTAG],
    recommended: 'arduino',
  }),

  esp8266(
    'nodemcu-v2',
    'NodeMCU 1.0 (ESP-12E)',
    ['nodemcu', 'nodemcu v2', 'nodemcu v3'],
    'nodemcuv2',
    'nodemcuv2',
    [CP210X, CH340],
  ),
  esp8266('nodemcu-v1', 'NodeMCU 0.9 (ESP-12)', ['nodemcu 0.9'], 'nodemcu', 'nodemcu', [CH340]),
  esp8266(
    'wemos-d1-mini',
    'Wemos D1 mini',
    ['d1 mini', 'wemos d1', 'lolin d1 mini'],
    'd1_mini',
    'd1_mini',
    [CH340],
  ),
  esp8266('wemos-d1-mini-pro', 'Wemos D1 mini Pro', ['d1 mini pro'], 'd1_mini_pro', 'd1_mini_pro', [
    CP210X,
    CH340,
  ]),
  esp8266(
    'esp-01',
    'ESP-01',
    ['esp01', 'esp8266', 'esp8266 module'],
    'generic',
    'esp01_1m',
    [],
    ['Has no USB at all: wire a 3.3V USB-serial adapter, and pull GPIO0 low at reset.'],
  ),
  esp8266(
    'adafruit-huzzah-esp8266',
    'Adafruit Feather HUZZAH ESP8266',
    ['huzzah', 'feather huzzah'],
    'huzzah',
    'huzzah',
    [CP210X],
  ),
];
