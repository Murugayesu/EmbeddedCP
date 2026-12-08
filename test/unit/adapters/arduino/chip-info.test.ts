/**
 * `arduino_chip_info`: identifying an AVR board through its serial bootloader.
 *
 * The guarantees pinned here, in order of how much they matter: the avrdude
 * command can only ever read; the port lease is taken and always given back; a
 * wrong signature is reported as an answer rather than an error; and the
 * bootloader comparison tells an exact stock bootloader from a modified or
 * missing one byte for byte.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyAvrdude } from '../../../../src/adapters/arduino/avrdude.js';
import { analyseFlash, optibootWord } from '../../../../src/adapters/arduino/chip/analyse.js';
import {
  assertReadOnlyArgv,
  avrdudeReadArgv,
  parseAvrdudeRead,
  parseAvrdudeVersion,
} from '../../../../src/adapters/arduino/chip/avrdude-read.js';
import {
  assertFqbn,
  boardPropertiesArgv,
  parseBuildProperties,
  planFromProperties,
  refuseOtherFamilies,
} from '../../../../src/adapters/arduino/chip/board.js';
import { fillImage, parseIntelHex } from '../../../../src/adapters/arduino/chip/intel-hex.js';
import {
  AVR_PARTS,
  bootSectionBytes,
  partByMcu,
  partBySignature,
} from '../../../../src/adapters/arduino/chip/parts.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type { ChipWorld } from './chip-info-helpers.js';
import {
  avrdudeFixture,
  boardDetailsFor,
  callChipInfo,
  createChipHarness,
  createChipWorld,
  record,
  toIntelHex,
} from './chip-info-helpers.js';
import { fixture } from './helpers.js';

const UNO_FLASH = 32_768;
const OPTIBOOT_START = 0x7e00;
const win = buildOsInfo('win32');

function stockHex() {
  return parseIntelHex(avrdudeFixture('optiboot_atmega328.hex'), 'optiboot_atmega328.hex');
}

/** A stock UNO: the core's Optiboot burned after an erase, plus a small sketch. */
function unoFlash(sketchBytes = 924): Uint8Array {
  const flash = fillImage(stockHex(), UNO_FLASH).bytes;
  for (let i = 0; i < sketchBytes; i++) flash[i] = (i * 7 + 3) & 0x7f;
  return flash;
}

function unoProps(name = 'arduino-cli-board-details-uno.json') {
  return parseBuildProperties(avrdudeFixture(name)).properties;
}

function errorOf(fn: () => unknown): EmbeddedError {
  try {
    fn();
  } catch (err) {
    if (err instanceof EmbeddedError) return err;
    throw err;
  }
  throw new Error('expected an EmbeddedError');
}

/** Operations that change a chip, in any spelling avrdude accepts. */
function writesSomething(arg: string): boolean {
  return (
    /^-[eFstuDE]/.test(arg) ||
    /^-U[^:]*:[wv]/.test(arg) ||
    // A -U without a memory:op prefix defaults to writing flash (update.c).
    (/^-U/.test(arg) && !/^-U\w+:r:/.test(arg))
  );
}

describe('the avrdude command', () => {
  const base = {
    configPath: 'C:\\Users\\Some One\\avrdude.conf',
    mcu: 'atmega328p',
    protocol: 'arduino',
    port: 'COM22',
    speed: 115200,
  };

  it('reads the signature and the flash for an UNO and nothing else', () => {
    expect(avrdudeReadArgv({ ...base, readFlash: true })).toEqual([
      '-CC:\\Users\\Some One\\avrdude.conf',
      '-v',
      '-patmega328p',
      '-carduino',
      '-PCOM22',
      '-b115200',
      '-n',
      '-Uflash:r:flash.hex:i',
    ]);
  });

  it('runs no -U operation at all when only the signature is wanted', () => {
    const argv = avrdudeReadArgv({ ...base, readFlash: false });
    expect(argv.some((a) => a.startsWith('-U'))).toBe(false);
    expect(argv).toContain('-n');
  });

  it('never builds an erase, a force, a write, a verify or terminal mode, for any board', () => {
    for (const name of [
      'arduino-cli-board-details-uno.json',
      'arduino-cli-board-details-nano-atmega328old.json',
      'arduino-cli-board-details-mega.json',
    ]) {
      const plan = planFromProperties('x:y:z', unoProps(name), win);
      for (const readFlash of [true, false]) {
        const argv = avrdudeReadArgv({ ...plan, port: 'COM22', readFlash });
        expect(argv.filter(writesSomething)).toEqual([]);
        expect(argv).toContain('-n');
      }
    }
  });

  it.each([
    ['-e'],
    ['-F'],
    ['-s'],
    ['-u'],
    ['-t'],
    ['-D'],
    ['-Uflash:w:flash.hex:i'],
    ['-Uflash:v:flash.hex:i'],
    ['-Ulfuse:w:0xFF:m'],
    ['-Ueeprom:r:e.hex:i'],
    ['-Uflash.hex'],
    ['-xsomething'],
  ])('refuses %s even if a later edit adds it', (arg) => {
    expect(() => assertReadOnlyArgv(['-v', arg])).toThrow(/only signature and flash reads/);
  });

  it('keeps a port that looks like a flag from becoming one', () => {
    const argv = avrdudeReadArgv({ ...base, port: '-e', readFlash: false });
    // Glued to -P, it is a port name avrdude fails to open, not an erase.
    expect(argv).toContain('-P-e');
    expect(argv).not.toContain('-e');
  });
});

