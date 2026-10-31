/**
 * Discovery of tools installed under `<root>/<version>/...`, and the Windows
 * rule that only PATHEXT extensions are runnable.
 *
 * Expansion is exercised against a fake directory tree with a `win32` OsInfo,
 * so the Windows layouts recorded on a real machine (Arduino15, ESP-IDF,
 * STM32CubeIDE) are checked from any host. The locator tests use a real
 * temporary tree with the host's own OsInfo, because they stat real files.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { silentLogger } from '../../../../src/core/logging.js';
import type { OsInfo } from '../../../../src/core/os/platform.js';
import { buildOsInfo, currentOsInfo } from '../../../../src/core/os/platform.js';
import { ESPTOOL, OPENOCD } from '../../../../src/core/toolchain/candidates.js';
import {
  arduinoDataDirs,
  espIdfPythonEnvDirs,
  espIdfToolsDirs,
  venvScriptsDir,
} from '../../../../src/core/toolchain/install-roots.js';
import type { ToolSpec } from '../../../../src/core/toolchain/locator.js';
import {
  hasRunnableWindowsExtension,
  ToolchainLocator,
} from '../../../../src/core/toolchain/locator.js';
import type { DirEntry, ListDir } from '../../../../src/core/toolchain/versioned.js';
import {
  compareVersionDesc,
  expandVersionedLocation,
  isVersionDirName,
  versionDir,
} from '../../../../src/core/toolchain/versioned.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';

const windowsHost = process.platform === 'win32';
const PATHEXT = '.COM;.EXE;.BAT;.CMD';

const dir = (name: string): DirEntry => ({
  name,
  isDirectory: () => true,
  isSymbolicLink: () => false,
});
const file = (name: string): DirEntry => ({
  name,
  isDirectory: () => false,
  isSymbolicLink: () => false,
});

/** A read-only directory tree; unknown paths fail the way `readdir` does. */
function fakeTree(tree: Record<string, DirEntry[]>): ListDir {
  return async (p) => {
    const entries = tree[p];
    if (entries) return entries;
    throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${p}'`), {
      code: 'ENOENT',
    });
  };
}

const win = (env: NodeJS.ProcessEnv = {}): OsInfo =>
  buildOsInfo('win32', { homeDir: 'C:\\Users\\dev', env: { PATHEXT, ...env } });

const ESPTOOL_ROOT =
  'C:\\Users\\dev\\AppData\\Local\\Arduino15\\packages\\esp32\\tools\\esptool_py';

describe('isVersionDirName', () => {
  it('accepts the version directory names real installers create', () => {
    expect(isVersionDirName('5.0.0')).toBe(true);
    expect(isVersionDirName('v0.12.0-esp32-20250422')).toBe(true);
    expect(isVersionDirName('0.12.0-arduino1-static')).toBe(true);
    expect(isVersionDirName('STM32CubeIDE_1.19.0', 'STM32CubeIDE_')).toBe(true);
    expect(isVersionDirName('idf5.3_py3.11_env', 'idf')).toBe(true);
  });

  it('rejects names that merely start with a digit or lack the prefix', () => {
    expect(isVersionDirName('32bit')).toBe(false);
    expect(isVersionDirName('tmp')).toBe(false);
    expect(isVersionDirName('.DS_Store')).toBe(false);
    expect(isVersionDirName('STM32CubeMX', 'STM32CubeIDE_')).toBe(false);
    expect(isVersionDirName('5.0.0', 'STM32CubeIDE_')).toBe(false);
  });
});

describe('compareVersionDesc', () => {
  it('compares numerically, so 4.10 sorts above 4.9', () => {
    expect(['4.9.0', '4.10.1', '5.0.0'].sort(compareVersionDesc)).toEqual([
      '5.0.0',
      '4.10.1',
      '4.9.0',
    ]);
  });
});

