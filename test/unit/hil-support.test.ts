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
import { buildOsInfo, currentOsInfo } from '../../src/core/os/platform.js';
import type { HilEnv } from '../hil/support.js';
import {
  AVR_BOARD,
  boardGate,
  bridgeProblem,
  chooseProbe,
  echoBoardIdentity,
  emptyFirehoseStats,
  espTargetProblem,
  findBootApp0,
  firehoseChecksum,
  firehoseMissing,
  identityForFqbn,
  identityProblem,
  mpyFirmwareGate,
  probeSerial,
  readHilEnv,
  recordingSampleRows,
  reliesOnBridge,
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

describe('boardGate with several boards', () => {
  const both = [XIAO_FQBN, UNO_FQBN];

  it('lets either through', () => {
    expect(boardGate(env({ port: 'COM5', fqbn: XIAO_FQBN }), both)).toBeUndefined();
    expect(boardGate(env({ port: 'COM5', fqbn: UNO_FQBN }), both)).toBeUndefined();
  });

  it('names both when it refuses, and refuses anything else', () => {
    const reason = boardGate(env({ port: 'COM5', fqbn: 'arduino:avr:mega' }), both);
    expect(reason).toContain(`${XIAO_FQBN} or ${UNO_FQBN}`);
    expect(boardGate(env({ port: 'COM5' }), both)).toContain('not set');
    expect(boardGate(env({ fqbn: UNO_FQBN }), both)).toContain('EMBEDDED_MCP_HIL_PORT');
  });
});

describe('recordingSampleRows', () => {
  // As recorder.ts writes it: a padded header, then samples and text in one table.
  const header = `t_ms,text,a0,a1,up,${' '.repeat(40)}\n`;

  it('counts samples, not the header or the text lines', () => {
    const csv =
      `${header}1000,,861,491,0.1\n` +
      '1100,Sensor warm-up complete\n' +
      '1200,,855,535,0.2\n' +
      '1300,"a, b"\n';
    expect(recordingSampleRows(csv)).toEqual(['1000,,861,491,0.1', '1200,,855,535,0.2']);
  });

  it('keeps a sample whose readings are empty cells', () => {
    expect(recordingSampleRows(`${header}1000,,,491,\n`)).toHaveLength(1);
  });

  it('finds nothing in a recording with no samples', () => {
    expect(recordingSampleRows(header)).toEqual([]);
    expect(recordingSampleRows('')).toEqual([]);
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

describe('boards a suite can verify', () => {
  it('accepts only the XIAO and the UNO', () => {
    expect(identityForFqbn(XIAO_FQBN)).toBe(XIAO_BOARD);
    expect(identityForFqbn(UNO_FQBN)).toBe(UNO_BOARD);
    expect(identityForFqbn('arduino:avr:mega')).toBeUndefined();
    expect(identityForFqbn('esp32:esp32:esp32s3')).toBeUndefined();
    expect(identityForFqbn('')).toBeUndefined();
  });

  it('keys the echo suite off the FQBN and refuses what it cannot check', () => {
    expect(echoBoardIdentity('arduino:avr:mega')).toBe(AVR_BOARD);
    expect(echoBoardIdentity(UNO_FQBN)).toBe(AVR_BOARD);
    expect(echoBoardIdentity(XIAO_FQBN)).toBe(XIAO_BOARD);
    expect(echoBoardIdentity('esp32:esp32:esp32s3')).toBeUndefined();
    expect(echoBoardIdentity('rp2040:rp2040:rpipico')).toBeUndefined();
    expect(echoBoardIdentity('arduino:avrx:uno')).toBeUndefined();
    expect(echoBoardIdentity('')).toBeUndefined();
  });
});

describe('a generic USB bridge', () => {
  it('needs arduino-cli to vouch for it, and a genuine board does not', () => {
    expect(reliesOnBridge({ path: 'COM7', vendorId: '1a86' }, UNO_BOARD)).toBe(true);
    expect(reliesOnBridge({ path: 'COM7', vendorId: '10c4' }, UNO_BOARD)).toBe(true);
    expect(reliesOnBridge({ path: 'COM7', vendorId: '0403' }, UNO_BOARD)).toBe(true);
    expect(reliesOnBridge({ path: 'COM7', vendorId: '2341' }, UNO_BOARD)).toBe(false);
    expect(reliesOnBridge({ path: 'COM7', vendorId: '303a' }, XIAO_BOARD)).toBe(false);
    expect(reliesOnBridge(undefined, UNO_BOARD)).toBe(false);
  });

  it('passes only when arduino-cli names an AVR board on that very port', () => {
    const avr = [{ port: 'COM7', fqbn: 'arduino:avr:nano' }];
    expect(bridgeProblem(avr, 'COM7')).toBeUndefined();
    expect(bridgeProblem(avr, 'COM8')).toContain('no board');
  });

  it('refuses a bridge named as an ESP32, or not named at all', () => {
    expect(bridgeProblem([{ port: 'COM7', fqbn: 'esp32:esp32:esp32' }], 'COM7')).toContain(
      'esp32:esp32:esp32',
    );
    expect(bridgeProblem([{ port: 'COM7' }], 'COM7')).toContain('no board');
    expect(bridgeProblem([], 'COM7')).toContain('Nothing was written');
  });

  it('matches the port under its other macOS name', () => {
    const avr = [{ port: '/dev/cu.usbserial-1', fqbn: 'arduino:avr:uno' }];
    expect(bridgeProblem(avr, '/dev/tty.usbserial-1')).toBeUndefined();
  });
});

describe('espTargetProblem', () => {
  it('accepts only the exact chip, since the USB id is shared across the family', () => {
    expect(espTargetProblem('COM7', 'esp32c3', 'esp32c3')).toBeUndefined();
    expect(espTargetProblem('COM7', 'esp32c3', 'esp32s3')).toContain('esp32s3');
    expect(espTargetProblem('COM7', 'esp32c3', 'esp32c6')).toContain('Nothing was written');
  });

  it('treats a chip esptool could not name as a refusal, not a pass', () => {
    expect(espTargetProblem('COM7', 'esp32c3', undefined)).toContain('could not name');
  });
});

describe('tying a probe to the port', () => {
  const mac = '303a:1001:A0:76:4E:5A:E4:88';
  const other = '303a:1001:A0:76:4E:11:22:33';

  it('reads a serial that holds colons, and an interface suffix, from a selector', () => {
    expect(probeSerial(mac)).toBe('A0:76:4E:5A:E4:88');
    expect(probeSerial('303a:1001-00:ABC')).toBe('ABC');
    expect(probeSerial('303a:1001')).toBeUndefined();
  });

  it('picks the probe with the serial of the port, however its separators are written', () => {
    expect(chooseProbe([other, mac], 'A0:76:4E:5A:E4:88')).toEqual({ selector: mac });
    expect(chooseProbe([other, mac], 'a0764e5ae488')).toEqual({ selector: mac });
  });

  it('refuses a probe that has a different serial from the port', () => {
    expect(chooseProbe([other], 'A0:76:4E:5A:E4:88')).toHaveProperty('why');
  });

  it('accepts a sole probe when a serial is missing from either side', () => {
    expect(chooseProbe([mac], undefined)).toEqual({ selector: mac });
    expect(chooseProbe(['303a:1001'], 'A0:76')).toEqual({ selector: '303a:1001' });
  });

  it('refuses to guess between several probes it cannot compare', () => {
    expect(chooseProbe([mac, other], undefined)).toHaveProperty('why');
    expect(chooseProbe(['303a:1001', '303a:1001-01'], 'A0:76')).toHaveProperty('why');
    expect(chooseProbe([], 'A0:76')).toHaveProperty('why');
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

  /** A machine whose only Arduino data folder is the temporary one. */
  const hostAt = (data: string) =>
    buildOsInfo(currentOsInfo().platform, {
      homeDir: '/no/such/home',
      env: { ARDUINO_DIRECTORIES_DATA: data },
    });

  it('prefers the environment over any installed core', () => {
    install('3.0.5');
    expect(findBootApp0(env({ bootApp0: '/x/boot.bin' }), hostAt(root ?? ''))).toBe('/x/boot.bin');
  });

  it('takes the newest core by number, so 3.0.10 beats 3.0.9', () => {
    install('3.0.9');
    const newest = install('3.0.10');
    expect(findBootApp0(env(), hostAt(root ?? ''))).toBe(newest);
  });

  it('finds nothing where no core is installed', () => {
    expect(findBootApp0(env(), hostAt('/no/such/root'))).toBeUndefined();
  });
});

describe('the suites themselves', () => {
  const suites = readdirSync(hilDir).filter(
    (name) => name.endsWith('.hil.ts') && name !== 'arduino-serial-echo.hil.ts',
  );

  it('finds the four campaign suites', () => {
    expect(suites.sort()).toEqual([
      'telemetry.hil.ts',
      'uno-r3.hil.ts',
      'xiao-c3-adapters.hil.ts',
      'xiao-c3.hil.ts',
    ]);
  });

  /** The body of a suite's beforeAll, which is all that runs before the first step. */
  const beforeAllOf = (source: string) => {
    const start = source.indexOf('beforeAll(async');
    const end = source.indexOf('_000);', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  };

  it.each([
    ['uno-r3.hil.ts', 'UNO_FQBN', 'UNO_BOARD'],
    ['xiao-c3.hil.ts', 'XIAO_FQBN', 'XIAO_BOARD'],
    ['xiao-c3-adapters.hil.ts', 'XIAO_FQBN', 'XIAO_BOARD'],
  ])('%s gates on its own board and checks it in beforeAll', (name, fqbn, board) => {
    const source = readFileSync(path.join(hilDir, name), 'utf8');
    expect(source).toContain(`const gate = boardGate(env, ${fqbn});`);
    expect(beforeAllOf(source)).toContain(`await requireBoard(bench.server, env.port, ${board});`);
  });

  it.each(['xiao-c3.hil.ts', 'xiao-c3-adapters.hil.ts'])(
    '%s confirms the chip in beforeAll, after the USB id',
    (name) => {
      const body = beforeAllOf(readFileSync(path.join(hilDir, name), 'utf8'));
      const target = body.indexOf("await requireEspTarget(bench.server, env.port, 'esp32c3');");
      expect(target).toBeGreaterThan(body.indexOf('await requireBoard('));
    },
  );

  it.each(['uno-r3.hil.ts', 'telemetry.hil.ts'])(
    '%s holds the second board to an identity before writing to it',
    (name) => {
      const source = readFileSync(path.join(hilDir, name), 'utf8');
      expect(beforeAllOf(source)).toContain('await requireSecondBoard(bench.server, env);');
      expect(source).toMatch(/if \(!secondVerified\) skip\(/);
    },
  );

  it('checks the telemetry suite against whichever board it was given', () => {
    const source = readFileSync(path.join(hilDir, 'telemetry.hil.ts'), 'utf8');
    expect(source).toContain('const gate = boardGate(env, [XIAO_FQBN, UNO_FQBN]);');
    const body = beforeAllOf(source);
    expect(body).toContain('await requireBoard(bench.server, env.port, board);');
    // A XIAO's USB id is shared across the ESP32 family, so it needs the chip check too.
    const target = body.indexOf("await requireEspTarget(bench.server, env.port, 'esp32c3');");
    expect(target).toBeGreaterThan(body.indexOf('await requireBoard('));
  });

  it('keeps the telemetry suite to one sketch upload per board, and no other write', () => {
    const source = readFileSync(path.join(hilDir, 'telemetry.hil.ts'), 'utf8');
    // One helper, called once for each board.
    expect(source.match(/'arduino_upload'/g)).toHaveLength(1);
    expect(source.match(/await upload\(/g)).toHaveLength(2);
    expect(source).not.toMatch(/'(esp_flash|esp_erase_flash|pio_upload|mpy_put)'/);
  });

  it('restores through the ROM loader, and only ever expects the erase to be refused', () => {
    const source = readFileSync(path.join(hilDir, 'xiao-c3-adapters.hil.ts'), 'utf8');
    const restore = source.slice(source.indexOf("describe('restore'"));
    expect(restore).toContain("noStub: true, before: 'usb-reset'");
    expect(restore.match(/'esp_erase_flash'/g)).toHaveLength(1);
    expect(restore).toMatch(/if \(!mpyFlashed\) skip\(/);
    // A failed expectation must not be able to stop the restore that follows it.
    const refusal = restore.indexOf("'esp_erase_flash'");
    const restored = restore.indexOf("'esp_flash'");
    expect(restore.slice(refusal, restored)).toMatch(/\n\s*it\(/);
  });

  it('checks the board in the echo suite, which has no gate of its own', () => {
    const body = beforeAllOf(readFileSync(path.join(hilDir, 'arduino-serial-echo.hil.ts'), 'utf8'));
    expect(body).toContain('echoBoardIdentity(FQBN)');
    expect(body).toContain('await requireBoard(server, PORT, identity);');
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
