/**
 * Consistency of the catalog with itself and with the rest of the server.
 *
 * Whether an FQBN is real cannot be tested here without the cores installed, so
 * that was checked once against `arduino-cli board listall`, `boards.txt` and `pio
 * boards`. What these tests hold is that the table stays internally coherent: a
 * board cannot name a flash tool it has no target for, and a plan cannot name a
 * tool that no adapter registers.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BOARD_CATALOG, CORES } from '../../../../src/core/boards/catalog.js';
import { planFor } from '../../../../src/core/boards/plan.js';
import { knownUsbIds } from '../../../../src/core/serial/usb-ids.js';

const ROOT = path.resolve(import.meta.dirname, '../../../..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

/** Tool names as registered in source: reading them needs no toolchain installed. */
function registeredToolNames(): Set<string> {
  const files = [
    ...sourceFiles(path.join(ROOT, 'src/adapters')),
    ...sourceFiles(path.join(ROOT, 'src/tools')),
  ];
  const names = new Set<string>();
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(/^\s+name: '([a-z0-9_]+)'/gm)) {
      if (match[1]) names.add(match[1]);
    }
  }
  return names;
}

describe('catalog integrity', () => {
  it('gives every board a unique id', () => {
    const ids = BOARD_CATALOG.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('only refers to cores it has an entry for', () => {
    for (const board of BOARD_CATALOG) {
      if (!board.arduino) continue;
      expect(CORES.has(board.arduino.core), board.id).toBe(true);
      expect(board.arduino.fqbn.startsWith(`${board.arduino.core}:`), board.id).toBe(true);
    }
  });

  it('gives every third-party core an https Board Manager URL', () => {
    for (const core of CORES.values()) {
      if (core.id.startsWith('arduino:')) expect(core.boardManagerUrl, core.id).toBeUndefined();
      else expect(core.boardManagerUrl, core.id).toMatch(/^https:\/\//);
    }
  });

  it('never leaves STM32duino to pick a default board', () => {
    // Without `pnum` a Nucleo FQBN compiles for the menu default, not this board.
    for (const board of BOARD_CATALOG.filter((b) => b.arduino?.core.startsWith('STMicro'))) {
      expect(board.arduino?.fqbn, board.id).toMatch(/:pnum=[A-Z0-9_]+$/);
    }
  });

  it('only names a flash tool the board has a target for', () => {
    for (const board of BOARD_CATALOG) {
      if (board.flash.includes('arduino_upload')) expect(board.arduino, board.id).toBeDefined();
      if (board.flash.includes('pio_upload')) expect(board.platformio, board.id).toBeDefined();
      if (board.flash.includes('esp_flash')) expect(board.espIdfTarget, board.id).toBeDefined();
    }
  });

  it('recommends a path the board can actually be flashed through', () => {
    const toolFor = {
      arduino: 'arduino_upload',
      espidf: 'esp_flash',
      stm32: 'stm32_flash',
      platformio: 'pio_upload',
      pico: 'pico_flash',
      micropython: 'mpy_put',
      probe: 'probe_flash',
      rpi: 'rpi_deploy',
    } as const;
    for (const board of BOARD_CATALOG) {
      if (board.flash.length === 0) continue;
      expect(board.flash, board.id).toContain(toolFor[board.recommended]);
    }
  });

  it('only sets an ESP-IDF target on Espressif families', () => {
    for (const board of BOARD_CATALOG) {
      if (board.espIdfTarget) expect(board.family, board.id).toMatch(/^esp32/);
    }
  });

  it('has no ESP8266 esp_flash path, because ESP-IDF cannot build for it', () => {
    for (const board of BOARD_CATALOG.filter((b) => b.family === 'esp8266')) {
      expect(board.flash, board.id).not.toContain('esp_flash');
    }
  });

  it('identifies ESP8266 boards by their bridge, since the chip has no USB', () => {
    for (const board of BOARD_CATALOG.filter((b) => b.family === 'esp8266')) {
      expect(board.usb, board.id).toBeUndefined();
    }
    const nodemcu = BOARD_CATALOG.find((b) => b.id === 'nodemcu-v2');
    expect(nodemcu?.bridges).toContain('10c4:ea60');
  });

  it('only cites USB ids the identification table knows', () => {
    const known = new Set(knownUsbIds());
    for (const board of BOARD_CATALOG) {
      for (const id of [...(board.usb ?? []), ...(board.bridges ?? [])]) {
        expect(known.has(id), `${board.id} cites ${id}`).toBe(true);
      }
    }
  });

  it('writes USB ids in the normalised form the lookups compare against', () => {
    for (const board of BOARD_CATALOG) {
      for (const id of [...(board.usb ?? []), ...(board.bridges ?? [])]) {
        expect(id, board.id).toMatch(/^[0-9a-f]{4}:[0-9a-f]{4}$/);
      }
    }
  });
});

describe('plans against the tools that exist', () => {
  const registered = registeredToolNames();

  it('finds the tool names it is checking, so the next test cannot pass vacuously', () => {
    expect(registered.has('arduino_upload')).toBe(true);
    expect(registered.size).toBeGreaterThan(30);
  });

  it('never tells the assistant to call a tool no adapter registers', () => {
    // `port_list` and friends live in src/tools, so they are covered here too.
    for (const board of BOARD_CATALOG) {
      for (const step of planFor(board, 'linux').steps) {
        expect(registered.has(step.tool), `${board.id}: ${step.tool}`).toBe(true);
      }
      for (const method of board.flash) {
        expect(registered.has(method), `${board.id}: ${method}`).toBe(true);
      }
    }
  });
});
