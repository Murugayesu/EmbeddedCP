/**
 * Whether a file fits a board. The mismatch cases are the reason this adapter
 * validates at all: without them the copy succeeds and the board ignores it.
 */

import { describe, expect, it } from 'vitest';
import type { TargetDescription } from '../../../../src/adapters/pico/board.js';
import { checkFamily, identifyBoard, parseInfoUf2 } from '../../../../src/adapters/pico/board.js';
import { inspectUf2Buffer } from '../../../../src/adapters/pico/uf2.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { block, FAM, image, infoFixture, rp2350Image, universalImage } from './helpers.js';

function target(file: string, label = '', family?: number): TargetDescription {
  const board = identifyBoard(parseInfoUf2(infoFixture(file)), label);
  return { name: 'the board', board, ...(family === undefined ? {} : { family }) };
}

const rp2040 = () => target('rp2040-bootrom.txt');
const rp2350 = () => target('rp2350-bootrom.txt');

function refusal(fn: () => unknown): EmbeddedError {
  try {
    fn();
  } catch (err) {
    if (err instanceof EmbeddedError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

describe('INFO_UF2.TXT', () => {
  it('reads the RP2040 boot ROM text', () => {
    expect(parseInfoUf2(infoFixture('rp2040-bootrom.txt'))).toMatchObject({
      bootloader: 'UF2 Bootloader v3.0',
      bootloaderVersion: '3.0',
      model: 'Raspberry Pi RP2',
      boardId: 'RPI-RP2',
    });
  });

  it('reads the RP2350 boot ROM text', () => {
    expect(parseInfoUf2(infoFixture('rp2350-bootrom.txt'))).toMatchObject({
      bootloaderVersion: '1.1',
      boardId: 'RP2350',
    });
  });

  it('reads the spec example and CRLF vendor text with extra fields', () => {
    expect(parseInfoUf2(infoFixture('samd21-spec-example.txt')).bootloaderVersion).toBe('1.1.3');
    const nrf = parseInfoUf2(infoFixture('nrf52840-handwritten.txt'));
    expect(nrf.bootloaderVersion).toBe('0.9.2');
    expect(nrf.boardId).toBe('nRF52840-Feather-revD');
    expect(nrf.fields.SoftDevice).toBe('S140 version 6.1.1');
  });

  it('reads TinyUF2, whose first line is worded differently', () => {
    expect(parseInfoUf2(infoFixture('esp32s3-handwritten.txt')).bootloaderVersion).toBe('0.18.2');
  });

  it('scrubs control characters and caps fields, because a USB drive wrote this', () => {
    const info = parseInfoUf2(`UF2 Bootloader v1\nModel: a\u001b[31mb\u0007c${'x'.repeat(500)}\n`);
    for (const ch of info.model ?? '') expect(ch.codePointAt(0)).toBeGreaterThanOrEqual(0x20);
    expect(info.model?.length).toBeLessThanOrEqual(120);
  });

  it('survives a file with nothing useful in it', () => {
    expect(parseInfoUf2('\n\n')).toEqual({ fields: {} });
  });
});

describe('identifying a board', () => {
  it.each([
    ['rp2040-bootrom.txt', 'RP2040', true],
    ['rp2350-bootrom.txt', 'RP2350', true],
    ['samd21-spec-example.txt', 'SAMD21', false],
    ['nrf52840-handwritten.txt', 'nRF52840', false],
    ['esp32s3-handwritten.txt', 'ESP32-S3', false],
  ])('%s is %s', (file, chip, rp) => {
    expect(target(file).board).toMatchObject({ chip, rp, source: 'board-id' });
  });

  it('finds a white-labelled RP2350 from the model when the Board-ID was rewritten', () => {
    const info = parseInfoUf2(
      'UF2 Bootloader v1.1\nModel: Acme RP2350 Widget\nBoard-ID: ACME-01\n',
    );
    expect(identifyBoard(info, 'ACMEDRIVE').chip).toBe('RP2350');
  });

  it('falls back to the volume label', () => {
    expect(identifyBoard(parseInfoUf2('junk'), 'RPI-RP2')).toMatchObject({
      chip: 'RP2040',
      source: 'volume-label',
    });
  });

  it('leaves an unknown board unknown rather than guessing', () => {
    const info = parseInfoUf2('UF2 Bootloader v1\nBoard-ID: MADEUP123-rev1\n');
    expect(identifyBoard(info, 'BOOT')).toMatchObject({ accepted: [], source: 'unknown' });
  });
});

describe('the family check', () => {
  it('refuses an RP2350 image for an RP2040, naming both chips', () => {
    const err = refusal(() => checkFamily(inspectUf2Buffer(rp2350Image()), rp2040()));
    expect(err.code).toBe('BOARD_MISMATCH');
    expect(err.message).toContain('RP2350');
    expect(err.message).toContain('RP2040');
    expect(err.hint).toContain('Nothing was written');
  });

  it('refuses an RP2040 image for an RP2350', () => {
    const err = refusal(() => checkFamily(inspectUf2Buffer(image(FAM.RP2040)), rp2350()));
    expect(err.code).toBe('BOARD_MISMATCH');
    expect(err.message).toContain('RP2350');
  });

  it('refuses a RISC-V image for an RP2040, though the skipped block is absolute-family', () => {
    const err = refusal(() => checkFamily(inspectUf2Buffer(rp2350Image(FAM.RISCV)), rp2040()));
    expect(err.code).toBe('BOARD_MISMATCH');
  });

  it('accepts Arm and RISC-V images on an RP2350', () => {
    expect(checkFamily(inspectUf2Buffer(rp2350Image()), rp2350()).matched).toEqual([FAM.ARM_S]);
    expect(checkFamily(inspectUf2Buffer(rp2350Image(FAM.RISCV)), rp2350()).matched).toEqual([
      FAM.RISCV,
    ]);
  });

  it('accepts a universal file on both chips and says which image applies', () => {
    const report = inspectUf2Buffer(universalImage());
    const on2040 = checkFamily(report, rp2040());
    expect(on2040.matched).toEqual([FAM.RP2040]);
    expect(on2040.notes[0]).toContain('multi-chip');
    expect(checkFamily(report, rp2350()).matched).toEqual([FAM.ABSOLUTE]);
  });

  it('places the reboot point of a universal file by chip', () => {
    const report = inspectUf2Buffer(universalImage());
    expect(checkFamily(report, rp2040()).completeAt).toBe(7 * 512);
    expect(checkFamily(report, rp2350()).completeAt).toBe(6 * 512);
  });

  it('refuses a file with no family for an RP chip, whose ROM would drop it', () => {
    const err = refusal(() =>
      checkFamily(inspectUf2Buffer(block({ blockNo: 0, total: 1, flags: 0 })), rp2040()),
    );
    expect(err.code).toBe('BOARD_MISMATCH');
    expect(err.message).toContain('no family id');
  });

  it('refuses blocks that are not 256-byte pages for an RP chip', () => {
    const data = block({ family: FAM.RP2040, blockNo: 0, total: 1, payload: 128 });
    expect(refusal(() => checkFamily(inspectUf2Buffer(data), rp2040())).code).toBe(
      'ARTIFACT_INVALID',
    );
  });

  it('warns when the image loads into RAM', () => {
    const data = block({ family: FAM.RP2040, blockNo: 0, total: 1, address: 0x20000000 });
    expect(checkFamily(inspectUf2Buffer(data), rp2040()).notes.join(' ')).toContain('RAM');
  });
});

describe('other UF2 bootloaders', () => {
  it('accepts a matching nRF52840 file', () => {
    const verdict = checkFamily(
      inspectUf2Buffer(image(FAM.NRF52840)),
      target('nrf52840-handwritten.txt'),
    );
    expect(verdict.matched).toEqual([FAM.NRF52840]);
  });

  it('accepts other payload sizes, which only RP boot ROMs reject', () => {
    const data = block({ family: FAM.NRF52840, blockNo: 0, total: 1, payload: 128 });
    expect(
      checkFamily(inspectUf2Buffer(data), target('nrf52840-handwritten.txt')).matched,
    ).toHaveLength(1);
  });

  it('refuses a SAMD51 file for a SAMD21 board, naming both', () => {
    const err = refusal(() =>
      checkFamily(inspectUf2Buffer(image(FAM.SAMD51)), target('samd21-spec-example.txt')),
    );
    expect(err.code).toBe('BOARD_MISMATCH');
    expect(err.message).toContain('SAMD51');
    expect(err.message).toContain('SAMD21');
  });

  it('allows a no-family file on a non-RP board, with a warning', () => {
    const data = block({ blockNo: 0, total: 1, flags: 0 });
    const verdict = checkFamily(inspectUf2Buffer(data), target('samd21-spec-example.txt'));
    expect(verdict.notes[0]).toContain('no family id');
  });

  const unknown = (family?: number): TargetDescription => ({
    name: 'the board',
    board: { accepted: [], source: 'unknown', rp: false },
    ...(family === undefined ? {} : { family }),
  });

  it('refuses a board that does not identify itself until `family` is given', () => {
    const report = inspectUf2Buffer(image(FAM.NRF52840));
    expect(refusal(() => checkFamily(report, unknown())).code).toBe('BOARD_MISMATCH');
    expect(checkFamily(report, unknown(FAM.NRF52840)).matched).toEqual([FAM.NRF52840]);
  });

  it('still checks the file against `family`', () => {
    const report = inspectUf2Buffer(image(FAM.NRF52840));
    expect(refusal(() => checkFamily(report, unknown(FAM.SAMD21))).code).toBe('BOARD_MISMATCH');
  });

  it('does not let `family` override a board that identifies itself', () => {
    const report = inspectUf2Buffer(rp2350Image());
    const err = refusal(() => checkFamily(report, { ...rp2040(), family: FAM.ARM_S }));
    expect(err.code).toBe('BOARD_MISMATCH');
    expect(err.hint).toContain('cannot override');
  });
});
