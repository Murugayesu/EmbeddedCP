/**
 * The validator against complete official downloads.
 *
 * Those files are megabytes and are not committed, so this runs only when
 * EMBEDDED_MCP_UF2_DIR names a folder holding them. It reads them as data and never
 * involves a device. The downloads are named in test/fixtures/uf2/README.md.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkFamily, identifyBoard, parseInfoUf2 } from '../../../../src/adapters/pico/board.js';
import { inspectUf2 } from '../../../../src/adapters/pico/uf2.js';
import { FAM, RP2040_INFO, RP2350_INFO } from './helpers.js';

const dir = process.env.EMBEDDED_MCP_UF2_DIR;

const rp2040 = {
  name: 'the RP2040',
  board: identifyBoard(parseInfoUf2(RP2040_INFO), 'RPI-RP2'),
};
const rp2350 = {
  name: 'the RP2350',
  board: identifyBoard(parseInfoUf2(RP2350_INFO), 'RP2350'),
};

const EXPECTED: Array<[string, number[], boolean, boolean]> = [
  ['RPI_PICO-20250415-v1.25.0.uf2', [FAM.RP2040], true, false],
  ['RPI_PICO2-20250415-v1.25.0.uf2', [FAM.ARM_S], false, true],
  ['RPI_PICO2_W-20250415-v1.25.0.uf2', [FAM.ARM_S], false, true],
  ['RPI_PICO2-RISCV-20250415-v1.25.0.uf2', [FAM.RISCV], false, true],
  ['mp_firmware_unofficial_latest.uf2', [FAM.ARM_S], false, true],
  ['blink.uf2', [FAM.RP2040, FAM.ABSOLUTE], true, true],
  ['hello_world.uf2', [FAM.RP2040, FAM.ABSOLUTE], true, true],
  ['flash_nuke.uf2', [FAM.RP2040, FAM.ABSOLUTE], true, true],
];

describe.runIf(dir)('complete official downloads', () => {
  it.each(EXPECTED)(
    '%s validates, and fits only the right chips',
    async (name, families, on2040, on2350) => {
      const report = await inspectUf2(path.join(dir ?? '', name));
      expect(report.problems).toEqual([]);
      expect(report.blocks).toBe((await fs.stat(report.file)).size / 512);
      expect(report.families).toEqual(families);
      const fits = (target: typeof rp2040) => {
        try {
          checkFamily(report, target);
          return true;
        } catch {
          return false;
        }
      };
      expect(fits(rp2040)).toBe(on2040);
      expect(fits(rp2350)).toBe(on2350);
    },
  );
});