describe('expandVersionedLocation', () => {
  it('lists the newest version first', async () => {
    const listDir = fakeTree({ [ESPTOOL_ROOT]: [dir('4.9.0'), dir('5.0.0'), dir('4.10.1')] });
    const { candidates } = await expandVersionedLocation(
      { root: ESPTOOL_ROOT, binaryNames: ['esptool.exe'] },
      win(),
      listDir,
    );
    expect(candidates).toEqual([
      `${ESPTOOL_ROOT}\\5.0.0\\esptool.exe`,
      `${ESPTOOL_ROOT}\\4.10.1\\esptool.exe`,
      `${ESPTOOL_ROOT}\\4.9.0\\esptool.exe`,
    ]);
  });

  it('ignores directories that are not versions, and files named like versions', async () => {
    const listDir = fakeTree({
      [ESPTOOL_ROOT]: [dir('staging'), dir('5.0.0'), file('6.0.0'), file('README.md')],
    });
    const { candidates, scans } = await expandVersionedLocation(
      { root: ESPTOOL_ROOT, binaryNames: ['esptool.exe'] },
      win(),
      listDir,
    );
    expect(candidates).toEqual([`${ESPTOOL_ROOT}\\5.0.0\\esptool.exe`]);
    expect(scans[0]?.ignored).toEqual(['staging', '6.0.0', 'README.md']);
  });

  it('treats a missing root as an ordinary miss, not an error', async () => {
    const result = await expandVersionedLocation(
      { root: 'C:\\nowhere', binaryNames: ['x.exe'] },
      win(),
      fakeTree({}),
    );
    expect(result.candidates).toEqual([]);
    expect(result.scans).toEqual([
      { root: 'C:\\nowhere', outcome: 'missing', versions: [], ignored: [] },
    ]);
  });

  it('reports an unreadable root with the reason, so the doctor can name it', async () => {
    const denied: ListDir = async () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    };
    const { scans } = await expandVersionedLocation(
      { root: 'C:\\locked', binaryNames: ['x.exe'] },
      win(),
      denied,
    );
    expect(scans[0]).toMatchObject({ outcome: 'unreadable', detail: 'EACCES' });
  });

  it('records a root that exists but holds no versions', async () => {
    const { scans } = await expandVersionedLocation(
      { root: ESPTOOL_ROOT, binaryNames: ['esptool.exe'] },
      win(),
      fakeTree({ [ESPTOOL_ROOT]: [dir('tmp')] }),
    );
    expect(scans[0]).toMatchObject({ outcome: 'no-versions', versions: [], ignored: ['tmp'] });
  });

  it('joins with the target platform separator, whatever the host', async () => {
    const { candidates } = await expandVersionedLocation(
      { root: 'C:\\tools\\openocd', subdir: ['bin'], binaryNames: ['openocd.exe'] },
      win(),
      fakeTree({ 'C:\\tools\\openocd': [dir('v0.12.0-esp32-20250422')] }),
    );
    expect(candidates).toEqual(['C:\\tools\\openocd\\v0.12.0-esp32-20250422\\bin\\openocd.exe']);
  });

  it('expands a second versioned level, newest outer then newest inner', async () => {
    // STM32CubeIDE: the IDE and the plugin directory are both versioned, and the
    // plugin's .jar sibling shares most of the plugin directory's name.
    const plugin = 'com.st.stm32cube.ide.mcu.externaltools.openocd.win32_';
    const plugins = (ide: string) => `C:\\ST\\${ide}\\STM32CubeIDE\\plugins`;
    const listDir = fakeTree({
      'C:\\ST': [dir('STM32CubeIDE_1.18.1'), dir('STM32CubeIDE_1.19.0'), dir('STM32CubeMX')],
      [plugins('STM32CubeIDE_1.19.0')]: [
        dir(`${plugin}2.4.200.202505051030`),
        dir(`${plugin}2.4.100.202501010000`),
        file('com.st.stm32cube.ide.mcu.externaltools.openocd_2.2.0.202409170845.jar'),
      ],
      [plugins('STM32CubeIDE_1.18.1')]: [dir(`${plugin}2.3.0.202409170845`)],
    });

    const { candidates, scans } = await expandVersionedLocation(
      {
        root: 'C:\\ST',
        prefix: 'STM32CubeIDE_',
        subdir: ['STM32CubeIDE', 'plugins', versionDir(plugin), 'tools', 'bin'],
        binaryNames: ['openocd.exe'],
      },
      win(),
      listDir,
    );

    const bin = (ide: string, version: string) =>
      `${plugins(ide)}\\${plugin}${version}\\tools\\bin\\openocd.exe`;
    expect(candidates).toEqual([
      bin('STM32CubeIDE_1.19.0', '2.4.200.202505051030'),
      bin('STM32CubeIDE_1.19.0', '2.4.100.202501010000'),
      bin('STM32CubeIDE_1.18.1', '2.3.0.202409170845'),
    ]);
    expect(scans.map((s) => s.root)).toEqual([
      'C:\\ST',
      plugins('STM32CubeIDE_1.19.0'),
      plugins('STM32CubeIDE_1.18.1'),
    ]);
    expect(scans[0]?.ignored).toEqual(['STM32CubeMX']);
  });
});

