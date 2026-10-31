/**
 * The board catalog: one typed table of the boards people actually own.
 *
 * It answers the question a model cannot answer reliably from memory, which is
 * the exact FQBN, PlatformIO id or ESP-IDF target for a given board, how it gets
 * flashed, and what it will do on USB. Entries are grouped by maker in sibling
 * files so each can state where its identifiers came from.
 */

import { ARDUINO_BOARDS } from './catalog-arduino.js';
import { ESP_BOARDS } from './catalog-esp.js';
import { MAKER_BOARDS } from './catalog-makers.js';
import { OTHER_BOARDS } from './catalog-others.js';
import { RPI_BOARDS } from './catalog-rpi.js';
import { STM32_BOARDS } from './catalog-stm32.js';
import type { BoardEntry } from './types.js';

export { CORES } from './cores.js';
export type {
  ArduinoCore,
  ArduinoTarget,
  BoardEntry,
  BoardFamily,
  FlashMethod,
  PlatformIoTarget,
} from './types.js';

export const BOARD_CATALOG: readonly BoardEntry[] = [
  ...ARDUINO_BOARDS,
  ...ESP_BOARDS,
  ...STM32_BOARDS,
  ...RPI_BOARDS,
  ...MAKER_BOARDS,
  ...OTHER_BOARDS,
];