describe('avrdude output', () => {
  it('reads the signature, its part and the bootloader version from a -v read', () => {
    const parsed = parseAvrdudeRead(avrdudeFixture('read-flash-uno.synthetic.stderr.txt'));
    expect(parsed.signature).toMatchObject({
      bytes: '1e950f',
      avrdudeGuess: 'm328p',
      invalid: false,
    });
    expect(parsed.signature?.part?.name).toBe('ATmega328P');
    expect(parsed.firmwareVersion).toBe('4.4');
    expect(parsed.hardwareVersion).toBe(3);
    expect(parsed.mismatch).toBeUndefined();
  });

  it('reads both sides of a signature mismatch', () => {
    const parsed = parseAvrdudeRead(avrdudeFixture('signature-mismatch.synthetic.stderr.txt'));
    expect(parsed.signature?.bytes).toBe('1e9514');
    expect(parsed.signature?.part?.name).toBe('ATmega328 (non-P)');
    expect(parsed.mismatch).toEqual({ expectedFor: 'ATmega328P', expected: '1e950f' });
  });

  it('takes the last of the retried readings and marks all-zero as invalid', () => {
    const parsed = parseAvrdudeRead(avrdudeFixture('signature-invalid.synthetic.stderr.txt'));
    expect(parsed.signature).toMatchObject({ bytes: '000000', invalid: true });
    expect(parsed.signature?.part).toBeUndefined();
  });

  it('finds no signature in the recorded failure on a port that does not exist', () => {
    const text = avrdudeFixture('read-flash-nonexistent-port.stderr.txt');
    expect(parseAvrdudeRead(text).signature).toBeUndefined();
    expect(classifyAvrdude(text, 'COM250')?.kind).toBe('port-not-found');
  });

  it('reads the version from the recorded usage banner', () => {
    expect(parseAvrdudeVersion('', avrdudeFixture('usage.stderr.txt'))).toBe('6.3-20190619');
  });

  it('reads avrdude 8.0 space-separated signature and parenthetical part list', () => {
    const v8Output = [
      'Avrdude version 8.0-arduino.1',
      'AVR device initialized and ready to accept instructions',
      'Device signature = 1E 95 0F (ATmega328P, ATA6614Q, LGT8F328P)',
      'Avrdude done.  Thank you.',
    ].join('\n');
    const parsed = parseAvrdudeRead(v8Output);
    expect(parsed.signature).toMatchObject({
      bytes: '1e950f',
      avrdudeGuess: 'ATmega328P, ATA6614Q, LGT8F328P',
      invalid: false,
    });
    expect(parsed.signature?.part?.name).toBe('ATmega328P');
    expect(parsed.mismatch).toBeUndefined();
  });

  it('marks avrdude 8.0 all-FF / all-00 space-separated signatures invalid and parses mismatch', () => {
    const ffOutput = [
      'Device signature = 00 00 00 (retrying)',
      'Device signature = FF FF FF',
      'Yikes!  Invalid device signature.',
    ].join('\n');
    const ffParsed = parseAvrdudeRead(ffOutput);
    expect(ffParsed.signature).toMatchObject({ bytes: 'ffffff', invalid: true });
    expect(ffParsed.signature?.part).toBeUndefined();

    const mismatchOutput = [
      'Device signature = 1E 95 14 (ATmega328)',
      'Expected signature for ATmega328P is 1E 95 0F',
    ].join('\n');
    const mismatchParsed = parseAvrdudeRead(mismatchOutput);
    expect(mismatchParsed.signature?.bytes).toBe('1e9514');
    expect(mismatchParsed.signature?.part?.name).toBe('ATmega328 (non-P)');
    expect(mismatchParsed.mismatch).toEqual({ expectedFor: 'ATmega328P', expected: '1e950f' });
  });
});