describe('install roots', () => {
  it('derives the Arduino data directory per platform', () => {
    expect(arduinoDataDirs(win())).toEqual(['C:\\Users\\dev\\AppData\\Local\\Arduino15']);
    expect(arduinoDataDirs(win({ LOCALAPPDATA: 'D:\\Local' }))).toEqual(['D:\\Local\\Arduino15']);
    expect(arduinoDataDirs(buildOsInfo('darwin', { homeDir: '/Users/dev' }))).toEqual([
      '/Users/dev/Library/Arduino15',
    ]);
    expect(arduinoDataDirs(buildOsInfo('linux', { homeDir: '/home/dev' }))).toEqual([
      '/home/dev/.arduino15',
      '/home/dev/snap/arduino-cli/current/.arduino15',
      '/home/dev/snap/arduino/current/.arduino15',
    ]);
  });

  it("searches arduino-cli's relocated data directory first, then the default", () => {
    expect(arduinoDataDirs(win({ ARDUINO_DIRECTORIES_DATA: 'D:\\arduino' }))).toEqual([
      'D:\\arduino',
      'C:\\Users\\dev\\AppData\\Local\\Arduino15',
    ]);
  });

  it('covers both ESP-IDF installer layouts without duplicates', () => {
    // EIM points IDF_TOOLS_PATH at the tools directory; idf_tools.py at its parent.
    expect(espIdfToolsDirs(win({ IDF_TOOLS_PATH: 'C:\\Espressif\\tools' }))).toEqual([
      'C:\\Espressif\\tools',
      'C:\\Espressif\\tools\\tools',
      'C:\\Users\\dev\\.espressif\\tools',
    ]);
    expect(espIdfToolsDirs(buildOsInfo('darwin', { homeDir: '/Users/dev' }))).toEqual([
      '/Users/dev/.espressif/tools',
    ]);
    expect(espIdfPythonEnvDirs(win())).toEqual([
      'C:\\Espressif\\python_env',
      'C:\\Users\\dev\\.espressif\\python_env',
    ]);
  });

  it('names the venv scripts directory the way each platform does', () => {
    expect(venvScriptsDir(win())).toBe('Scripts');
    expect(venvScriptsDir(buildOsInfo('linux'))).toBe('bin');
  });
});

describe('esptool and openocd specs', () => {
  /** The relevant part of the Windows machine the bug was found on. */
  const realMachine = fakeTree({
    [ESPTOOL_ROOT]: [dir('5.0.0')],
    'C:\\Espressif\\tools\\python': [dir('v5.5.5'), file('python.exe'), dir('Lib')],
    'C:\\Espressif\\tools\\openocd-esp32': [dir('v0.12.0-esp32-20260424')],
    'C:\\Users\\dev\\AppData\\Local\\Arduino15\\packages\\esp32\\tools\\openocd-esp32': [
      dir('v0.12.0-esp32-20250422'),
    ],
  });

  async function expandAll(spec: ToolSpec, osInfo: OsInfo, listDir: ListDir) {
    const out: string[] = [];
    for (const location of spec.versionedCandidates?.(osInfo) ?? []) {
      out.push(...(await expandVersionedLocation(location, osInfo, listDir)).candidates);
    }
    return out;
  }

  it("finds the Arduino ESP32 core's bundled esptool 5 before ESP-IDF's", async () => {
    expect(await expandAll(ESPTOOL, win(), realMachine)).toEqual([
      `${ESPTOOL_ROOT}\\5.0.0\\esptool.exe`,
      'C:\\Espressif\\tools\\python\\v5.5.5\\venv\\Scripts\\esptool.exe',
    ]);
  });

  it('tries both esptool spellings outside Windows', async () => {
    const mac = buildOsInfo('darwin', { homeDir: '/Users/dev' });
    const root = '/Users/dev/Library/Arduino15/packages/esp32/tools/esptool_py';
    const found = await expandAll(ESPTOOL, mac, fakeTree({ [root]: [dir('4.5.1')] }));
    expect(found).toEqual([`${root}/4.5.1/esptool`, `${root}/4.5.1/esptool.py`]);
  });

  it('finds the openocd builds bundled by ESP-IDF and the Arduino ESP32 core', async () => {
    expect(await expandAll(OPENOCD, win(), realMachine)).toEqual([
      'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20260424\\openocd-esp32\\bin\\openocd.exe',
      'C:\\Users\\dev\\AppData\\Local\\Arduino15\\packages\\esp32\\tools\\openocd-esp32\\v0.12.0-esp32-20250422\\bin\\openocd.exe',
    ]);
  });

  it("finds ST's openocd inside the newest STM32CubeIDE on Windows", async () => {
    const plugin = 'com.st.stm32cube.ide.mcu.externaltools.openocd.win32_2.4.200.202505051030';
    const plugins = 'C:\\ST\\STM32CubeIDE_1.19.0\\STM32CubeIDE\\plugins';
    const found = await expandAll(
      OPENOCD,
      win(),
      fakeTree({ 'C:\\ST': [dir('STM32CubeIDE_1.19.0')], [plugins]: [dir(plugin)] }),
    );
    expect(found).toEqual([`${plugins}\\${plugin}\\tools\\bin\\openocd.exe`]);
  });

  it('parses the version esptool 5 and 4 actually print', () => {
    // Recorded from `esptool.exe version` on Windows 11: Arduino ESP32 core
    // 3.3.0's bundled 5.0.0, and ESP-IDF 5.5.5's venv copy.
    expect(ESPTOOL.parseVersion('esptool v5.0.0\n5.0.0\n', '')).toBe('5.0.0');
    expect(ESPTOOL.parseVersion('esptool.py v4.12.0\n4.12.0\n', '')).toBe('4.12.0');
  });

  it('parses the version banners of the Espressif and ST openocd forks', () => {
    // Recorded from `openocd.exe --version` on Windows 11.
    expect(
      OPENOCD.parseVersion('', 'Open On-Chip Debugger v0.12.0-esp32-20250422 (2025-04-22-13:02)'),
    ).toBe('0.12.0-esp32-20250422');
    expect(
      OPENOCD.parseVersion(
        '',
        'Open On-Chip Debugger 0.12.0+dev-00623-g0ba753ca7 (2025-04-30-14:17) [https://github.com/STMicroelectronics/OpenOCD]',
      ),
    ).toBe('0.12.0+dev-00623-g0ba753ca7');
  });
});

