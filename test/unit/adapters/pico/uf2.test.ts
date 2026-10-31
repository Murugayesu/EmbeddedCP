/**
 * The UF2 validator, against real bytes first.
 *
 * The real fixtures are why the design is what it is: RP2350 files open with a
 * block that looks truncated, and universal files interleave two images.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertUf2Valid, inspectUf2, inspectUf2Buffer } from '../../../../src/adapters/pico/uf2.js';
import { block, FAM, image, rp2350Image, tempDir, uf2Fixture, universalImage } from './helpers.js';

let dir: string;
beforeAll(async () => {
  dir = await tempDir('embedded-mcp-uf2-');
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const kinds = (data: Buffer) => inspectUf2Buffer(data).problems.map((p) => p.kind);

describe('real files', () => {
  it('reads the family of a real RP2040 build and reports the cut-down fixture as truncated', () => {
    const report = inspectUf2Buffer(uf2Fixture('RPI_PICO-v1.25.0.head8.uf2'));
    expect(report.blocks).toBe(8);
    expect(report.families).toEqual([FAM.RP2040]);
    expect(report.groups[0]?.declaredBlocks).toBe(1304);
    expect(report.problems.map((p) => p.kind)).toEqual(['missing-blocks']);
  });

  it('does not count the RP2350-E10 block of a real build as an image', () => {
    const report = inspectUf2Buffer(uf2Fixture('RPI_PICO2-v1.25.0.head8.uf2'));
    expect(report.families).toEqual([FAM.ARM_S]);
    const skipped = report.groups.find((g) => g.family === FAM.ABSOLUTE);
    expect(skipped).toMatchObject({ ignored: true, declaredBlocks: 2, present: 1 });
    expect(report.problems.every((p) => !p.message.includes('Absolute'))).toBe(true);
  });

  it('reads the RISC-V family of a real RP2350 RISC-V build', () => {
    const report = inspectUf2Buffer(uf2Fixture('RPI_PICO2-RISCV-v1.25.0.head8.uf2'));
    expect(report.families).toEqual([FAM.RISCV]);
  });

  it('groups the real universal blink by family although its blocks interleave', () => {
    const report = inspectUf2Buffer(uf2Fixture('blink-universal.sampled.uf2'));
    expect(report.families).toEqual([FAM.RP2040, FAM.ABSOLUTE]);
    expect(report.groups).toHaveLength(2);
    const rp2040 = report.groups.find((g) => g.family === FAM.RP2040);
    const absolute = report.groups.find((g) => g.family === FAM.ABSOLUTE);
    // The RP2040 image finishes in the file's last block, after the whole of the other.
    expect(rp2040?.endOffset).toBe(report.bytes);
    expect(absolute?.endOffset).toBe(8 * 512);
  });
});

describe('complete files', () => {
  it('accepts an interleaved universal image', () => {
    expect(kinds(universalImage())).toEqual([]);
  });

  it('accepts the RP2350 layout, with its one-block declared-two group', () => {
    expect(kinds(rp2350Image())).toEqual([]);
  });

  it('finds the file end of each image', () => {
    const report = inspectUf2Buffer(universalImage());
    const end = (f: number) => report.groups.find((g) => g.family === f)?.endOffset;
    expect(end(FAM.ABSOLUTE)).toBe(6 * 512);
    expect(end(FAM.RP2040)).toBe(7 * 512);
  });

  it('marks an image that loads into RAM', () => {
    const blocks = [0, 1].map((n) =>
      block({ family: FAM.RP2040, blockNo: n, total: 2, address: 0x20000000 + n * 256 }),
    );
    expect(inspectUf2Buffer(Buffer.concat(blocks)).groups[0]?.ram).toBe(true);
    expect(inspectUf2Buffer(image(FAM.RP2040)).groups[0]?.ram).toBe(false);
  });
});

describe('broken files', () => {
  it('reports a file cut part way through a block', () => {
    expect(kinds(image(FAM.RP2040, 2).subarray(0, 700))).toContain('not-whole-blocks');
  });

  it('reports missing blocks, naming the chip', () => {
    const report = inspectUf2Buffer(image(FAM.RP2040, 4).subarray(0, 3 * 512));
    expect(report.problems[0]?.message).toContain('Raspberry Pi RP2040');
    expect(report.problems[0]?.message).toContain('3 of 4');
  });

  it('notices one image of a universal file being incomplete', () => {
    const data = universalImage();
    expect(kinds(data.subarray(0, data.length - 512))).toEqual(['missing-blocks']);
  });

  it('reports a block without the magic numbers and says where', () => {
    const data = Buffer.concat([
      block({ family: FAM.RP2040, blockNo: 0, total: 2 }),
      block({ family: FAM.RP2040, blockNo: 1, total: 2, badMagic: true }),
    ]);
    const problem = inspectUf2Buffer(data).problems.find((p) => p.kind === 'bad-magic');
    expect(problem?.message).toContain('block 1 (offset 512)');
  });

  it('refuses a plain binary with a .uf2 name', () => {
    expect(kinds(Buffer.alloc(4096, 0x41))).toContain('bad-magic');
  });

  it('reports a repeated block number', () => {
    const one = block({ family: FAM.RP2040, blockNo: 0, total: 2 });
    const two = block({ family: FAM.RP2040, blockNo: 1, total: 2 });
    expect(kinds(Buffer.concat([one, two, one]))).toEqual(['duplicate-blocks']);
  });

  it('reports a block number past the block count', () => {
    expect(kinds(block({ family: FAM.RP2040, blockNo: 5, total: 2 }))).toContain(
      'bad-block-number',
    );
  });

  it('reports a payload too large for a block', () => {
    expect(kinds(block({ family: FAM.RP2040, blockNo: 0, total: 1, payload: 480 }))).toContain(
      'bad-payload-size',
    );
  });

  it('reports a file holding nothing but skipped blocks', () => {
    const data = block({ family: FAM.ABSOLUTE, blockNo: 0, total: 2, ignore: true });
    expect(kinds(data)).toEqual(['no-usable-blocks']);
  });

  it('treats an empty buffer as a problem rather than a pass', () => {
    expect(kinds(Buffer.alloc(0))).toEqual(['empty']);
  });

  it('throws from the assertion, listing the problem', () => {
    const report = inspectUf2Buffer(image(FAM.RP2040, 4).subarray(0, 512));
    expect(() => assertUf2Valid(report)).toThrow(/not a usable UF2/);
  });
});

describe('fields that are not a family', () => {
  it('counts blocks with no family id', () => {
    const report = inspectUf2Buffer(block({ blockNo: 0, total: 1, flags: 0 }));
    expect(report.blocksWithoutFamily).toBe(1);
    expect(report.families).toEqual([]);
  });

  it('does not read a file-container size as a family', () => {
    const report = inspectUf2Buffer(
      block({ family: 4096, blockNo: 0, total: 1, flags: 0x00001000 }),
    );
    expect(report.fileContainerBlocks).toBe(1);
    expect(report.families).toEqual([]);
  });
});

describe('reading from disk', () => {
  it('gives the same answer as the buffer across the read-chunk boundary', async () => {
    const data = image(FAM.RP2040, 300);
    const file = path.join(dir, 'large.uf2');
    await fs.writeFile(file, data);
    const report = await inspectUf2(file);
    expect(report).toEqual({ ...inspectUf2Buffer(data), file });
  });

  it('reports a trailing partial block from disk', async () => {
    const file = path.join(dir, 'cut.uf2');
    await fs.writeFile(file, image(FAM.RP2040, 2).subarray(0, 600));
    const report = await inspectUf2(file);
    expect(report.problems.map((p) => p.kind)).toContain('not-whole-blocks');
  });

  it('treats an empty file as a problem', async () => {
    const file = path.join(dir, 'empty.uf2');
    await fs.writeFile(file, '');
    expect((await inspectUf2(file)).problems[0]?.kind).toBe('empty');
  });
});