describe('AVR parts', () => {
  it.each([
    ['1e950f', 'ATmega328P', 'atmega328p'],
    ['1e9514', 'ATmega328 (non-P)', 'atmega328'],
    ['1e9516', 'ATmega328PB', 'atmega328pb'],
    ['1e9406', 'ATmega168', 'atmega168'],
    ['1e9587', 'ATmega32U4', 'atmega32u4'],
    ['1e9801', 'ATmega2560', 'atmega2560'],
  ])('knows %s as the %s', (signature, name, mcu) => {
    expect(partBySignature(signature)?.name).toBe(name);
    expect(partBySignature(`0x${signature.toUpperCase()}`)?.name).toBe(name);
    expect(partByMcu(mcu)?.signature).toBe(signature);
  });

  it('does not guess at a signature it does not know', () => {
    expect(partBySignature('1e9999')).toBeUndefined();
  });

  it('gives every part a distinct signature', () => {
    const signatures = AVR_PARTS.map((p) => p.signature);
    expect(new Set(signatures).size).toBe(signatures.length);
  });

  it.each([
    ['atmega328p', '0xDE', 512], // UNO: Optiboot's 512 bytes
    ['atmega328p', '0xDA', 2048], // Nano: 2 KiB section around a 512-byte Optiboot
    ['atmega2560', '0xD8', 8192], // Mega: the stk500v2 bootloader's 8 KiB
    ['atmega168', '0xF8', 2048], // Nano 168: BOOTSZ is in the extended fuse
    ['atmega32u4', '0xd8', 4096], // Leonardo: Caterina's 4 KiB
  ])('sizes the boot section of the %s from fuse %s as %i bytes', (mcu, fuse, bytes) => {
    const part = partByMcu(mcu);
    if (!part) throw new Error(mcu);
    expect(bootSectionBytes(part, fuse)).toBe(bytes);
  });

  it('gives no boot section size for a fuse it cannot read', () => {
    const part = partByMcu('atmega328p');
    if (!part) throw new Error('atmega328p');
    expect(bootSectionBytes(part, undefined)).toBeUndefined();
    expect(bootSectionBytes(part, '{bootloader.high_fuses}')).toBeUndefined();
  });
});

describe('Intel HEX', () => {
  it("reads the core's stock Optiboot 4.4 at 0x7E00 with its version word", () => {
    const hex = stockHex();
    expect(hex.minAddress).toBe(OPTIBOOT_START);
    expect(hex.endAddress).toBe(0x8000);
    expect(hex.byteCount).toBe(502);
    const { bytes, covered } = fillImage(hex, UNO_FLASH);
    expect([bytes[0x7ffe], bytes[0x7fff]]).toEqual([0x04, 0x04]);
    // The gap before the version word is not in the file, so it is not "stock".
    expect(covered[0x7ff4]).toBe(0);
    expect(bytes[0x7ff4]).toBe(0xff);
  });

  it('places data after an extended linear address record above 64 KiB', () => {
    const text = [record(0, 0x04, [0x00, 0x03]), record(0xfffe, 0x00, [0xaa, 0xbb]), ':00000001FF'];
    const hex = parseIntelHex(text.join('\r\n'));
    expect(hex.chunks[0]?.address).toBe(0x3fffe);
    expect(hex.endAddress).toBe(0x40000);
  });

  it('places data after an extended segment address record', () => {
    const text = [record(0, 0x02, [0x10, 0x00]), record(0x0010, 0x00, [0x01]), ':00000001FF'];
    expect(parseIntelHex(text.join('\n')).chunks[0]?.address).toBe(0x10010);
  });

  it('round-trips an image the way avrdude writes it, trailing 0xFF dropped', () => {
    const flash = unoFlash();
    const back = fillImage(parseIntelHex(toIntelHex(flash)), UNO_FLASH).bytes;
    expect(Buffer.from(back).equals(Buffer.from(flash))).toBe(true);
  });

  it('refuses a record whose checksum is wrong rather than reading it as data', () => {
    const err = errorOf(() => parseIntelHex(':107E0000112484B714BE81FFF0D085E080938100F8\n'));
    expect(err.code).toBe('ARTIFACT_INVALID');
    expect(err.message).toMatch(/checksum/);
  });

  it('refuses a line that is not a record', () => {
    expect(() => parseIntelHex('hello\n')).toThrow(/not an Intel HEX record/);
  });

  it('counts bytes that fall beyond the flash instead of wrapping them', () => {
    const hex = parseIntelHex(`${record(0x7fff, 0x00, [1, 2])}\n:00000001FF\n`);
    expect(fillImage(hex, UNO_FLASH).outside).toBe(1);
  });
});