describe('locator with versioned locations', () => {
  const binary = windowsHost ? 'tool.exe' : 'tool';
  let tmp: string;
  let root: string;
  let emptyPath: string;

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-versioned-'));
    root = path.join(tmp, 'tools', 'tool');
    emptyPath = path.join(tmp, 'empty');
    await fs.mkdir(emptyPath, { recursive: true });
    for (const version of ['1.2.0', '1.10.0']) {
      const bin = path.join(root, version, 'bin');
      await fs.mkdir(bin, { recursive: true });
      await fs.writeFile(path.join(bin, binary), '#!/bin/sh\necho ok\n');
      await fs.chmod(path.join(bin, binary), 0o755);
    }
    await fs.mkdir(path.join(root, 'notes'));
  });

  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const spec = (overrides: Partial<ToolSpec> = {}): ToolSpec => ({
    id: 'tool',
    binaryNames: ['tool'],
    candidates: () => [],
    versionedCandidates: () => [{ root, subdir: ['bin'], binaryNames: [binary] }],
    versionArgs: ['--version'],
    parseVersion: (stdout) => /(\d+\.\d+\.\d+)/.exec(stdout)?.[1],
    ...overrides,
  });

  const locatorWith = (runner: FakeProcessRunner) =>
    new ToolchainLocator({
      os: currentOsInfo({ PATH: emptyPath, PATHEXT }),
      runner,
      logger: silentLogger(),
    });

  it('picks the newest version, not the first listed or the lexically largest', async () => {
    const runner = new FakeProcessRunner().on('1.10.0').reply({ stdout: 'tool 1.10.0' });
    const trace = await locatorWith(runner).explain(spec());
    expect(trace.found?.path).toBe(path.join(root, '1.10.0', 'bin', binary));
    expect(trace.found?.version).toBe('1.10.0');
    expect(trace.found?.source).toBe('well-known');
  });

  it('falls back to an older version when the newest fails its version probe', async () => {
    // Accepting a path only after a clean probe is what keeps a half-deleted
    // newer install from shadowing a working older one.
    const runner = new FakeProcessRunner()
      .on('1.10.0')
      .reply({ code: 1, stderr: 'missing DLL' })
      .on('1.2.0')
      .reply({ stdout: 'tool 1.2.0' });
    const trace = await locatorWith(runner).explain(spec());
    expect(trace.found?.version).toBe('1.2.0');
    expect(trace.attempts.find((a) => a.path.includes('1.10.0'))?.outcome).toBe(
      'version-probe-failed',
    );
  });

  it('records every directory it listed, so a miss can be explained', async () => {
    const missing = path.join(tmp, 'not-installed');
    const runner = new FakeProcessRunner().default({ code: 1, stderr: 'broken' });
    const trace = await locatorWith(runner).explain(
      spec({
        versionedCandidates: () => [
          { root: missing, binaryNames: [binary] },
          { root, subdir: ['bin'], binaryNames: [binary] },
        ],
      }),
    );
    expect(trace.found).toBeUndefined();
    expect(trace.directories).toEqual([
      { root: missing, outcome: 'missing', versions: [], ignored: [] },
      { root, outcome: 'ok', versions: ['1.10.0', '1.2.0'], ignored: ['notes'] },
    ]);
    expect(trace.attempts.map((a) => a.path)).toContain(path.join(root, '1.2.0', 'bin', binary));
  });

  it('does not list versioned roots when an earlier candidate already succeeded', async () => {
    const direct = path.join(root, '1.2.0', 'bin', binary);
    const runner = new FakeProcessRunner().on('tool').reply({ stdout: 'tool 1.2.0' });
    const trace = await locatorWith(runner).explain(spec({ candidates: () => [direct] }));
    expect(trace.found?.path).toBe(direct);
    expect(trace.directories).toBeUndefined();
  });
});

