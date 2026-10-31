/**
 * The checks that keep the hardware suites off the wrong board.
 *
 * Those suites only run with boards attached, so a mistake in a gate would first
 * show up as a flashed or erased board. These run everywhere, with no hardware.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { HilEnv } from '../hil/support.js';
import {
  boardGate,
  emptyFirehoseStats,
  findBootApp0,
  firehoseChecksum,
  firehoseMissing,
  identityProblem,
  mpyFirmwareGate,
  readHilEnv,
  secondBoardGate,
  tallyFirehose,
  UNO_BOARD,
  UNO_FQBN,
  XIAO_BOARD,
  XIAO_FQBN,
} from '../hil/support.js';

const hilDir = fileURLToPath(new URL('../hil/', import.meta.url));

function env(overrides: Partial<HilEnv> = {}): HilEnv {
  return { ...readHilEnv({}), ...overrides };
}

describe('boardGate', () => {
  it('skips with a reason when no port is configured', () => {
    expect(boardGate(env({ fqbn: XIAO_FQBN }), XIAO_FQBN)).toContain('EMBEDDED_MCP_HIL_PORT');
  });

  it('keeps a suite off a board with another FQBN, however the port is spelled', () => {
    const uno = env({ port: '/dev/cu.usbmodem1', fqbn: UNO_FQBN });
    expect(boardGate(uno, XIAO_FQBN)).toContain(XIAO_FQBN);
    expect(boardGate(uno, UNO_FQBN)).toBeUndefined();
  });

  it('never treats a missing FQBN as a match', () => {
    expect(boardGate(env({ port: 'COM5' }), XIAO_FQBN)).toContain('not set');
    expect(boardGate(env({ port: 'COM5' }), UNO_FQBN)).toContain('not set');
  });

  it('needs an exact FQBN, because a menu option changes the board', () => {
    const near = env({ port: 'COM5', fqbn: `${XIAO_FQBN}:CDCOnBoot=cdc` });
    expect(boardGate(near, XIAO_FQBN)).toBeDefined();
  });
});

describe('secondBoardGate', () => {
  it('needs both the port and the FQBN', () => {
    expect(secondBoardGate(env({ port: 'COM5' }))).toContain('EMBEDDED_MCP_HIL_PORT2');
    expect(secondBoardGate(env({ port: 'COM5', port2: 'COM6' }))).toContain('FQBN2');
    expect(secondBoardGate(env({ port: 'COM5', fqbn2: XIAO_FQBN }))).toContain('PORT2');
    expect(secondBoardGate(env({ port: 'COM5', port2: 'COM6', fqbn2: XIAO_FQBN }))).toBeUndefined();
  });

  it('refuses two spellings of one device as two boards', () => {
    const macos = env({
      port: '/dev/cu.usbmodem1',
      port2: '/dev/tty.usbmodem1',
      fqbn2: XIAO_FQBN,
    });
    expect(secondBoardGate(macos)).toContain('same device');
    expect(secondBoardGate(env({ port: 'COM5', port2: 'com5', fqbn2: XIAO_FQBN }))).toContain(
      'same device',
    );
  });
});

describe('mpyFirmwareGate', () => {
  it('needs a path to a .bin', () => {
    expect(mpyFirmwareGate(env())).toContain('EMBEDDED_MCP_HIL_MPY_FIRMWARE');
    expect(mpyFirmwareGate(env({ mpyFirmware: '/tmp/fw.uf2' }))).toContain('.bin');
    expect(mpyFirmwareGate(env({ mpyFirmware: '/tmp/ESP32_GENERIC_C3.BIN' }))).toBeUndefined();
  });
});

describe('identityProblem', () => {
  const ports = [
    { path: '/dev/cu.usbmodem101', vendorId: '303a', productId: '1001' },
    { path: '/dev/cu.usbmodem2201', vendorId: '2341', productId: '0043' },
    { path: '/dev/cu.Bluetooth-Incoming-Port' },
  ];

  it('accepts the expected board, including under its other macOS name', () => {
    expect(identityProblem(ports, '/dev/cu.usbmodem101', XIAO_BOARD)).toBeUndefined();
    expect(identityProblem(ports, '/dev/tty.usbmodem101', XIAO_BOARD)).toBeUndefined();
    expect(identityProblem(ports, '/dev/cu.usbmodem2201', UNO_BOARD)).toBeUndefined();
  });

  it('refuses to write ESP images to an UNO, or AVR code to a XIAO', () => {
    expect(identityProblem(ports, '/dev/cu.usbmodem2201', XIAO_BOARD)).toContain('2341:0043');
    expect(identityProblem(ports, '/dev/cu.usbmodem101', UNO_BOARD)).toContain('303a:1001');
  });

  it('refuses a port that is not there, and one with no USB identity', () => {
    expect(identityProblem(ports, '/dev/cu.gone', XIAO_BOARD)).toContain('not in the port list');
    expect(identityProblem(ports, '/dev/cu.Bluetooth-Incoming-Port', UNO_BOARD)).toBeDefined();
  });

  it('matches a bare vendor id whole, not as a prefix of a longer id', () => {
    const near = [{ path: 'COM7', vendorId: '23411', productId: '0043' }];
    expect(identityProblem(near, 'COM7', UNO_BOARD)).toBeDefined();
  });
});

describe('the Firehose tally', () => {
  const line = (seq: number, sum = firehoseChecksum(seq)) =>
    `seq=${seq} sum=${sum} payload=0123456789abcdef0123456789abcdef`;

  it('agrees with the checksum the sketch computes', () => {
    // "12" is 0x31 + 0x32.
    expect(firehoseChecksum(12)).toBe(0x63);
    expect(firehoseChecksum(99_999_999)).toBe((0x39 * 8) & 0xff);
  });

  it('separates intact, corrupt and garbled lines and counts the gap', () => {
    const stats = emptyFirehoseStats();
    tallyFirehose(stats, [line(5), line(6, 0), 'seq=7 su', '', line(9)]);
    expect(stats).toMatchObject({ received: 3, intact: 2, garbled: 1, first: 5, last: 9 });
    expect(firehoseMissing(stats)).toBe(2);
  });

  it('reports nothing missing when nothing arrived', () => {
    expect(firehoseMissing(emptyFirehoseStats())).toBe(0);
  });
});

describe('findBootApp0', () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  const install = (version: string) => {
    if (!root) root = mkdtempSync(path.join(os.tmpdir(), 'hil-support-'));
    const dir = path.join(root, 'packages/esp32/hardware/esp32', version, 'tools/partitions');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'boot_app0.bin');
    writeFileSync(file, 'x');
    return file;
  };

  it('prefers the environment over any installed core', () => {
    install('3.0.5');
    expect(findBootApp0(env({ bootApp0: '/x/boot.bin' }), [root ?? ''])).toBe('/x/boot.bin');
  });

  it('takes the newest core by number, so 3.0.10 beats 3.0.9', () => {
    install('3.0.9');
    const newest = install('3.0.10');
    expect(findBootApp0(env(), [root ?? ''])).toBe(newest);
  });

  it('finds nothing where no core is installed', () => {
    expect(findBootApp0(env(), ['/no/such/root'])).toBeUndefined();
  });
});

describe('the suites themselves', () => {
  const suites = readdirSync(hilDir).filter(
    (name) => name.endsWith('.hil.ts') && name !== 'arduino-serial-echo.hil.ts',
  );

  it('finds the three campaign suites', () => {
    expect(suites.sort()).toEqual(['uno-r3.hil.ts', 'xiao-c3-adapters.hil.ts', 'xiao-c3.hil.ts']);
  });

  it.each(suites)('%s checks the board before anything can write to it', (name) => {
    const source = readFileSync(path.join(hilDir, name), 'utf8');
    // Top-level hooks run even when a describe is skipped, so the bench must only
    // start inside the gated describe, and the identity check must precede steps.
    expect(source).toMatch(/describe\.skipIf\(gate\)/);
    expect(source).toMatch(/boardGate\(/);
    expect(source).toMatch(/requireBoard\(/);
    expect(source).not.toMatch(/^beforeAll\(/m);
    expect(source).not.toMatch(/^afterAll\(/m);
  });
});
