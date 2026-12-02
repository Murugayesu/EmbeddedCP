/**
 * What has actually been shown to work, per board family.
 *
 * The catalog says how a board should be built and flashed; this says how much of
 * that has been seen working. Keeping the two apart stops a complete-looking
 * table from implying a uniform level of proof. Each level names its evidence,
 * and `renderSupportMatrix` turns this into the table in `docs/boards.md`, so the
 * document cannot claim more than this file does.
 *
 * - `hardware`: firmware reached a real board through this server, on purpose.
 * - `compiled`: a real toolchain built for this target. Nothing was flashed.
 * - `unproven`: read from documentation and source only.
 */

import { BOARD_CATALOG } from './catalog.js';
import type { BoardEntry, BoardFamily } from './types.js';

export type VerificationLevel = 'hardware' | 'compiled' | 'unproven';

export interface FamilySupport {
  level: VerificationLevel;
  evidence: string;
}

const compiled = (evidence: string): FamilySupport => ({ level: 'compiled', evidence });
const UNPROVEN: FamilySupport = {
  level: 'unproven',
  evidence: 'Identifiers checked against sources; never built or flashed here.',
};

const UNPROVEN_BOARD: FamilySupport = {
  level: 'unproven',
  evidence: 'Identifiers checked against sources; this board was never built or flashed here.',
};

const ESP_IDF = 'ESP-IDF hello_world built';

export const FAMILY_SUPPORT: Readonly<Record<BoardFamily, FamilySupport>> = {
  avr: {
    level: 'hardware',
    evidence:
      'Upload proven on one board only: an Arduino UNO R3, on Windows, through arduino_upload. ' +
      'Mega, Nano and Leonardo compiled. Other AVR boards unproven.',
  },
  megaavr: compiled('Blink compiled for arduino:megaavr:nona4809.'),
  sam: UNPROVEN,
  samd: compiled('Blink compiled for arduino:samd:mkr1000 and arduino:samd:nano_33_iot.'),
  renesas: compiled('Blink compiled for arduino:renesas_uno:minima and unor4wifi.'),
  nrf51: UNPROVEN,
  nrf52: UNPROVEN,
  nrf53: UNPROVEN,
  nrf91: UNPROVEN,
  esp8266: compiled('Blink compiled for esp8266:esp8266:nodemcuv2 and d1_mini.'),
  esp32: compiled(`${ESP_IDF}; Blink compiled for esp32:esp32:esp32.`),
  'esp32-s2': compiled(`${ESP_IDF}.`),
  'esp32-s3': compiled(`${ESP_IDF}; Blink compiled for esp32:esp32:esp32s3.`),
  'esp32-c2': compiled(`${ESP_IDF}.`),
  'esp32-c3': {
    level: 'hardware',
    evidence:
      'Upload proven on one board only: a Seeed XIAO ESP32-C3, on macOS, through arduino_upload, ' +
      `pio_upload and esp_flash with serial read, write and upload while a monitor was open. ${ESP_IDF}.`,
  },
  'esp32-c5': compiled(`${ESP_IDF}.`),
  'esp32-c6': compiled(`${ESP_IDF}; Blink compiled for esp32:esp32:esp32c6.`),
  'esp32-h2': compiled(`${ESP_IDF}.`),
  'esp32-p4': compiled(`${ESP_IDF}.`),
  stm32f1: compiled('Blink compiled for STMicroelectronics:stm32:GenF1 (BLUEPILL_F103C8).'),
  stm32f3: UNPROVEN,
  stm32f4: compiled('Blink compiled for STMicroelectronics:stm32:Nucleo_64 (NUCLEO_F401RE).'),
  stm32f7: UNPROVEN,
  stm32g4: UNPROVEN,
  stm32h7: UNPROVEN,
  stm32l4: UNPROVEN,
  stm32u5: UNPROVEN,
  rp2040: {
    level: 'hardware',
    evidence:
      'Flash proven on one board only: a Seeed XIAO RP2040, on Windows, through pico_flash and ' +
      'arduino_upload. Pico and Pico W compiled. Other RP2040 boards unproven.',
  },
  rp2350: compiled('Blink compiled for rp2040:rp2040:rpipico2.'),
  teensy: compiled('Blink compiled for teensy:avr:teensy40 and teensy41.'),
  'rpi-sbc': UNPROVEN,
  ch32v: UNPROVEN,
  gd32v: UNPROVEN,
  k210: UNPROVEN,
  lpc: UNPROVEN,
  kinetis: UNPROVEN,
  imxrt: UNPROVEN,
};

