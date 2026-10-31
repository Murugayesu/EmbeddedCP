/**
 * The shape of a catalog entry.
 *
 * A board's identity is not one thing: Arduino calls it an FQBN, PlatformIO a
 * board id, ESP-IDF a target, and USB a vid:pid that may only name the bridge
 * chip. The catalog holds all of them side by side so that an assistant can go
 * from "blue pill" to the exact values each toolchain needs without guessing.
 */

import type { AdapterId } from '../config/schema.js';

export type BoardFamily =
  | 'avr'
  | 'megaavr'
  | 'sam'
  | 'samd'
  | 'renesas'
  | 'nrf51'
  | 'nrf52'
  | 'nrf53'
  | 'nrf91'
  | 'esp8266'
  | 'esp32'
  | 'esp32-s2'
  | 'esp32-s3'
  | 'esp32-c2'
  | 'esp32-c3'
  | 'esp32-c5'
  | 'esp32-c6'
  | 'esp32-h2'
  | 'esp32-p4'
  | 'stm32f1'
  | 'stm32f3'
  | 'stm32f4'
  | 'stm32f7'
  | 'stm32g4'
  | 'stm32h7'
  | 'stm32l4'
  | 'stm32u5'
  | 'rp2040'
  | 'rp2350'
  | 'teensy'
  | 'rpi-sbc'
  | 'ch32v'
  | 'gd32v'
  | 'k210'
  | 'lpc'
  | 'kinetis'
  | 'imxrt';

/** The tool that puts firmware on this board. `mpy_put` copies files, not firmware. */
export type FlashMethod =
  | 'arduino_upload'
  | 'esp_flash'
  | 'stm32_flash'
  | 'pio_upload'
  | 'pico_flash'
  | 'probe_flash'
  | 'mpy_put'
  | 'rpi_deploy';

export interface ArduinoTarget {
  /** Includes menu options where the default would be wrong for this board. */
  fqbn: string;
  /** `packager:arch`, a key of `CORES`. */
  core: string;
}

export interface PlatformIoTarget {
  board: string;
  platform: string;
}

export interface BoardEntry {
  /** Stable slug, unique in the catalog. */
  id: string;
  name: string;
  /** What people actually type. Matched after normalising case and punctuation. */
  aliases: string[];
  family: BoardFamily;
  mcu: string;
  arduino?: ArduinoTarget;
  platformio?: PlatformIoTarget;
  espIdfTarget?: string;
  flash: FlashMethod[];
  /** The toolchain to reach for first on this board. */
  recommended: AdapterId;
  /** vid:pid pairs the board itself reports. */
  usb?: string[];
  /**
   * vid:pid pairs of the bridge or probe it usually sits behind. Only a hint: the
   * same bridge is on many boards, so a match here is never an identification.
   */
  bridges?: string[];
  notes?: string[];
}

export interface ArduinoCore {
  id: string;
  name: string;
  /** Absent for cores in Arduino's own index, which needs no extra URL. */
  boardManagerUrl?: string;
}