describe('the bootloader comparison', () => {
  const section = { start: OPTIBOOT_START, source: 'high-fuse' as const };
  const stock = () => ({ file: 'optiboot/optiboot_atmega328.hex', hex: stockHex() });

  it('reports an exact match for the stock Optiboot', () => {
    const result = analyseFlash(unoFlash(), section, stock());
    expect(result.bootloader).toMatchObject({
      status: 'exact-match',
      comparedBytes: 502,
      differingBytes: 0,
      extraBytes: 0,
      sectionBytes: 512,
    });
    expect(result.optibootWord).toEqual({ raw: '04 04', version: '4.4' });
  });

  it('counts and locates the bytes that differ', () => {
    const flash = unoFlash();
    for (const a of [0x7e10, 0x7e11, 0x7f00]) flash[a] = (flash[a] ?? 0) ^ 0xff;
    const { bootloader } = analyseFlash(flash, section, stock());
    expect(bootloader.status).toBe('differs');
    expect(bootloader.differingBytes).toBe(3);
    expect(bootloader.firstDifferences).toEqual(['0x7E10', '0x7E11', '0x7F00']);
  });

  it('notices code in the boot section where the stock file leaves it erased', () => {
    const flash = unoFlash();
    flash[0x7ff6] = 0x12;
    const { bootloader } = analyseFlash(flash, section, stock());
    expect(bootloader).toMatchObject({ status: 'differs', differingBytes: 0, extraBytes: 1 });
  });

  it('reports an empty boot section as empty, not as a mismatch', () => {
    const flash = unoFlash();
    flash.fill(0xff, OPTIBOOT_START);
    const result = analyseFlash(flash, section, stock());
    expect(result.bootloader.status).toBe('empty');
    expect(result.optibootWord.version).toBeUndefined();
  });

  it('compares the whole 2 KiB Nano section, not just the 512 bytes of Optiboot', () => {
    const flash = unoFlash();
    flash[0x7900] = 0x00;
    const { bootloader } = analyseFlash(flash, { start: 0x7800, source: 'high-fuse' }, stock());
    expect(bootloader).toMatchObject({ sectionBytes: 2048, status: 'differs', extraBytes: 1 });
  });

  it('says why it did not compare when there is no stock file', () => {
    const { bootloader } = analyseFlash(unoFlash(), section, undefined, 'no stock file');
    expect(bootloader).toMatchObject({ status: 'not-compared', reason: 'no stock file' });
  });
});