describe('Windows runs only PATHEXT extensions', () => {
  it('matches extensions case-insensitively and rejects extensionless files', () => {
    const osInfo = win();
    expect(hasRunnableWindowsExtension('C:\\npm\\tool.cmd', osInfo)).toBe(true);
    expect(hasRunnableWindowsExtension('C:\\bin\\tool.EXE', osInfo)).toBe(true);
    expect(hasRunnableWindowsExtension('C:\\npm\\tool', osInfo)).toBe(false);
    expect(hasRunnableWindowsExtension('C:\\npm\\tool.ps1', osInfo)).toBe(false);
    expect(hasRunnableWindowsExtension('C:\\py\\esptool.py', win({ PATHEXT: '.EXE;.PY' }))).toBe(
      true,
    );
  });

  let tmp: string;
  let shim: string;
  let cmd: string;

  beforeAll(async () => {
    // npm writes an extensionless POSIX shell script beside every .cmd shim.
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-pathext-'));
    shim = path.join(tmp, 'tool');
    cmd = path.join(tmp, 'tool.cmd');
    await fs.writeFile(shim, '#!/bin/sh\nexec node tool.js "$@"\n');
    await fs.writeFile(cmd, '@node tool.js %*\r\n');
  });

  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const spec = (candidates: string[]): ToolSpec => ({
    id: 'tool',
    binaryNames: ['tool'],
    overrideEnv: 'TOOL_PATH',
    candidates: () => candidates,
    versionArgs: ['--version'],
    parseVersion: (stdout) => /(\d+\.\d+\.\d+)/.exec(stdout)?.[1],
  });

  // A win32 OsInfo over real host files: the rule lives in the locator, so it
  // is testable without a Windows host. An empty PATH keeps the scan away from
  // host paths that a win32 OsInfo would mis-join.
  const locatorWith = (runner: FakeProcessRunner, env: NodeJS.ProcessEnv = {}) =>
    new ToolchainLocator({ os: win({ PATH: '', ...env }), runner, logger: silentLogger() });

  it('skips the extensionless shim without running it and takes the .cmd beside it', async () => {
    const runner = new FakeProcessRunner().on('tool').reply({ stdout: 'tool 2.1.0' });
    const trace = await locatorWith(runner).explain(spec([shim, cmd]));
    expect(trace.found?.path).toBe(cmd);
    expect(trace.attempts[0]).toMatchObject({ path: shim, outcome: 'not-in-pathext' });
    expect(trace.attempts[0]?.detail).toContain('.CMD');
    expect(runner.calls.map((c) => c.command)).toEqual([cmd]);
  });

  it('rejects an extensionless override with an explainable outcome', async () => {
    const runner = new FakeProcessRunner().on('tool').reply({ stdout: 'tool 2.1.0' });
    const trace = await locatorWith(runner, { TOOL_PATH: shim }).explain(spec([cmd]));
    expect(trace.found).toBeUndefined();
    expect(trace.attempts).toEqual([
      expect.objectContaining({ path: shim, source: 'override', outcome: 'not-in-pathext' }),
    ]);
    expect(runner.calls).toEqual([]);
  });

  it('still honours an override that carries a runnable extension', async () => {
    const runner = new FakeProcessRunner().on('tool').reply({ stdout: 'tool 2.1.0' });
    const found = await locatorWith(runner, { TOOL_PATH: cmd }).locate(spec([]));
    expect(found?.path).toBe(cmd);
    expect(found?.source).toBe('override');
  });
});
