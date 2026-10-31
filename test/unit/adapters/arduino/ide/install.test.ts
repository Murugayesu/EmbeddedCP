/**
 * Finding Arduino IDE 2.x without ever starting it, and the locator hook that
 * makes that possible (`ToolSpec.probeVersion`).
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ARDUINO_IDE_ID,
  arduinoIdeCandidates,
  arduinoIdeSpec,
  idePackageJsonPath,
  listIdeInstalls,
  preferredInstallOrder,
  readIdeVersion,
} from '../../../../../src/adapters/arduino/ide/install.js';
import { silentLogger } from '../../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../../src/core/os/platform.js';
import type { ToolSpec } from '../../../../../src/core/toolchain/locator.js';
import { ToolchainLocator } from '../../../../../src/core/toolchain/locator.js';
import { FakeProcessRunner } from '../../../../helpers/fake-runner.js';
import { ideFixture, makeFakeIdeInstall, sandboxOs, tempDir } from './helpers.js';

let tmp: string;
beforeAll(async () => {
  tmp = await tempDir('embedded-mcp-ide-install-');
});
afterAll(() => fs.rm(tmp, { recursive: true, force: true }));

describe('install locations', () => {
  it('lists the machine-wide then the per-user Windows install', () => {
    const win = buildOsInfo('win32', {
      homeDir: 'C:\\Users\\u',
      env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
    });
    expect(arduinoIdeCandidates(win)).toEqual([
      'C:\\Program Files\\Arduino IDE\\Arduino IDE.exe',
      'C:\\Users\\u\\AppData\\Local\\Programs\\Arduino IDE\\Arduino IDE.exe',
    ]);
    expect(idePackageJsonPath('C:\\Program Files\\Arduino IDE\\Arduino IDE.exe', win)).toBe(
      'C:\\Program Files\\Arduino IDE\\resources\\app\\package.json',
    );
  });

  it('finds the macOS bundle executable and its package.json', () => {
    const mac = buildOsInfo('darwin', { homeDir: '/Users/u' });
    const [first] = arduinoIdeCandidates(mac);
    expect(first).toBe('/Applications/Arduino IDE.app/Contents/MacOS/Arduino IDE');
    expect(idePackageJsonPath(first ?? '', mac)).toBe(
      '/Applications/Arduino IDE.app/Contents/Resources/app/package.json',
    );
  });

  it('looks in the usual Linux unpack locations [R]', () => {
    const linux = buildOsInfo('linux', { homeDir: '/home/u' });
    expect(arduinoIdeCandidates(linux)).toContain('/opt/arduino-ide/arduino-ide');
    expect(arduinoIdeCandidates(linux)).toContain('/home/u/arduino-ide/arduino-ide');
  });

  it('reads a Linux AppImage version from its release name, without running it', async () => {
    const linux = buildOsInfo('linux', { homeDir: '/home/u' });
    await expect(
      readIdeVersion('/home/u/Downloads/arduino-ide_2.3.6_Linux_64bit.AppImage', linux),
    ).resolves.toBe('2.3.6');
  });

  it('finds an AppImage in a download folder, and ignores other AppImages', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-ide-linux-'));
    try {
      await fs.mkdir(path.join(home, 'Downloads'));
      const image = path.join(home, 'Downloads', 'arduino-ide_2.3.6_Linux_64bit.AppImage');
      await fs.writeFile(image, '');
      await fs.writeFile(path.join(home, 'Downloads', 'Obsidian-1.5.3.AppImage'), '');
      const linux = buildOsInfo('linux', { homeDir: home });
      // The host's own separators, because this reads a real temp directory.
      const installs = await listIdeInstalls({ ...linux, path });
      expect(installs).toEqual([{ path: image, version: '2.3.6' }]);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('prefers the install whose version is running, then the newest', () => {
    const installs = [
      { path: 'per-user', version: '2.3.6' },
      { path: 'machine', version: '2.3.10' },
      { path: 'broken' },
    ];
    expect(preferredInstallOrder(installs)).toEqual(['machine', 'per-user', 'broken']);
    expect(preferredInstallOrder(installs, ['2.3.6'])).toEqual(['per-user', 'machine', 'broken']);
  });
});

describe('readIdeVersion', () => {
  it('reads the version the recorded 2.3.10 package.json carries', async () => {
    const exe = await makeFakeIdeInstall(
      path.join(tmp, 'recorded'),
      JSON.parse(ideFixture('package.excerpt.json')),
    );
    expect(await readIdeVersion(exe, sandboxOs(tmp))).toBe('2.3.10');
  });

  it('refuses an executable whose package.json is another application', async () => {
    const exe = await makeFakeIdeInstall(path.join(tmp, 'other'), { name: 'some-electron-app' });
    await expect(readIdeVersion(exe, sandboxOs(tmp))).rejects.toThrow(/not arduino-ide/);
  });

  it('refuses an executable with no package.json (an IDE 1.x install, say)', async () => {
    const dir = path.join(tmp, 'legacy');
    await fs.mkdir(dir, { recursive: true });
    await expect(readIdeVersion(path.join(dir, 'arduino.exe'), sandboxOs(tmp))).rejects.toThrow(
      /not an Arduino IDE 2/,
    );
  });
});

describe('locating the IDE through the toolchain locator', () => {
  it('accepts the IDE by reading package.json and never runs it', async () => {
    const exe = await makeFakeIdeInstall(path.join(tmp, 'located'));
    const os = sandboxOs(tmp, { ARDUINO_IDE_PATH: exe });
    const runner = new FakeProcessRunner();
    const locator = new ToolchainLocator({ os, runner, logger: silentLogger() });
    const found = await locator.locate(arduinoIdeSpec(os));
    expect(found).toMatchObject({
      id: ARDUINO_IDE_ID,
      path: exe,
      version: '2.3.10',
      source: 'override',
    });
    expect(runner.calls).toEqual([]);
  });

  it('records why a candidate that is not the Arduino IDE was refused', async () => {
    const exe = await makeFakeIdeInstall(path.join(tmp, 'imposter'), { name: 'vscode' });
    const os = sandboxOs(tmp, { ARDUINO_IDE_PATH: exe });
    const locator = new ToolchainLocator({
      os,
      runner: new FakeProcessRunner(),
      logger: silentLogger(),
    });
    const trace = await locator.explain(arduinoIdeSpec(os));
    expect(trace.found).toBeUndefined();
    expect(trace.attempts[0]).toMatchObject({ outcome: 'version-probe-failed' });
    expect(trace.attempts[0]?.detail).toContain('vscode');
  });

  it('tries preferred paths before the well-known ones', () => {
    const win = buildOsInfo('win32', { env: { ProgramFiles: 'C:\\PF', LOCALAPPDATA: 'C:\\L' } });
    const spec = arduinoIdeSpec(win, ['C:\\L\\Programs\\Arduino IDE\\Arduino IDE.exe']);
    expect(spec.candidates(win)).toEqual([
      'C:\\L\\Programs\\Arduino IDE\\Arduino IDE.exe',
      'C:\\PF\\Arduino IDE\\Arduino IDE.exe',
    ]);
  });
});

describe('ToolSpec.probeVersion (locator)', () => {
  const runnerOk = () =>
    new FakeProcessRunner().on('probe-tool').reply({ stdout: 'probe-tool 9.9.9' });

  async function makeTool(): Promise<string> {
    const file = path.join(tmp, process.platform === 'win32' ? 'probe-tool.exe' : 'probe-tool');
    await fs.writeFile(file, '#!/bin/sh\nexit 0\n');
    await fs.chmod(file, 0o755);
    return file;
  }

  const baseSpec = (file: string, extra: Partial<ToolSpec> = {}): ToolSpec => ({
    id: 'probe-tool',
    binaryNames: [],
    candidates: () => [file],
    versionArgs: ['--version'],
    parseVersion: (out) => /(\d+\.\d+\.\d+)/.exec(out)?.[1],
    ...extra,
  });

  it('uses probeVersion instead of running the candidate', async () => {
    const file = await makeTool();
    const runner = runnerOk();
    const locator = new ToolchainLocator({ os: sandboxOs(tmp), runner, logger: silentLogger() });
    const found = await locator.locate(
      baseSpec(file, { probeVersion: async (c) => (c === file ? '1.2.3' : undefined) }),
    );
    expect(found?.version).toBe('1.2.3');
    expect(runner.calls).toEqual([]);
  });

  it('keeps the existing run-the-binary probe when probeVersion is absent', async () => {
    const file = await makeTool();
    const runner = runnerOk();
    const locator = new ToolchainLocator({ os: sandboxOs(tmp), runner, logger: silentLogger() });
    const found = await locator.locate(baseSpec(file));
    expect(found?.version).toBe('9.9.9');
    expect(runner.calls.map((c) => c.args)).toEqual([['--version']]);
  });

  it('refuses a candidate whose probeVersion rejects, recording the reason', async () => {
    const file = await makeTool();
    const locator = new ToolchainLocator({
      os: sandboxOs(tmp),
      runner: runnerOk(),
      logger: silentLogger(),
    });
    const trace = await locator.explain(
      baseSpec(file, {
        probeVersion: async () => {
          throw new Error('wrong product');
        },
      }),
    );
    expect(trace.found).toBeUndefined();
    expect(trace.attempts).toEqual([
      {
        path: file,
        source: 'well-known',
        outcome: 'version-probe-failed',
        detail: 'wrong product',
      },
    ]);
  });
});