describe('the sketch size', () => {
  const section = { start: OPTIBOOT_START, source: 'high-fuse' as const };

  it('ends at the last programmed byte below the bootloader, with a hash', () => {
    const { application } = analyseFlash(unoFlash(924), section);
    expect(application.bytes).toBe(924);
    expect(application.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hashes the sketch alone, so the same sketch hashes the same over any bootloader', () => {
    const a = unoFlash(500);
    const b = unoFlash(500);
    b.fill(0xff, OPTIBOOT_START);
    expect(analyseFlash(a, section).application.sha256).toBe(
      analyseFlash(b, section).application.sha256,
    );
  });

  it('reports an empty sketch area as empty', () => {
    const { application } = analyseFlash(unoFlash(0), section);
    expect(application).toEqual({ bytes: 0, empty: true });
  });

  it('reads no version from an erased last word', () => {
    expect(optibootWord(new Uint8Array(4).fill(0xff))).toEqual({ raw: 'FF FF' });
  });
});

describe('the board plan from arduino-cli', () => {
  it('asks for expanded properties of the FQBN as one argv element', () => {
    expect(boardPropertiesArgv('arduino:avr:uno')).toEqual([
      'board',
      'details',
      '--fqbn',
      'arduino:avr:uno',
      '--show-properties=expanded',
      '--json',
      '--no-color',
    ]);
  });

  it('takes avrdude, its config and the UNO parameters from the recorded properties', () => {
    const plan = planFromProperties('arduino:avr:uno', unoProps(), win);
    const tools =
      'C:\\Users\\<USER>\\AppData\\Local\\Arduino15\\packages\\arduino\\tools\\avrdude\\6.3.0-arduino17';
    expect(plan).toMatchObject({
      avrdudePath: `${tools}\\bin\\avrdude.exe`,
      configPath: `${tools}\\etc\\avrdude.conf`,
      mcu: 'atmega328p',
      protocol: 'arduino',
      speed: 115200,
      bootloaderFile: 'optiboot/optiboot_atmega328.hex',
      fuses: { low: '0xFF', high: '0xDE', extended: '0xFD', lock: '0x0F' },
    });
  });

  it('uses the old Nano bootloader speed and file', () => {
    const plan = planFromProperties(
      'arduino:avr:nano:cpu=atmega328old',
      unoProps('arduino-cli-board-details-nano-atmega328old.json'),
      win,
    );
    expect(plan).toMatchObject({
      speed: 57600,
      protocol: 'arduino',
      bootloaderFile: 'atmega/ATmegaBOOT_168_atmega328.hex',
    });
  });

  it('uses the wiring protocol for a Mega 2560', () => {
    const plan = planFromProperties(
      'arduino:avr:mega',
      unoProps('arduino-cli-board-details-mega.json'),
      win,
    );
    expect(plan).toMatchObject({ mcu: 'atmega2560', protocol: 'wiring', speed: 115200 });
  });

  it('refuses a board that needs a 1200-baud touch, such as the Leonardo', () => {
    const err = errorOf(() =>
      planFromProperties(
        'arduino:avr:leonardo',
        unoProps('arduino-cli-board-details-leonardo.json'),
        win,
      ),
    );
    expect(err.code).toBe('UNSUPPORTED_PROJECT');
    expect(err.message).toMatch(/1200-baud/);
  });

  it.each([
    ['esp32:esp32:esp32s3', 'esp_chip_info'],
    ['esp8266:esp8266:nodemcuv2', 'esp_chip_info'],
    ['arduino:esp32:nano_nora', 'esp_chip_info'],
    ['STMicroelectronics:stm32:Nucleo_64:pnum=NUCLEO_F401RE', 'stm32_info'],
    ['rp2040:rp2040:rpipico', 'pico_info'],
    ['arduino:mbed_rp2040:pico', 'pico_info'],
    ['arduino:mbed_nano:nanorp2040connect', 'pico_info'],
  ])('points %s at %s', (fqbn, tool) => {
    const err = errorOf(() => refuseOtherFamilies(fqbn));
    expect(err.code).toBe('UNSUPPORTED_PROJECT');
    expect(err.message).toContain('reads AVR chips only');
    expect(err.message).toContain('Nothing was opened');
    expect(err.remediation?.join(' ')).toContain(tool);
  });

  it.each(['arduino:avr:uno', 'arduino:avr:nano:cpu=atmega328old', 'MiniCore:avr:328'])(
    'lets %s through',
    (fqbn) => {
      expect(() => refuseOtherFamilies(fqbn)).not.toThrow();
    },
  );

  it('refuses a board that is not programmed with avrdude', () => {
    const props = new Map([['upload.tool', 'bossac']]);
    expect(errorOf(() => planFromProperties('arduino:sam:due', props, win)).code).toBe(
      'UNSUPPORTED_PROJECT',
    );
  });

  it.each(['--fqbn', 'arduino:avr', 'arduino:avr:uno;calc', 'a b:c:d'])(
    'refuses %s as an FQBN',
    (fqbn) => {
      expect(errorOf(() => assertFqbn(fqbn)).code).toBe('INVALID_ARGUMENT');
    },
  );

  it('accepts an FQBN with board options', () => {
    expect(assertFqbn('arduino:avr:nano:cpu=atmega328old')).toBe(
      'arduino:avr:nano:cpu=atmega328old',
    );
  });
});

describe('arduino_chip_info', () => {
  let world: ChipWorld;

  beforeAll(async () => {
    world = await createChipWorld();
  });

  afterAll(async () => {
    await fs.rm(world.root, { recursive: true, force: true });
  });

  it('is registered read-only in effect but not annotated read-only, since it resets the board', () => {
    const h = createChipHarness(world);
    const tool = h.tools.get('arduino_chip_info');
    expect(tool?.config.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    const schema = tool?.config.inputSchema as { shape?: Record<string, unknown> } | undefined;
    const props = schema?.shape ?? {};
    expect(Object.keys(props).sort()).toEqual(['dryRun', 'fqbn', 'port', 'readFlash']);
  });

  it('describes a stock UNO: reported signature, exact Optiboot, sketch, and fuses as unread', async () => {
    const h = createChipHarness(world, { flashHex: toIntelHex(unoFlash(924)) });
    const { envelope, summary } = await callChipInfo(h, { port: 'COM22' });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.signature).toMatchObject({
      bytes: '1e950f',
      part: 'ATmega328P',
      expected: '1e950f',
      source: 'bootloader',
      bootloaderMatchesFqbn: true,
      invalid: false,
    });
    expect(envelope.data?.flash?.bootloader).toMatchObject({
      status: 'exact-match',
      sectionStart: OPTIBOOT_START,
      sectionSource: 'high-fuse',
      stockFile: 'optiboot/optiboot_atmega328.hex',
    });
    expect(envelope.data?.flash?.application).toMatchObject({ bytes: 924, empty: false });
    expect(envelope.data?.bootloaderReply).toEqual({ firmwareVersion: '4.4', hardwareVersion: 3 });
    expect(envelope.data?.fuses).toMatchObject({ readable: false });

    expect(summary).toMatch(/The bootloader on COM22 reports signature 1E 95 0F \(ATmega328P\)/);
    expect(summary).toMatch(/exact match with the core's stock optiboot\/optiboot_atmega328.hex/);
    expect(summary).toMatch(/Optiboot 4\.4/);
    expect(summary).toMatch(/Fuses and lock bits were NOT read/);
    expect(summary).toMatch(/reset the board/);
    expect(summary).toMatch(/says nothing about the chip beneath it/);
  });

  /**
   * From a real board: this tool said "1E 95 0F = ATmega328P ... the chip
   * arduino:avr:uno expects" while a sketch reading the signature row on the same
   * chip got 1E 95 16, an ATmega328PB. Optiboot answers from compile-time constants.
   */
  it('never claims chip identity from what a bootloader reports, even on a match', async () => {
    const h = createChipHarness(world, { flashHex: toIntelHex(unoFlash(924)) });
    const { envelope, summary } = await callChipInfo(h, { port: 'COM22' });

    expect(envelope.data?.chipIdentity).toMatchObject({ confirmed: false });
    expect(envelope.data?.signature).not.toHaveProperty('matches');
    expect(summary).toContain('not one read from the chip');
    expect(summary).toContain('Optiboot returns a fixed value');
    expect(summary).toContain('cannot confirm which chip is on the board');
    expect(summary).toContain('reading the signature row');
    expect(summary).toContain('ISP programmer');
    expect(summary).not.toMatch(/the chip \S+ expects/);
    expect(summary).not.toMatch(/Signature \S+ \S+ \S+ = /);
  });

  it('carries the same warning on a dry run, and in the tool description', async () => {
    const h = createChipHarness(world, {});
    const { envelope } = await callChipInfo(h, { port: 'COM22', dryRun: true });
    expect(envelope.data?.chipIdentity).toMatchObject({ confirmed: false });
    const description = h.tools.get('arduino_chip_info')?.config.description ?? '';
    expect(description).toContain('does NOT identify the physical chip');
    expect(description).not.toContain('carries the expected chip');
  });

  it('runs exactly the read-only argv from the board plan, in a temp dir it then removes', async () => {
    const h = createChipHarness(world, { flashHex: toIntelHex(unoFlash()) });
    await callChipInfo(h, { port: 'COM22' });

    const calls = h.avrdudeCalls();
    expect(calls).toEqual([
      [
        `-C${world.config}`,
        '-v',
        '-patmega328p',
        '-carduino',
        '-PCOM22',
        '-b115200',
        '-n',
        '-Uflash:r:flash.hex:i',
      ],
    ]);
    expect(calls.flat().filter(writesSomething)).toEqual([]);
    const dir = h.workDirs[0] ?? '';
    expect(dir).not.toBe('');
    await expect(fs.stat(dir)).rejects.toThrow();
  });

  it('takes a probe lease that suspends our sessions, and releases it', async () => {
    const h = createChipHarness(world, {
      flashHex: toIntelHex(unoFlash()),
      suspended: ['s1'],
      sessions: [{ sessionId: 's1', state: 'open' }],
    });
    const { envelope, summary } = await callChipInfo(h, { port: 'COM22' });
    expect(h.ports.leases).toEqual([
      { port: 'COM22', purpose: 'probe', suspendSessions: true, released: true },
    ]);
    expect(envelope.data?.suspendedSessions).toEqual([{ sessionId: 's1', stateAfter: 'open' }]);
    expect(summary).toMatch(/Paused serial session s1/);
  });

  it('releases the lease when avrdude itself fails to start', async () => {
    const h = createChipHarness(world, { avrdude: { throws: new Error('spawn failed') } });
    const { envelope } = await callChipInfo(h, { port: 'COM22' });
    expect(envelope.ok).toBe(false);
    expect(h.ports.events).toEqual(['acquire:probe', 'release']);
    await expect(fs.stat(h.workDirs[0] ?? '')).rejects.toThrow();
  });

  it('reports a different chip as an answer, with the flash unread', async () => {
    const h = createChipHarness(world, {
      avrdude: { code: 1, stderr: avrdudeFixture('signature-mismatch.synthetic.stderr.txt') },
    });
    const { envelope, summary } = await callChipInfo(h, { port: 'COM22' });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.signature).toMatchObject({
      bytes: '1e9514',
      part: 'ATmega328 (non-P)',
      expected: '1e950f',
      expectedPart: 'ATmega328P',
      bootloaderMatchesFqbn: false,
    });
    expect(envelope.data?.flash).toBeUndefined();
    expect(envelope.data?.readFlash).toBe(false);
    expect(summary).toMatch(/SIGNATURE MISMATCH on COM22: the bootloader reports 1E 95 14/);
    expect(h.ports.events).toEqual(['acquire:probe', 'release']);
  });

  it('reports an all-zero signature as invalid rather than as a part', async () => {
    const h = createChipHarness(world, {
      avrdude: { code: 1, stderr: avrdudeFixture('signature-invalid.synthetic.stderr.txt') },
    });
    const { envelope, summary } = await callChipInfo(h, { port: 'COM22' });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.signature).toMatchObject({
      bytes: '000000',
      invalid: true,
      bootloaderMatchesFqbn: false,
    });
    expect(summary).toMatch(/not a valid AVR signature/);
  });

  it('maps the recorded failure on a missing port to PORT_NOT_FOUND and releases the lease', async () => {
    const h = createChipHarness(world, {
      avrdude: { code: 1, stderr: avrdudeFixture('read-flash-nonexistent-port.stderr.txt') },
    });
    const { envelope } = await callChipInfo(h, { port: 'COM250' });
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(envelope.error?.message).toMatch(/Nothing was read or written/);
    expect(h.ports.leases[0]?.released).toBe(true);
  });

  it('maps a port held by the IDE Serial Monitor to PORT_BUSY_EXTERNAL, naming this tool', async () => {
    const h = createChipHarness(world, {
      avrdude: { code: 1, stderr: avrdudeFixture('port-busy.from-upload.stderr.txt') },
    });
    const { envelope } = await callChipInfo(h, { port: 'COM22' });
    expect(envelope.error?.code).toBe('PORT_BUSY_EXTERNAL');
    const remediation = (envelope.error?.remediation ?? []).join('\n');
    expect(remediation).toMatch(/arduino_chip_info/);
    expect(remediation).not.toMatch(/arduino_upload/);
  });

  it('maps a board whose bootloader never answers to a not-in-sync failure', async () => {
    const h = createChipHarness(world, {
      avrdude: { code: 1, stderr: avrdudeFixture('not-in-sync.synthetic.stderr.txt') },
    });
    const { envelope } = await callChipInfo(h, { port: 'COM22' });
    expect(envelope.error?.code).toBe('FLASH_FAILED');
    expect(envelope.error?.details?.reason).toBe('not-in-sync');
    expect(envelope.error?.message).toMatch(/no bootloader answered/);
  });

  it('reads only the signature with readFlash: false', async () => {
    const h = createChipHarness(world);
    const { envelope } = await callChipInfo(h, { port: 'COM22', readFlash: false });
    expect(envelope.ok).toBe(true);
    expect(h.avrdudeCalls()[0]?.some((a) => a.startsWith('-U'))).toBe(false);
    expect(envelope.data?.flash).toBeUndefined();
  });

  it('shows the command on a dry run without opening the port', async () => {
    const h = createChipHarness(world);
    const { envelope, summary } = await callChipInfo(h, { port: 'COM22', dryRun: true });
    expect(envelope.data?.executed).toBe(false);
    expect(h.avrdudeCalls()).toEqual([]);
    expect(h.ports.leases).toEqual([]);
    expect(summary).toMatch(/Dry run\. The port was not opened\./);
    expect(summary).toContain('-Uflash:r:flash.hex:i');
  });

  it('uses the board the FQBN names: an old-bootloader Nano at 57600 baud', async () => {
    const h = createChipHarness(world, {
      boardDetails: {
        stdout: boardDetailsFor(world, 'arduino-cli-board-details-nano-atmega328old.json'),
      },
    });
    const { envelope } = await callChipInfo(h, {
      port: 'COM7',
      fqbn: 'arduino:avr:nano:cpu=atmega328old',
      dryRun: true,
    });
    expect(envelope.data?.args).toContain('-b57600');
    const details = h.runner.calls.find((c) => c.args[0] === 'board' && c.args[1] === 'details');
    expect(details?.args).toContain('arduino:avr:nano:cpu=atmega328old');
  });

  it('turns an unknown FQBN into INVALID_ARGUMENT with arduino-cli’s own words', async () => {
    const h = createChipHarness(world, {
      boardDetails: {
        code: 1,
        stderr: avrdudeFixture('arduino-cli-board-details-unknown-fqbn.stderr.json'),
      },
    });
    const { envelope } = await callChipInfo(h, { port: 'COM22', fqbn: 'arduino:avr:nosuchboard' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toMatch(/Unknown FQBN/);
  });

  it('refuses a port that would read as a flag before running anything', async () => {
    const h = createChipHarness(world);
    const { envelope } = await callChipInfo(h, { port: '-e' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.avrdudeCalls()).toEqual([]);
  });

  it('infers the port only when exactly one board matches', async () => {
    const two = fixture('board-list-two-unos.synthetic.json');
    const h = createChipHarness(world, { boardList: two });
    const { envelope } = await callChipInfo(h, {});
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');

    const one = JSON.parse(two) as { detected_ports: unknown[] };
    one.detected_ports = one.detected_ports.slice(1);
    const h1 = createChipHarness(world, { boardList: JSON.stringify(one) });
    const single = await callChipInfo(h1, { dryRun: true });
    expect(single.envelope.data).toMatchObject({
      port: '/dev/cu.usbmodem1201',
      portSource: 'detected',
    });

    // The suggestion is only a suggestion: opening a port resets the board on it.
    const h2 = createChipHarness(world, { boardList: JSON.stringify(one) });
    const real = await callChipInfo(h2, {});
    expect(real.envelope.error?.code).toBe('PORT_AMBIGUOUS');
    expect(h2.runner.calls.filter((c) => c.args.some((a) => a.startsWith('-P')))).toEqual([]);
  });

  it('refuses a stock bootloader path that escapes the platform directory', async () => {
    const raw = JSON.parse(boardDetailsFor(world, 'arduino-cli-board-details-uno.json')) as {
      build_properties: string[];
    };
    raw.build_properties = raw.build_properties.map((e) =>
      e.startsWith('bootloader.file=') ? 'bootloader.file=../../../../secret.hex' : e,
    );
    const h = createChipHarness(world, {
      boardDetails: { stdout: JSON.stringify(raw) },
      flashHex: toIntelHex(unoFlash()),
    });
    const { envelope } = await callChipInfo(h, { port: 'COM22' });
    expect(envelope.data?.flash?.bootloader.status).toBe('not-compared');
    expect(((envelope.data?.notes ?? []) as string[]).join('\n')).toMatch(/not a \.hex file under/);
  });

  it('refuses a stock bootloader reached through a symlink outside bootloaders', async (ctx) => {
    const raw = JSON.parse(boardDetailsFor(world, 'arduino-cli-board-details-uno.json')) as {
      build_properties: string[];
    };
    const platformProp = raw.build_properties.find((e) => e.startsWith('runtime.platform.path='));
    const platformPath = platformProp?.slice('runtime.platform.path='.length) ?? '';
    const outside = path.join(world.root, 'outside-bootloaders');
    await fs.mkdir(outside, { recursive: true });
    const secret = path.join(outside, 'secret.hex');
    await fs.writeFile(secret, ':00000001FF\n');
    const link = path.join(platformPath, 'bootloaders', 'secret.hex');
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.rm(link, { force: true });
    try {
      await fs.symlink(secret, link, 'file');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        ctx.skip('This host cannot create file symlinks without extra rights.');
      }
      throw err;
    }
    raw.build_properties = raw.build_properties.map((e) =>
      e.startsWith('bootloader.file=') ? 'bootloader.file=secret.hex' : e,
    );
    try {
      const h = createChipHarness(world, {
        boardDetails: { stdout: JSON.stringify(raw) },
        flashHex: toIntelHex(unoFlash()),
      });
      const { envelope } = await callChipInfo(h, { port: 'COM22' });
      expect(envelope.data?.flash?.bootloader.status).toBe('not-compared');
      expect(((envelope.data?.notes ?? []) as string[]).join('\n')).toMatch(
        /not a \.hex file under/,
      );
    } finally {
      await fs.rm(link, { force: true });
    }
  });

  it('reads an empty flash, which avrdude writes as a file with no data', async () => {
    const h = createChipHarness(world, { flashHex: ':00000001FF\n' });
    const { envelope, summary } = await callChipInfo(h, { port: 'COM22' });
    expect(envelope.data?.flash?.bootloader.status).toBe('empty');
    expect(envelope.data?.flash?.application).toMatchObject({ empty: true });
    expect(summary).toMatch(/empty \(all 0xFF\)/);
  });

  it('keeps avrdude’s own text when its success output has no signature line it can parse', async () => {
    const h = createChipHarness(world, {
      avrdude: { stderr: 'avrdude.exe done.  Thank you.\r\n' },
    });
    const { envelope, summary } = await callChipInfo(h, { port: 'COM22', readFlash: false });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.avrdudeOutput).toBe('avrdude.exe done.  Thank you.');
    expect(summary).toMatch(/printed no device signature/);
  });

  it('passes a config path containing a space as one argv element', async () => {
    expect(world.config).toContain(' ');
    expect(path.isAbsolute(world.config)).toBe(true);
    const h = createChipHarness(world);
    await callChipInfo(h, { port: 'COM22', readFlash: false });
    expect(h.avrdudeCalls()[0]?.[0]).toBe(`-C${world.config}`);
  });
});
