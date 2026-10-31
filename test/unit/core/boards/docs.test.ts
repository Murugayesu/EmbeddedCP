/**
 * Keeps `docs/boards.md` from drifting away from the catalog.
 *
 * The matrix is generated, so the doc can only claim what `support.ts` claims. On
 * a failure, paste the output of `renderSupportMatrix()` between the markers.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BOARD_CATALOG } from '../../../../src/core/boards/catalog.js';
import { FAMILY_SUPPORT, renderSupportMatrix } from '../../../../src/core/boards/support.js';
import type { BoardFamily } from '../../../../src/core/boards/types.js';

const DOC = path.resolve(import.meta.dirname, '../../../../docs/boards.md');
const START = '<!-- support-matrix:start -->';
const END = '<!-- support-matrix:end -->';

const doc = () => readFileSync(DOC, 'utf8').replace(/\r\n/g, '\n');

describe('docs/boards.md', () => {
  it('carries the matrix exactly as the catalog renders it', () => {
    const text = doc();
    const from = text.indexOf(START) + START.length;
    const to = text.indexOf(END);
    expect(from).toBeGreaterThan(START.length - 1);
    expect(to).toBeGreaterThan(from);
    expect(text.slice(from, to).trim()).toBe(renderSupportMatrix());
  });

  it('states the board count the catalog really has', () => {
    expect(doc()).toContain(`${BOARD_CATALOG.length} boards`);
  });

  it('claims hardware proof only for the three boards actually flashed', () => {
    expect(doc()).toMatch(/Arduino UNO R3, on Windows/);
    expect(doc()).toMatch(/XIAO ESP32-C3, on macOS/);
    const hardware = Object.entries(FAMILY_SUPPORT).filter(([, s]) => s.level === 'hardware');
    expect(hardware.map(([family]) => family)).toEqual(['avr', 'esp32-c3', 'rp2040']);
  });

  it('has no support row for a family with no boards', () => {
    const used = new Set(BOARD_CATALOG.map((b) => b.family));
    const unused = (Object.keys(FAMILY_SUPPORT) as BoardFamily[]).filter((f) => !used.has(f));
    expect(unused).toEqual([]);
  });
});
