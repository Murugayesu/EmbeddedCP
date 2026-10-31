/**
 * The hardware suites as they will run on Windows, proved from any machine.
 *
 * Their helpers take an `OsInfo`, so this runs them as win32. Where a suite's check
 * depends on what the server reports, the row goes through the real enumerator from
 * what `serialport` reports on Windows, so a casing or naming mismatch shows up here
 * and not as a refused board. `serialport` is mocked so nothing opens a port.
 *
 * The native rows are written from `serialport_win.cpp`, which parses the upper-case
 * ids out of the device path. None of them is a capture from a real board.
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flashIdArgv, writeFlashArgv } from '../../src/adapters/espidf/argv.js';
import { loadConfig } from '../../src/core/config/load.js';
import { DashboardServer } from '../../src/core/dashboard/server.js';
import { silentLogger } from '../../src/core/logging.js';
import { buildOsInfo } from '../../src/core/os/platform.js';
import { isValidPortName, toCliPath } from '../../src/core/os/ports.js';
import { displayCommand } from '../../src/core/process/runner.js';
import { SerialPortEnumerator } from '../../src/core/serial/enumerator.js';
import { WindowsPnpProbe } from '../../src/core/serial/probes/windows-pnp.js';
import {
  createUnique,
  recordingStamp,
  safeFileStem,
} from '../../src/core/telemetry/recording-file.js';
import { FakeProcessRunner } from '../helpers/fake-runner.js';
import type { HilEnv } from '../hil/support.js';
import {
  boardGate,
  bridgeProblem,
  chooseProbe,
  commandNamesPort,
  DASHBOARD_URL,
  dashboardRequest,
  espImageSet,
  findBootApp0,
  findPort,
  identityProblem,
  mpyFirmwareGate,
  noSuchPort,
  readHilEnv,
  recordingName,
  reliesOnBridge,
  secondBoardGate,
  toolchainGap,
  UNO_BOARD,
  UNO_FQBN,
  XIAO_BOARD,
  XIAO_FQBN,
} from '../hil/support.js';
import type { ServerHarness } from '../integration/server-harness.js';

const native = vi.hoisted(() => ({ ports: [] as unknown[] }));
vi.mock('serialport', () => ({ SerialPort: { list: async () => native.ports } }));

const here = path.dirname(fileURLToPath(import.meta.url));
const hilDir = path.join(here, '..', 'hil');
const docFile = path.join(here, '..', '..', 'docs', 'development', 'windows-hardware-rerun.md');

const PROFILE = 'C:\\Users\\Jane Doe';
const LOCAL = `${PROFILE}\\AppData\\Local`;
const windows = buildOsInfo('win32', {
  homeDir: PROFILE,
  env: { LOCALAPPDATA: LOCAL, SystemRoot: 'C:\\Windows' },
});

function env(overrides: Partial<HilEnv> = {}): HilEnv {
  return { ...readHilEnv({}), ...overrides };
}

/** What `SerialPort.list()` returns for each board on Windows. */
const UNO_ROW = {
  path: 'COM5',
  manufacturer: 'Arduino LLC (www.arduino.cc)',
  serialNumber: '<SERIAL>',
  pnpId: 'USB\\VID_2341&PID_0043\\<SERIAL>',
  friendlyName: 'Arduino Uno (COM5)',
  vendorId: '2341',
  productId: '0043',
};
const XIAO_ROW = {
  path: 'COM12',
  manufacturer: 'Microsoft',
  serialNumber: 'A0:76:4E:00:00:00',
  pnpId: 'USB\\VID_303A&PID_1001&MI_00\\6&1D2E5B7D&0&0000',
  friendlyName: 'USB Serial Device (COM12)',
  vendorId: '303A',
  productId: '1001',
};
const CH340_ROW = {
  path: 'COM7',
  manufacturer: 'wch.cn',
  serialNumber: '5&1B2C3D4E&0&2',
  pnpId: 'USB\\VID_1A86&PID_7523\\5&1B2C3D4E&0&2',
  friendlyName: 'USB-SERIAL CH340 (COM7)',
  vendorId: '1A86',
  productId: '7523',
};

async function windowsPorts(...rows: unknown[]) {
  native.ports = rows;
  return new SerialPortEnumerator(silentLogger(), { os: windows, probe: null }).list();
}

