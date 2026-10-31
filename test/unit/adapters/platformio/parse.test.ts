/**
 * Parsers against output recorded from PlatformIO Core 6.2.0 on Windows, plus
 * discovery paths for every platform through an injected `OsInfo`.
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  chooseBuildEnvs,
  jsonFrom,
  parseProjectConfig,
} from '../../../../src/adapters/platformio/config.js';
import { parseSystemInfo } from '../../../../src/adapters/platformio/doctor.js';
import { parseRunOutput, summarizeBoard } from '../../../../src/adapters/platformio/parse.js';
import { coreDirs, PIO, parseVersion } from '../../../../src/adapters/platformio/specs.js';
import { platformFolder } from '../../../../src/adapters/platformio/target.js';
import type { EnvBuild } from '../../../../src/adapters/platformio/tools/common.js';
import { understatedFlash } from '../../../../src/adapters/platformio/tools/common.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { fixture } from './helpers.js';

const win = buildOsInfo('win32', { homeDir: 'C:\\Users\\dev', env: {} });
const project = 'C:\\work\\blink';

function parsed(name: string) {
  return parseRunOutput(fixture(`${name}.stdout.txt`), fixture(`${name}.stderr.txt`), project, win);
}

describe('parseRunOutput on recorded builds', () => {
  it('reads RAM and flash from a successful build', () => {
    const { ram, flash, diagnostics } = parsed('run-uno-success');
    expect(flash).toEqual({ usedBytes: 924, totalBytes: 32256, percentUsed: 2.9 });
    expect(ram).toEqual({ usedBytes: 9, totalBytes: 2048, percentUsed: 0.4 });
    expect(diagnostics).toEqual([]);
  });

  it('turns relative gcc paths into absolute ones, with line and column', () => {
    const { diagnostics } = parsed('build-syntax-error');
    expect(diagnostics.filter((d) => d.severity === 'error')).toHaveLength(2);
    expect(diagnostics[0]).toMatchObject({
      severity: 'error',
      message: "expected ';' before '}' token",
      file: path.win32.join(project, 'src', 'main.cpp'),
      line: 2,
      column: 57,
    });
    expect(diagnostics.find((d) => d.severity === 'warning')?.code).toBe('-Wunused-variable');
  });

  it('recognises a missing header through the registry advert printed around it', () => {
    const { diagnostics } = parsed('build-missing-header');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ code: 'MISSING_LIBRARY', line: 2, column: 10 });
  });

  it('reports a link failure that has no file', () => {
    const { diagnostics } = parsed('build-link-error');
    expect(diagnostics).toEqual([
      expect.objectContaining({
        severity: 'error',
        code: 'LINK',
        message: expect.stringContaining('undefined reference to'),
      }),
    ]);
  });

  it('attaches a note to the error it explains', () => {
    const { diagnostics } = parsed('build-array-too-large');
    const undeclared = diagnostics.find((d) => d.message.includes('was not declared'));
    expect(undeclared?.context?.[0]?.message).toContain('suggested alternative');
    expect(diagnostics.some((d) => d.severity === 'note')).toBe(false);
  });

  it('reports a firmware too large for the board', () => {
    const { diagnostics, flash } = parsed('build-flash-overflow');
    expect(diagnostics.some((d) => d.code === 'SIZE_OVERFLOW')).toBe(true);
    expect(flash?.usedBytes).toBeGreaterThan(32256);
  });

  it('spots whether a run reached the upload step', () => {
    expect(parsed('upload-after-compile-error').reachedUpload).toBe(false);
    expect(parsed('upload-nonexistent-port').reachedUpload).toBe(true);
  });

  it('recognises both wordings of the Windows path limit', () => {
    for (const name of ['init-longpath', 'init-longpath-errno']) {
      const { diagnostics } = parsed(name);
      expect(diagnostics.some((d) => d.code === 'PATH_TOO_LONG')).toBe(true);
    }
  });

  it('strips colour codes', () => {
    const out = parseRunOutput(
      '\u001b[32mRAM:   [          ]   0.4% (used 9 bytes from 2048 bytes)\u001b[0m\n',
      '',
      project,
      win,
    );
    expect(out.ram?.usedBytes).toBe(9);
  });

  it('does not mistake a drive letter for the end of a file name', () => {
    const { diagnostics } = parseRunOutput(
      '',
      'C:\\work\\blink\\src\\a.cpp:9:2: error: boom\n',
      project,
      win,
    );
    expect(diagnostics[0]).toMatchObject({ file: 'C:\\work\\blink\\src\\a.cpp', line: 9 });
  });

  it('caps a flood of diagnostics', () => {
    const flood = Array.from({ length: 500 }, (_, i) => `src/a.cpp:${i + 1}:1: error: x`).join(
      '\n',
    );
    expect(parseRunOutput('', flood, project, win).diagnostics).toHaveLength(60);
  });
});

describe('every board built for real', () => {
  it.each([
    ['run-uno-success', 924, 32256, 9, 2048],
    ['run-d1_mini-success', 261479, 1044464, 28104, 81920],
    ['run-nucleo_f401re-success', 9964, 524288, 876, 98304],
    ['run-pico-success', 4034, 2097152, 40744, 270336],
    ['run-esp32dev-success', 272284, 1310720, 22100, 327680],
  ])('%s reports its memory use', (name, flash, flashTotal, ram, ramTotal) => {
    const out = parsed(name);
    expect(out.flash).toMatchObject({ usedBytes: flash, totalBytes: flashTotal });
    expect(out.ram).toMatchObject({ usedBytes: ram, totalBytes: ramTotal });
    expect(out.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('reads an ESP32 compile error, on its own line numbers', () => {
    const errors = parsed('build-esp32-compile-error').diagnostics.filter(
      (d) => d.severity === 'error',
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]?.file).toBe(path.win32.join(project, 'src', 'main.cpp'));
  });

  it('does not call a toolchain header a missing library', () => {
    const [first] = parsed('build-pico-toolchain-path').diagnostics;
    expect(first?.code).toBe('PATH_TOO_LONG');
    expect(first?.message).toContain('bits/cpu_defines.h');

    const elsewhere = parseRunOutput(
      '',
      fixture('build-pico-toolchain-path.stderr.txt'),
      '/work/blink',
      buildOsInfo('linux', { homeDir: '/home/dev', env: {} }),
    );
    expect(elsewhere.diagnostics[0]?.code).toBeUndefined();
  });

  it('still calls a project header a missing library', () => {
    expect(parsed('build-missing-header').diagnostics[0]?.code).toBe('MISSING_LIBRARY');
  });
});

describe('a flash figure PlatformIO understates', () => {
  const build = (usedBytes: number, bytes: number): EnvBuild => ({
    env: 'pico',
    success: true,
    diagnostics: [],
    errors: 0,
    warnings: 0,
    flash: { usedBytes, totalBytes: 2097152, percentUsed: 0.2 },
    images: [{ path: 'C:\\b\\pico\\firmware.bin', bytes, modified: '' }],
    remediation: [],
    notes: [],
    durationMs: 1,
    command: '',
  });

  it('flags the real pico case, where the image is 18 times the reported figure', () => {
    expect(understatedFlash(build(4034, 74612))).toContain('74612');
  });

  it('stays quiet when the figures agree, as on every other board built', () => {
    expect(understatedFlash(build(272284, 276512))).toBeUndefined();
    expect(understatedFlash(build(261479, 265632))).toBeUndefined();
    expect(understatedFlash(build(9964, 10396))).toBeUndefined();
  });
});

describe('project configuration', () => {
  it('reads the merged configuration, with extends, [env] and extra_configs resolved', () => {
    const config = parseProjectConfig(fixture('config-multi.stdout.json'));
    expect(config.defaultEnvs).toEqual(['alpha']);
    expect(config.environments.map((e) => e.name)).toEqual(['alpha', 'beta', 'gamma']);

    const [alpha, beta, gamma] = config.environments;
    expect(alpha?.frameworks).toEqual(['arduino']);
    expect(alpha?.uploadPort).toBe('COM*');
    expect(beta).toMatchObject({
      board: 'nanoatmega328',
      platform: 'atmelavr',
      uploadProtocol: 'custom',
      uploadCommand: 'echo $SOURCE',
      uploadFlags: ['-v'],
      extraScripts: ['post:x.py'],
    });
    expect(gamma?.uploadProtocol).toBe('stlink');
  });

  it('reads a real targets line', () => {
    const [env] = parseProjectConfig(fixture('config-targets-fuses.stdout.json')).environments;
    expect(env?.targets).toEqual(['fuses']);
  });

  it('refuses both env and allEnvs', () => {
    const config = parseProjectConfig(fixture('config-multi.stdout.json'));
    expect(() => chooseBuildEnvs(config, 'p', { env: 'alpha', allEnvs: true })).toThrow(/either/);
  });

  it('finds JSON behind the banner PlatformIO prints on a first run', () => {
    expect(jsonFrom('If you like PlatformIO, please:\n****\n[1,2]\n')).toEqual([1, 2]);
  });
});

describe('summaries of recorded listings', () => {
  it('reduces a board to its useful fields', () => {
    const raw = JSON.parse(fixture('boards-nucleo.stdout.json')) as Parameters<
      typeof summarizeBoard
    >[0][];
    const first = raw[0];
    if (!first) throw new Error('empty fixture');
    expect(summarizeBoard(first)).toEqual({
      id: 'nucleo_f401re',
      name: 'ST Nucleo F401RE',
      platform: 'ststm32',
      vendor: 'ST',
      mcu: 'STM32F401RET6',
      frequencyMHz: 84,
      flashBytes: 524288,
      ramBytes: 98304,
      frameworks: ['arduino', 'mbed', 'cmsis', 'spl', 'stm32cube', 'libopencm3', 'zephyr'],
      debugTools: ['blackmagic', 'jlink', 'stlink', 'cmsis-dap'],
    });
  });

  it('skips an entry with no id instead of failing the listing', () => {
    expect(summarizeBoard({ name: 'x' })).toBeUndefined();
  });

  it('reads the Core directory and Python version from system info', () => {
    const info = parseSystemInfo(fixture('system-info.stdout.json'));
    expect(info.python).toMatch(/^3\.13/);
    expect(info.coreDir).toContain('pio-fixture');
  });
});

describe('discovery', () => {
  it('parses the real version line', () => {
    expect(parseVersion('PlatformIO Core, version 6.2.0\n')).toBe('6.2.0');
  });

  it('honours the configured path keys', () => {
    expect(PIO.id).toBe('pio');
    expect(PIO.overrideEnv).toBe('PIO_PATH');
    expect(PIO.binaryNames).toEqual(['pio', 'platformio']);
  });

  it('searches penv, pipx and uv on Windows, in Scripts, with .exe', () => {
    const os = buildOsInfo('win32', {
      homeDir: 'C:\\Users\\dev',
      env: { LOCALAPPDATA: 'C:\\L', APPDATA: 'C:\\R' },
    });
    const found = PIO.candidates(os);
    expect(found).toEqual(
      expect.arrayContaining([
        'C:\\Users\\dev\\.platformio\\penv\\Scripts\\pio.exe',
        'C:\\Users\\dev\\.platformio\\penv\\Scripts\\platformio.exe',
        'C:\\Users\\dev\\.local\\bin\\pio.exe',
        'C:\\R\\uv\\tools\\platformio\\Scripts\\pio.exe',
        'C:\\Users\\dev\\pipx\\venvs\\platformio\\Scripts\\pio.exe',
        'C:\\L\\pipx\\pipx\\venvs\\platformio\\Scripts\\pio.exe',
      ]),
    );
    expect(found.every((p) => p.startsWith('C:\\') && p.endsWith('.exe'))).toBe(true);
  });

  it('finds pio in the python.org framework on macOS only', () => {
    const framework = '/Library/Frameworks/Python.framework/Versions/Current/bin/pio';
    expect(PIO.candidates(buildOsInfo('darwin', { homeDir: '/Users/dev', env: {} }))).toContain(
      framework,
    );
    expect(PIO.candidates(buildOsInfo('linux', { homeDir: '/home/dev', env: {} }))).not.toContain(
      framework,
    );
  });

  it('searches penv, pipx, uv, Homebrew and the system on macOS and Linux', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const found = PIO.candidates(buildOsInfo(platform, { homeDir: '/home/dev', env: {} }));
      expect(found).toEqual(
        expect.arrayContaining([
          '/home/dev/.platformio/penv/bin/pio',
          '/home/dev/.local/bin/pio',
          '/home/dev/.local/share/uv/tools/platformio/bin/pio',
          '/home/dev/.local/pipx/venvs/platformio/bin/pio',
          '/opt/homebrew/bin/pio',
          '/usr/local/bin/platformio',
          '/usr/bin/pio',
        ]),
      );
    }
  });

  it('looks in a relocated Core directory first', () => {
    const os = buildOsInfo('linux', {
      homeDir: '/home/dev',
      env: { PLATFORMIO_CORE_DIR: '/opt/pio' },
    });
    expect(coreDirs(os)[0]).toBe('/opt/pio');
    expect(PIO.candidates(os)[0]).toBe('/opt/pio/penv/bin/pio');
  });

  it('finds the folder a platform spec installs to', () => {
    expect(platformFolder('espressif32')).toBe('espressif32');
    expect(platformFolder('espressif32@6.5.0')).toBe('espressif32');
    expect(platformFolder('platformio/ststm32@19.0.0')).toBe('ststm32');
    expect(platformFolder('https://github.com/x/y.git')).toBeUndefined();
  });
});
