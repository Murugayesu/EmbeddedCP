/**
 * The Arduino cores the catalog refers to.
 *
 * A third-party core cannot be installed until its index URL is configured, and
 * the failure when it is not ("platform not found") does not mention URLs, so the
 * URL has to travel with the core id. Every URL here was fetched and its JSON
 * parsed to confirm the packager and architecture on the left.
 */

import type { ArduinoCore } from './types.js';

const core = (id: string, name: string, boardManagerUrl?: string): ArduinoCore => ({
  id,
  name,
  ...(boardManagerUrl ? { boardManagerUrl } : {}),
});

const ESP32_URL = 'https://espressif.github.io/arduino-esp32/package_esp32_index.json';
const ESP8266_URL = 'https://arduino.esp8266.com/stable/package_esp8266com_index.json';
const STM32_URL =
  'https://github.com/stm32duino/BoardManagerFiles/raw/main/package_stmicroelectronics_index.json';
const RP2040_URL =
  'https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json';
const ADAFRUIT_URL = 'https://adafruit.github.io/arduino-board-index/package_adafruit_index.json';
const SEEED_URL = 'https://files.seeedstudio.com/arduino/package_seeeduino_boards_index.json';
const SPARKFUN_URL =
  'https://raw.githubusercontent.com/sparkfun/Arduino_Boards/main/IDE_Board_Manager/package_sparkfun_index.json';
const TEENSY_URL = 'https://www.pjrc.com/teensy/package_teensy_index.json';
const POLOLU_URL = 'https://files.pololu.com/arduino/package_pololu_index.json';

const ALL: readonly ArduinoCore[] = [
  core('arduino:avr', 'Arduino AVR Boards'),
  core('arduino:megaavr', 'Arduino megaAVR Boards'),
  core('arduino:samd', 'Arduino SAMD Boards'),
  core('arduino:sam', 'Arduino SAM Boards'),
  core('arduino:renesas_uno', 'Arduino UNO R4 Boards'),
  core('arduino:renesas_portenta', 'Arduino Renesas Portenta Boards'),
  core('arduino:mbed_nano', 'Arduino Mbed OS Nano Boards'),
  core('arduino:mbed_portenta', 'Arduino Mbed OS Portenta Boards'),
  core('arduino:mbed_giga', 'Arduino Mbed OS GIGA Boards'),
  core('arduino:mbed_nicla', 'Arduino Mbed OS Nicla Boards'),
  core('arduino:zephyr', 'Arduino UNO Q Board'),
  core('esp32:esp32', 'esp32 by Espressif', ESP32_URL),
  core('esp8266:esp8266', 'esp8266 community core', ESP8266_URL),
  core('STMicroelectronics:stm32', 'STM32 MCU based boards (STM32duino)', STM32_URL),
  core('rp2040:rp2040', 'Raspberry Pi Pico/RP2040 (earlephilhower)', RP2040_URL),
  core('adafruit:samd', 'Adafruit SAMD Boards', ADAFRUIT_URL),
  core('adafruit:nrf52', 'Adafruit nRF52', ADAFRUIT_URL),
  core('Seeeduino:samd', 'Seeed SAMD Boards', SEEED_URL),
  core('Seeeduino:nrf52', 'Seeed nRF52 Boards', SEEED_URL),
  core('SparkFun:avr', 'SparkFun AVR Boards', SPARKFUN_URL),
  core('SparkFun:samd', 'SparkFun SAMD Boards', SPARKFUN_URL),
  core('teensy:avr', 'Teensy', TEENSY_URL),
  core('pololu-a-star:avr', 'Pololu A-Star Boards', POLOLU_URL),
];

export const CORES: ReadonlyMap<string, ArduinoCore> = new Map(ALL.map((c) => [c.id, c]));