describe('COM port spellings through the gates', () => {
  it.each(['COM5', 'com5', 'COM12', '\\\\.\\COM12', '\\\\.\\com12'])(
    '%s opens the gate and is a name the server accepts',
    (port) => {
      expect(boardGate(env({ port, fqbn: UNO_FQBN }), UNO_FQBN)).toBeUndefined();
      expect(isValidPortName(port)).toBe(true);
    },
  );

  it('carries every spelling through the environment unchanged', () => {
    const read = readHilEnv({
      EMBEDDED_MCP_HIL_PORT: '\\\\.\\COM12',
      EMBEDDED_MCP_HIL_PORT2: 'COM5',
    });
    expect(read).toMatchObject({ port: '\\\\.\\COM12', port2: 'COM5' });
  });

  it('treats the two spellings of one COM port as the same board', () => {
    const same = env({ port: 'COM12', port2: '\\\\.\\COM12', fqbn2: XIAO_FQBN });
    expect(secondBoardGate(same)).toContain('same device');
    const lower = env({ port: '\\\\.\\com12', port2: 'COM12', fqbn2: XIAO_FQBN });
    expect(secondBoardGate(lower)).toContain('same device');
  });

  it('keeps COM1 and COM12 apart, which a prefix comparison would not', () => {
    const two = env({ port: 'COM1', port2: 'COM12', fqbn2: XIAO_FQBN });
    expect(secondBoardGate(two)).toBeUndefined();
  });

  it('finds the row for any spelling, and a bridge under any spelling', () => {
    const rows = [{ path: 'COM12' }];
    expect(findPort(rows, '\\\\.\\COM12')).toBe(rows[0]);
    expect(findPort(rows, 'com12')).toBe(rows[0]);
    expect(findPort(rows, 'COM1')).toBeUndefined();
    const avr = [{ port: 'COM7', fqbn: 'arduino:avr:nano' }];
    expect(bridgeProblem(avr, '\\\\.\\COM7')).toBeUndefined();
  });

  it('reads what a `set` line leaves behind in cmd.exe', () => {
    const read = readHilEnv({
      EMBEDDED_MCP_HIL_PORT: 'COM5 ',
      EMBEDDED_MCP_HIL_FQBN: 'arduino:avr:uno ',
      EMBEDDED_MCP_HIL_MPY_FIRMWARE: `"${PROFILE}\\Downloads\\ESP32_GENERIC_C3.bin"`,
      EMBEDDED_MCP_HIL_BOOT_APP0: ` "${PROFILE}\\boot_app0.bin" `,
    });
    expect(boardGate(read, UNO_FQBN)).toBeUndefined();
    expect(read.port).toBe('COM5');
    expect(read.bootApp0).toBe(`${PROFILE}\\boot_app0.bin`);
    expect(mpyFirmwareGate(read)).toBeUndefined();
  });

  it('asks about a port no board has, in a form the server accepts', async () => {
    expect(noSuchPort(windows)).toBe('COM250');
    expect(isValidPortName(noSuchPort(windows))).toBe(true);
    expect(noSuchPort(buildOsInfo('darwin'))).toMatch(/^\/dev\//);

    const asked: Array<Record<string, unknown>> = [];
    const server = {
      call: async (_: string, args: Record<string, unknown>) => {
        asked.push(args);
        return { ok: false, text: '', error: { code: 'TOOLCHAIN_NOT_FOUND', message: '' } };
      },
    } as unknown as ServerHarness;
    expect(await toolchainGap(server, 'mpremote', windows)).toContain('mpremote');
    expect(asked).toEqual([{ port: 'COM250' }]);
  });
});

describe('the board identity from what Windows reports', () => {
  it('accepts a genuine UNO whatever Windows calls it', async () => {
    for (const friendlyName of ['Arduino Uno (COM5)', 'USB Serial Device (COM5)']) {
      const ports = await windowsPorts({ ...UNO_ROW, friendlyName });
      expect(identityProblem(ports, 'COM5', UNO_BOARD)).toBeUndefined();
      expect(identityProblem(ports, '\\\\.\\COM5', UNO_BOARD)).toBeUndefined();
      expect(reliesOnBridge(findPort(ports, 'COM5'), UNO_BOARD)).toBe(false);
    }
  });

  it('accepts a XIAO from the upper-case id Windows gives, with what step 1 expects', async () => {
    const ports = await windowsPorts(XIAO_ROW);
    expect(identityProblem(ports, '\\\\.\\COM12', XIAO_BOARD)).toBeUndefined();
    const row = findPort(ports, 'COM12');
    expect(`${row?.vendorId}:${row?.productId}`).toBe('303a:1001');
    expect(row?.chip).toBeTruthy();
    expect(row?.friendlyName).toBeTruthy();
  });

  it('never takes a friendly name as proof of the board', async () => {
    const ports = await windowsPorts({ ...XIAO_ROW, friendlyName: 'Arduino Uno (COM12)' });
    expect(identityProblem(ports, 'COM12', UNO_BOARD)).toContain('303a:1001');
  });

  it('refuses a named port with no USB ids, such as a motherboard COM1', async () => {
    const ports = await windowsPorts({ path: 'COM1', friendlyName: 'Communications Port (COM1)' });
    expect(identityProblem(ports, 'COM1', UNO_BOARD)).toBeDefined();
  });

  it('sends a CH340 clone to arduino-cli, from the upper-case id Windows gives', async () => {
    const ports = await windowsPorts(CH340_ROW);
    expect(identityProblem(ports, 'COM7', UNO_BOARD)).toBeUndefined();
    expect(reliesOnBridge(findPort(ports, 'COM7'), UNO_BOARD)).toBe(true);
  });

  it('agrees with the PnP probe on a real device path', async () => {
    const stdout = await fs.readFile(
      path.join(here, '..', 'fixtures', 'os', 'win32', 'pnp-cp210x-healthy.json'),
      'utf8',
    );
    const runner = new FakeProcessRunner().on('powershell.exe').reply({ stdout });
    const logger = silentLogger();
    const probe = new WindowsPnpProbe({ os: windows, runner, logger });
    native.ports = [{ path: 'COM5', vendorId: '10C4', productId: 'EA60' }];
    const ports = await new SerialPortEnumerator(logger, { os: windows, probe }).list();
    expect(identityProblem(ports, 'COM5', UNO_BOARD)).toBeUndefined();
    expect(reliesOnBridge(findPort(ports, 'COM5'), UNO_BOARD)).toBe(true);
    expect(identityProblem(ports, 'COM5', XIAO_BOARD)).toContain('10c4:ea60');
  });
});

describe('tying a probe to a port on Windows', () => {
  const selector = '303a:1001-00:A0:76:4E:00:00:00';

  it('ignores the serial Windows makes up, so a sole probe is still found', () => {
    expect(chooseProbe([selector], '6&1D2E5B7D&0&0000')).toEqual({ selector });
  });

  it('still refuses to pick between two probes on that serial', () => {
    const other = '303a:1001-00:A0:76:4E:11:22:33';
    expect(chooseProbe([selector, other], '6&1D2E5B7D&0&0000')).toHaveProperty('why');
  });

  it('matches the upper-case serial in the registry', () => {
    expect(chooseProbe([selector], 'A0:76:4E:00:00:00')).toEqual({ selector });
  });
});

describe('what esp_chip_info reports for a port', () => {
  const report = (port: string) =>
    displayCommand(
      'C:\\Program Files\\esptool\\esptool.exe',
      flashIdArgv('v5', { port: toCliPath(port) }),
    );

  it.each(['COM12', 'com12', '\\\\.\\COM12'])('names %s', (port) => {
    expect(commandNamesPort(report(port), port)).toBe(true);
  });

  it('does not pass on another port, or on a longer number', () => {
    expect(commandNamesPort(report('COM12'), 'COM1')).toBe(false);
    expect(commandNamesPort(report('COM1'), 'COM12')).toBe(false);
  });
});

describe('boot_app0.bin under %LOCALAPPDATA%\\Arduino15', () => {
  const core = `${LOCAL}\\Arduino15\\packages\\esp32\\hardware\\esp32`;
  const binIn = (version: string) => `${core}\\${version}\\tools\\partitions\\boot_app0.bin`;

  /** A Windows tree, held in memory because this may run on another system. */
  const tree = (versions: Record<string, boolean>) => ({
    list: (dir: string) => {
      if (dir !== core) throw new Error(`ENOENT ${dir}`);
      return Object.keys(versions);
    },
    isFile: (file: string) => Object.keys(versions).some((v) => versions[v] && file === binIn(v)),
  });

  it('finds it in the folder arduino-cli uses, through a profile with a space', () => {
    expect(findBootApp0(env(), windows, tree({ '3.3.3': true }))).toBe(binIn('3.3.3'));
  });

  it('takes the newest core by number, past a folder with no image', () => {
    const versions = tree({ '3.3.9': true, '3.3.10': true, '3.3.11': false, 'desktop.ini': false });
    expect(findBootApp0(env(), windows, versions)).toBe(binIn('3.3.10'));
  });

  it('falls back to the profile when LOCALAPPDATA is not set', () => {
    const bare = buildOsInfo('win32', { homeDir: PROFILE, env: {} });
    expect(findBootApp0(env(), bare, tree({ '3.3.3': true }))).toBe(binIn('3.3.3'));
  });

  it('honours arduino-cli redirecting its data folder', () => {
    const moved = buildOsInfo('win32', {
      homeDir: PROFILE,
      env: { LOCALAPPDATA: LOCAL, ARDUINO_DIRECTORIES_DATA: 'D:\\Arduino Data' },
    });
    const file = 'D:\\Arduino Data\\packages\\esp32\\hardware\\esp32\\3.3.3\\tools\\partitions';
    const disk = {
      list: (dir: string) => {
        if (dir.startsWith('D:\\')) return ['3.3.3'];
        throw new Error('ENOENT');
      },
      isFile: (candidate: string) => candidate === `${file}\\boot_app0.bin`,
    };
    expect(findBootApp0(env(), moved, disk)).toBe(`${file}\\boot_app0.bin`);
  });

  it('never returns a Unix path for a Windows machine', () => {
    expect(findBootApp0(env(), windows, tree({}))).toBeUndefined();
  });
});

describe('a bench folder on Windows', () => {
  const bench = `${LOCAL}\\Temp\\embedded-mcp itest-a1B2c3`;
  const build = `${LOCAL}\\arduino\\sketches\\0123ABCD`;
  const boot = `${LOCAL}\\Arduino15\\packages\\esp32\\hardware\\esp32\\3.3.3\\tools\\partitions\\boot_app0.bin`;
  const { built, inRoot } = espImageSet(
    build,
    'AnalogTelemetry',
    boot,
    `${bench}\\images`,
    path.win32,
  );

  it('keeps the four offsets, with the spaces in the paths', () => {
    expect(built.map((i) => i.offset)).toEqual(['0x0', '0x8000', '0xe000', '0x10000']);
    expect(built[0]?.path).toBe(`${build}\\AnalogTelemetry.ino.bootloader.bin`);
    expect(built[2]?.path).toBe(boot);
  });

  it('copies each image under the project root, by file name', () => {
    expect(inRoot.map((i) => path.win32.relative(bench, i.path))).toEqual([
      'images\\AnalogTelemetry.ino.bootloader.bin',
      'images\\AnalogTelemetry.ino.partitions.bin',
      'images\\boot_app0.bin',
      'images\\AnalogTelemetry.ino.bin',
    ]);
  });

  it('passes each path to esptool whole, spaces and all', () => {
    const images = inRoot.map((i) => ({ offset: Number(i.offset), file: i.path }));
    const argv = writeFlashArgv('v5', { port: 'COM12' }, images);
    for (const image of inRoot) expect(argv).toContain(image.path);
  });

  it('keeps a root with a space and a drive colon as one root', async () => {
    const host = buildOsInfo('win32', {
      homeDir: PROFILE,
      env: { EMBEDDED_MCP_PROJECT_ROOTS: bench, LOCALAPPDATA: LOCAL },
    });
    expect((await loadConfig(host)).config.projectRoots).toEqual([bench]);
  });
});

describe('a recording on NTFS', () => {
  const STAMP = recordingStamp(Date.UTC(2026, 10, 1, 4, 5, 6, 789));
  const DEVICE_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

  /** The rules Windows applies to one file name. */
  function ntfsProblem(name: string): string | undefined {
    if (/[<>:"/\\|?*\p{Cc}]/u.test(name)) return 'a forbidden character';
    if (/[. ]$/.test(name)) return 'a trailing dot or space';
    if (DEVICE_NAMES.test(name.split('.')[0] ?? '')) return 'a device name';
    return undefined;
  }

  it('recognises what Windows refuses, so a pass below means something', () => {
    expect(ntfsProblem('a:b.csv')).toBeDefined();
    expect(ntfsProblem('name.')).toBeDefined();
    expect(ntfsProblem('COM5.csv')).toBeDefined();
    expect(ntfsProblem('NUL')).toBeDefined();
  });

  it('stamps without colons or a fraction', () => {
    expect(STAMP).toBe('20261101T040506Z');
  });

  it.each(['hil-run', 'first', 'second'])('accepts the name made for the label %s', (label) => {
    const name = `${safeFileStem(label, 'session-1')}-${STAMP}.csv`;
    expect(name).toMatch(recordingName(label));
    expect(ntfsProblem(name)).toBeUndefined();
  });

  it.each([
    ['COM5', 'COM5'],
    ['\\\\.\\COM12', '____COM12'],
    ['CON', 'CON'],
    ['a:b', 'a_b'],
  ])('keeps the label %s legal once it has a stamp', (label, stem) => {
    const name = `${safeFileStem(label, 'session-1')}-${STAMP}.csv`;
    expect(name).toBe(`${stem}-${STAMP}.csv`);
    expect(ntfsProblem(name)).toBeUndefined();
  });

  it('refuses a name the server does not make', () => {
    expect(`hil-run-2026-11-01T04:05:06Z.csv`).not.toMatch(recordingName('hil-run'));
    expect(`first-${STAMP}.csv`).not.toMatch(recordingName('second'));
  });

  describe('with a name already taken', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hil windows '));
    });

    afterEach(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    it('takes a numbered name that the suite still recognises', async () => {
      const stem = `hil-run-${STAMP}`;
      const first = await createUnique(dir, stem, '.csv', [dir]);
      const second = await createUnique(dir, stem, '.csv', [dir]);
      await Promise.all([first.handle.close(), second.handle.close()]);
      expect(path.basename(second.path)).toBe(`${stem}-2.csv`);
      expect(path.basename(second.path)).toMatch(recordingName('hil-run'));
      expect(ntfsProblem(path.basename(second.path))).toBeUndefined();
    });
  });
});

describe('the dashboard, over 127.0.0.1 only', () => {
  it('takes only a numeric loopback address for its URL', () => {
    expect(DASHBOARD_URL.exec('http://127.0.0.1:5173/abc123/s/session-1/')).not.toBeNull();
    expect(DASHBOARD_URL.exec('http://localhost:5173/abc123/s/session-1/')).toBeNull();
    expect(DASHBOARD_URL.exec('http://[::1]:5173/abc123/s/session-1/')).toBeNull();
    expect(DASHBOARD_URL.exec('http://192.168.1.2:5173/abc123/s/session-1/')).toBeNull();
  });

  it("passes the real server's Host check with 127.0.0.1, as step 8 does", async () => {
    const server = new DashboardServer({
      logger: silentLogger(),
      source: {
        read: (sessionId) => ({
          sessionId,
          cursor: 0,
          channels: ['a0'],
          samples: [],
          dropped: 0,
          parser: 'labelled',
          state: 'open',
          lines: [],
        }),
        subscribe: () => () => undefined,
        touch: () => undefined,
      },
    });
    try {
      const link = await server.start('session-1');
      const [, portText = '', token = '', id = ''] = DASHBOARD_URL.exec(link.url) ?? [];
      const port = Number(portText);
      const page = `/${token}/s/${id}/`;
      expect((await dashboardRequest(port, `${page}snapshot`)).status).toBe(200);
      const wrong = `/${'0'.repeat(token.length)}/s/${id}/snapshot`;
      expect((await dashboardRequest(port, wrong)).status).toBe(404);
      expect((await dashboardRequest(port, `${page}snapshot`, 'evil.example')).status).toBe(403);
    } finally {
      await server.stop();
    }
  });
});

describe('the suites hold no host assumption', () => {
  const sources = ['support.ts', 'telemetry.hil.ts', 'uno-r3.hil.ts', 'xiao-c3.hil.ts']
    .concat(['xiao-c3-adapters.hil.ts', 'arduino-serial-echo.hil.ts'])
    .map((name) => [name, readFileSync(path.join(hilDir, name), 'utf8')] as const);
  const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');

  it.each(sources)('%s asks the host through OsInfo, not the process', (_, source) => {
    expect(code(source)).not.toMatch(/process\.platform|os\.homedir|node:os/);
  });

  it.each(sources)('%s never reaches the dashboard by name', (_, source) => {
    expect(code(source)).not.toMatch(/localhost/);
  });

  it.each(sources)('%s never compares a port as text', (_, source) => {
    expect(code(source)).not.toMatch(/toContain\(env\.port|toBe\(env\.port|=== env\.port/);
    expect(code(source)).not.toMatch(/new RegExp\([^)]*(env\.port|PORT)/);
  });
});

describe('the Windows rerun guide', () => {
  const doc = readFileSync(docFile, 'utf8');
  const blocks = [...doc.matchAll(/```bat\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');
  const runOf = (suite: string) => {
    const block = blocks.find((b) => b.includes(`npm run test:hil -- test/hil/${suite}`));
    expect(block, `no command for ${suite}`).toBeDefined();
    const settings: Array<[string, string]> = [
      ...(block ?? '').matchAll(/^set "(\w+)=(.*)"$/gm),
    ].map((m) => [m[1] ?? '', m[2] ?? '']);
    return Object.fromEntries(settings);
  };
  const stepsIn = (suite: string) => {
    const source = readFileSync(path.join(hilDir, suite), 'utf8');
    return Math.max(...[...source.matchAll(/^\s*'?(?:it\(')?(\d+)\. /gm)].map((m) => Number(m[1])));
  };

  it('only ever uses the form of `set` that stores the value exactly', () => {
    const lines = blocks.flatMap((b) => b.split('\n')).filter((l) => /^set\b/i.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(/^set "\w+=[^"]*"$/);
  });

  it.each([
    ['uno-r3.hil.ts', UNO_FQBN],
    ['xiao-c3.hil.ts', XIAO_FQBN],
    ['xiao-c3-adapters.hil.ts', XIAO_FQBN],
    ['telemetry.hil.ts', UNO_FQBN],
  ])('gives %s settings that open its gate', (suite, fqbn) => {
    const settings = runOf(suite);
    expect(settings.EMBEDDED_MCP_HIL).toBe('1');
    expect(boardGate(readHilEnv(settings), fqbn)).toBeUndefined();
  });

  it('names a second board wherever a suite has steps for one', () => {
    for (const suite of ['uno-r3.hil.ts', 'telemetry.hil.ts']) {
      expect(secondBoardGate(readHilEnv(runOf(suite)))).toBeUndefined();
    }
    expect(mpyFirmwareGate(readHilEnv(runOf('xiao-c3-adapters.hil.ts')))).toBeUndefined();
  });

  it.each(['uno-r3.hil.ts', 'xiao-c3.hil.ts', 'xiao-c3-adapters.hil.ts', 'telemetry.hil.ts'])(
    'counts the steps of %s',
    (suite) => {
      expect(doc).toContain(`\`${suite}\`, ${stepsIn(suite)} steps`);
    },
  );

  it('clears every variable the suites read', () => {
    const clear = blocks.find((b) => b.includes('set "EMBEDDED_MCP_HIL="'));
    for (const name of ['', '_PORT', '_FQBN', '_PORT2', '_FQBN2', '_MPY_FIRMWARE', '_BOOT_APP0']) {
      expect(clear).toContain(`set "EMBEDDED_MCP_HIL${name}="`);
    }
  });

  it('restores through the same esptool command the suite uses', () => {
    const image = (name: string) => `"%RESTORE%\\${name}"`;
    const argv = writeFlashArgv(
      'v5',
      { chip: 'esp32c3', port: 'COM12', before: 'usb-reset', noStub: true },
      [
        { offset: 0, file: image('AnalogTelemetry.ino.bootloader.bin') },
        { offset: 0x8000, file: image('AnalogTelemetry.ino.partitions.bin') },
        { offset: 0xe000, file: image('boot_app0.bin') },
        { offset: 0x10000, file: image('AnalogTelemetry.ino.bin') },
      ],
    );
    expect(doc).toContain(`"%ESPTOOL%" ${argv.join(' ')}`);
  });
});