const LEVEL_LABEL: Readonly<Record<VerificationLevel, string>> = {
  hardware: 'Hardware (one board)',
  compiled: 'Compiled (named targets)',
  unproven: 'Unproven',
};

/** Boards firmware has reached on purpose. Keep this to what was actually seen. */
const HARDWARE_BOARDS: ReadonlyMap<string, string> = new Map([
  ['arduino-uno', 'Upload proven through arduino_upload on Windows, on an Arduino UNO R3.'],
  [
    'xiao-rp2040',
    'Flash proven through pico_flash and arduino_upload on Windows, on a Seeed XIAO RP2040.',
  ],
  [
    'xiao-esp32c3',
    'Upload proven through arduino_upload, pio_upload and esp_flash on macOS, on a Seeed ' +
      'XIAO ESP32-C3, with serial read and write, and upload while a monitor was open.',
  ],
]);

/** Targets a real arduino-cli compile succeeded for. */
const COMPILED_FQBNS: ReadonlySet<string> = new Set([
  'arduino:avr:uno',
  'arduino:avr:mega',
  'arduino:avr:nano',
  'arduino:avr:leonardo',
  'arduino:megaavr:nona4809',
  'arduino:samd:mkr1000',
  'arduino:samd:nano_33_iot',
  'arduino:renesas_uno:minima',
  'arduino:renesas_uno:unor4wifi',
  'esp8266:esp8266:nodemcuv2',
  'esp8266:esp8266:d1_mini',
  'rp2040:rp2040:rpipico',
  'rp2040:rp2040:rpipicow',
  'rp2040:rp2040:rpipico2',
  'esp32:esp32:esp32',
  'esp32:esp32:esp32s3',
  'esp32:esp32:esp32c3',
  'esp32:esp32:esp32c6',
  'teensy:avr:teensy40',
  'teensy:avr:teensy41',
  'STMicroelectronics:stm32:Nucleo_64:pnum=NUCLEO_F401RE',
  'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8',
]);

/** ESP-IDF builds per chip, not per board, so every board on a built target qualifies. */
const COMPILED_IDF_TARGETS: ReadonlySet<string> = new Set([
  'esp32',
  'esp32s2',
  'esp32s3',
  'esp32c2',
  'esp32c3',
  'esp32c5',
  'esp32c6',
  'esp32h2',
  'esp32p4',
]);

/**
 * How far this particular board has been verified.
 *
 * This is per board because a family level would overstate it: a Mega does not
 * inherit the UNO's upload, and a Feather M0 does not inherit a compile done for
 * an MKR 1000. Family rows in the matrix summarise; this is the claim a caller sees.
 */
export function verificationFor(board: BoardEntry): FamilySupport {
  const proven = HARDWARE_BOARDS.get(board.id);
  if (proven) return { level: 'hardware', evidence: proven };
  if (board.arduino && COMPILED_FQBNS.has(board.arduino.fqbn)) {
    return compiled(`Blink compiled for ${board.arduino.fqbn}. Nothing was flashed.`);
  }
  if (board.espIdfTarget && COMPILED_IDF_TARGETS.has(board.espIdfTarget)) {
    return compiled(`${ESP_IDF} for ${board.espIdfTarget}. Nothing was flashed.`);
  }
  return UNPROVEN_BOARD;
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function matrixRow(family: BoardFamily, boards: readonly BoardEntry[]): string {
  const support = FAMILY_SUPPORT[family];
  const recommended = unique(boards.map((b) => b.recommended)).join(', ');
  const methods = unique(boards.flatMap((b) => b.flash)).join(', ');
  const cells = [
    family,
    String(boards.length),
    recommended,
    methods || 'none',
    LEVEL_LABEL[support.level],
    support.evidence,
  ];
  return `| ${cells.join(' | ')} |`;
}

/** The family table in `docs/boards.md`. A test keeps the two identical. */
export function renderSupportMatrix(catalog: readonly BoardEntry[] = BOARD_CATALOG): string {
  const families = unique(catalog.map((b) => b.family));
  return [
    '| Family | Boards | Recommended path | Flash tools | Verified | Evidence |',
    '| --- | --- | --- | --- | --- | --- |',
    ...families.map((f) =>
      matrixRow(
        f,
        catalog.filter((b) => b.family === f),
      ),
    ),
  ].join('\n');
}
