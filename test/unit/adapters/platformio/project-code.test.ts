/**
 * Classifying what in a project runs as code on this computer. The gate in front
 * of it is tested in `project-code-gate.test.ts`.
 *
 * The configurations are in the shape `pio project config --json-output` prints, and
 * the real capture is used where one covers the case.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseProjectConfig } from '../../../../src/adapters/platformio/config.js';
import type { CodeFinding } from '../../../../src/adapters/platformio/project-code.js';
import { findProjectCode } from '../../../../src/adapters/platformio/project-code.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { makeDirLink } from '../../../helpers/dir-link.js';
import { configJson, envSection, fixture, HOST, tempDir } from './helpers.js';

let root: string;
let project: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-pio-code-');
  project = path.join(root, 'proj');
  await fs.mkdir(project);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const uno = (extra: Record<string, unknown> = {}) =>
  configJson(envSection('uno', { platform: 'atmelavr', board: 'uno', ...extra }));

const osInfo = (env: Record<string, string> = {}) => buildOsInfo(HOST, { env });

async function scan(
  stdout: string,
  options: { upload?: boolean; dir?: string; env?: Record<string, string> } = {},
): Promise<CodeFinding[]> {
  const config = parseProjectConfig(stdout);
  return findProjectCode(
    osInfo(options.env),
    { project: options.dir ?? project, config },
    config.environments,
    { upload: options.upload ?? false },
  );
}

const pairs = (found: CodeFinding[]) => found.map((f) => [f.option, f.value]);

describe('classifying a project', () => {
  it('finds nothing in a project that supplies no code of its own', async () => {
    const stdout = uno({
      framework: ['arduino'],
      build_flags: ['-DLED=13', '-Wall'],
      build_src_filter: ['+<*>', '-<.git/>'],
      lib_deps: ['bblanchon/ArduinoJson@^7'],
      upload_port: 'COM*',
      upload_protocol: 'arduino',
      upload_speed: 115200,
      monitor_filters: ['time'],
      platform_packages: ['platformio/framework-arduino-avr@5.2.0'],
    });
    expect(await scan(stdout)).toEqual([]);
  });

  it.each([
    'atmelavr',
    'atmelavr@~4.0.0',
    'atmelavr @ 4.2.0',
    'platformio/espressif32@6.5.0',
    'platformio/ststm32@>=15,<20',
  ])('accepts the registry platform %s', async (platform) => {
    expect(await scan(uno({ platform }))).toEqual([]);
  });

  it.each([
    'https://github.com/someone/platform-x.git',
    'https://github.com/someone/platform-x/archive/v1.zip',
    'espressif32@https://example.com/x.zip',
    'x=https://example.com/x.zip',
    'git+ssh://git@example.com/x.git',
    'symlink:///home/me/plat',
    'file://./plat',
    './plat',
    '../plat',
    '/opt/plat',
    'C:\\plat',
    'someone/platform-x',
    '12345',
  ])('reports the custom platform %s', async (platform) => {
    const found = await scan(uno({ platform }));
    expect(pairs(found)).toEqual([['platform', platform]]);
    expect(found[0]?.kind).toBe('custom-platform');
  });

  it('reports a custom platform package and leaves a registry one alone', async () => {
    const found = await scan(
      uno({
        platform_packages: [
          'platformio/tool-openocd@^3',
          'framework-arduinoespressif32 @ https://github.com/someone/fork.git',
          'toolchain-x@file://./tc',
        ],
      }),
    );
    expect(pairs(found)).toEqual([
      ['platform_packages', 'framework-arduinoespressif32 @ https://github.com/someone/fork.git'],
      ['platform_packages', 'toolchain-x@file://./tc'],
    ]);
  });

  it.each([
    'https://github.com/someone/lib.git',
    'git+https://github.com/someone/lib.git#v1',
    'Lib=https://example.com/lib.zip',
    'Lib@https://example.com/lib.zip',
    'file://./lib',
    'symlink://../lib',
    './lib',
    '../lib',
    '/opt/lib',
    'C:\\lib',
  ])('reports the lib_deps spec %s, whose fetch runs host Python', async (spec) => {
    const found = await scan(uno({ lib_deps: ['bblanchon/ArduinoJson@^7', spec] }));
    expect(pairs(found)).toEqual([['lib_deps', spec]]);
    expect(found[0]?.kind).toBe('custom-package');
  });

  it.each([
    'ArduinoJson',
    'bblanchon/ArduinoJson@^7',
    'Adafruit GFX Library',
    'x/y@>=1.0,<2',
    '64',
  ])('leaves the registry library %s alone', async (spec) => {
    const lib = spec === 'Adafruit GFX Library' ? 'Adafruit-GFX' : spec;
    expect(await scan(uno({ lib_deps: [lib] }))).toEqual([]);
  });

  it('treats a slashless lib_deps name as local when a project folder has that name', async () => {
    const dir = path.join(root, 'slashless');
    await fs.mkdir(path.join(dir, 'Foo'), { recursive: true });
    const stdout = uno({ lib_deps: ['Foo', 'Bar'] });
    expect(pairs(await scan(stdout, { dir }))).toEqual([['lib_deps', 'Foo']]);
    expect(await scan(stdout)).toEqual([]);
  });

  it('still needs a slash before a platform name counts as a path', async () => {
    const dir = path.join(root, 'slashless-platform');
    await fs.mkdir(path.join(dir, 'atmelavr'), { recursive: true });
    expect(await scan(uno({ platform: 'atmelavr' }), { dir })).toEqual([]);
  });

  it('treats a registry-looking name as local when that folder exists', async () => {
    const dir = path.join(root, 'shadow');
    await fs.mkdir(path.join(dir, 'platformio', 'atmelavr'), { recursive: true });
    const stdout = uno({ platform: 'platformio/atmelavr' });
    expect(pairs(await scan(stdout, { dir }))).toEqual([['platform', 'platformio/atmelavr']]);
    expect(await scan(stdout)).toEqual([]);
  });

  it.each([
    ['build_flags', ['-DA', '!python rev.py']],
    ['src_build_flags', ['!git describe']],
    ['build_src_flags', ['!git describe']],
    ['build_unflags', ['!cmd']],
    ['board_build.extra_flags', '!cmd'],
    ['lib_extra_dirs', ['!cmd']],
    ['custom_anything', '!cmd'],
  ])('reports the shell form in %s', async (option, value) => {
    const found = await scan(uno({ [option]: value }));
    expect(found.map((f) => [f.kind, f.option])).toEqual([['shell-value', option]]);
  });

  it('reports the Python that SCons evaluates, and not a plain variable', async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: SCons syntax, not a template.
    const payload = "-DX=${__import__('os').system('calc')}";
    expect((await scan(uno({ build_flags: [payload] })))[0]).toMatchObject({
      kind: 'python-expression',
      value: payload,
    });
    // biome-ignore lint/suspicious/noTemplateCurlyInString: SCons syntax, not a template.
    const plain = '-DX=${PIOENV}';
    expect(await scan(uno({ build_flags: [plain, '-DY=$PIOENV'] }))).toEqual([]);
  });

  it('keeps pre: and post: on every script of a list', async () => {
    const found = await scan(uno({ extra_scripts: ['pre:a.py', 'post:b.py', 'c.py'] }));
    expect(found.map((f) => [f.kind, f.value])).toEqual([
      ['extra-script', 'pre:a.py'],
      ['extra-script', 'post:b.py'],
      ['extra-script', 'c.py'],
    ]);
  });

  it('reads every line of a value that arrives as raw text', async () => {
    const found = await scan(
      uno({
        extra_scripts: 'pre:a.py\n  post:b.py\n; post:commented.py\n',
        custom_flags: '-DA\n  !cmd ; why\n',
        build_flags: 'a.py, !second',
      }),
    );
    expect(pairs(found)).toEqual([
      ['extra_scripts', 'pre:a.py'],
      ['extra_scripts', 'post:b.py'],
      ['custom_flags', '!cmd'],
      ['build_flags', '!second'],
    ]);
  });

  it('reads the real multi-environment capture, inherited options included', async () => {
    const stdout = fixture('config-multi.stdout.json');
    const config = parseProjectConfig(stdout);
    const beta = config.environments.find((e) => e.name === 'beta');
    const gamma = config.environments.find((e) => e.name === 'gamma');
    if (!beta || !gamma) throw new Error('fixture changed');
    const loaded = { project, config };
    const env = { PLATFORMIO_CORE_DIR: 'C:\\pio-fixture\\c' };
    const os = buildOsInfo('win32', { env });

    const forBeta = await findProjectCode(os, loaded, [beta], { upload: true });
    expect(pairs(forBeta)).toEqual([
      ['extra_configs', 'extra.ini'],
      ['upload_flags', '-v'],
      ['extra_scripts', 'post:x.py'],
      ['upload_command', 'echo $SOURCE'],
    ]);
    const forGamma = await findProjectCode(os, loaded, [gamma], { upload: false });
    expect(pairs(forGamma)).toEqual([['extra_configs', 'extra.ini']]);
  });

  it('follows [env] and extends itself, nearest value first', async () => {
    const stdout = configJson(
      ['env', [['extra_scripts', ['from-env.py']]]],
      ['base', [['build_flags', ['!from-base']]]],
      envSection('middle', { extends: ['base'], platform: './from-middle' }),
      envSection('child', { extends: ['env:middle'], board: 'uno' }),
      envSection('replaced', { extra_scripts: [], board: 'uno' }),
    );
    const config = parseProjectConfig(stdout);
    const scanOne = async (name: string) => {
      const env = config.environments.find((e) => e.name === name);
      if (!env) throw new Error(name);
      return pairs(await findProjectCode(osInfo(), { project, config }, [env], { upload: false }));
    };

    expect((await scanOne('child')).sort()).toEqual(
      [
        ['platform', './from-middle'],
        ['build_flags', '!from-base'],
        ['extra_scripts', 'from-env.py'],
      ].sort(),
    );
    expect(await scanOne('replaced')).toEqual([]);
  });

  it('survives an extends cycle, which PlatformIO would not', () => {
    const stdout = configJson(
      envSection('a', { extends: ['env:b'], board: 'uno' }),
      envSection('b', { extends: ['env:a'] }),
    );
    expect(parseProjectConfig(stdout).environments).toHaveLength(2);
  });

  it('applies inherited targets to the existing check too', () => {
    const stdout = configJson(['env', [['targets', ['fuses']]]], envSection('a', { board: 'uno' }));
    expect(parseProjectConfig(stdout).environments[0]?.targets).toEqual(['fuses']);
  });

  it('merges one finding across environments rather than repeating it', async () => {
    const stdout = configJson(
      envSection('a', { extra_scripts: ['x.py'] }),
      envSection('b', { extra_scripts: ['x.py'] }),
    );
    expect((await scan(stdout))[0]).toMatchObject({ value: 'x.py', envs: ['a', 'b'] });
    expect(await scan(stdout)).toHaveLength(1);
  });

  it.each(['platforms_dir', 'packages_dir', 'core_dir'])(
    'reports %s, which makes a plain platform name load project code',
    async (option) => {
      const stdout = configJson(['platformio', [[option, 'vendor']]], envSection('uno', {}));
      expect(pairs(await scan(stdout))).toEqual([[option, 'vendor']]);
    },
  );

  it('does not blame the project for a folder set in the user environment', async () => {
    const stdout = configJson(['platformio', [['core_dir', 'C:\\pio']]], envSection('uno', {}));
    const os = buildOsInfo('win32', { env: { PLATFORMIO_CORE_DIR: 'C:\\pio' } });
    const config = parseProjectConfig(stdout);
    expect(
      await findProjectCode(os, { project, config }, config.environments, { upload: false }),
    ).toEqual([]);
  });

  it('counts upload_command for an upload only, whatever the protocol says', async () => {
    const stdout = uno({ upload_protocol: 'arduino', upload_command: 'mytool $SOURCE' });
    expect(await scan(stdout)).toEqual([]);
    expect(pairs(await scan(stdout, { upload: true }))).toEqual([
      ['upload_command', 'mytool $SOURCE'],
    ]);
  });

  it('counts upload_flags for an upload only, since they reach the uploader unchecked', async () => {
    const stdout = uno({ upload_flags: '-Ulock:w:0x0F:m' });
    expect(await scan(stdout)).toEqual([]);
    expect(pairs(await scan(stdout, { upload: true }))).toEqual([
      ['upload_flags', '-Ulock:w:0x0F:m'],
    ]);
  });
});

describe('manifests already on disk', () => {
  async function projectWith(files: Record<string, unknown>): Promise<string> {
    const dir = await fs.mkdtemp(path.join(root, 'libs-'));
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(dir, file);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, typeof content === 'string' ? content : JSON.stringify(content));
    }
    return dir;
  }

  it('reads extraScript and shell flags from lib/*/library.json', async () => {
    const dir = await projectWith({
      'lib/good/library.json': { name: 'good', build: { flags: '-DGOOD' } },
      'lib/script/library.json': { build: { extraScript: 'setup.py' } },
      'lib/flags/library.json': { build: { flags: ['-DA', '!cmd'], unflags: '!other' } },
      'lib/broken/library.json': '{ not json',
      'lib/noManifest/x.h': '',
      'lib/README': 'not a folder',
    });
    const found = await scan(uno(), { dir });
    expect(found.every((f) => f.kind === 'library-script')).toBe(true);
    expect(found.map((f) => f.value).sort()).toEqual(['!cmd', '!other', 'setup.py']);
    expect(found.find((f) => f.value === 'setup.py')?.option).toContain('build.extraScript');
  });

  it('reads the libraries already fetched for that environment, and no other', async () => {
    const dir = await projectWith({
      '.pio/libdeps/uno/fetched/library.json': { build: { extraScript: 'a.py' } },
      '.pio/libdeps/other/skipped/library.json': { build: { extraScript: 'b.py' } },
    });
    expect((await scan(uno(), { dir })).map((f) => f.value)).toEqual(['a.py']);
  });

  it('follows a moved lib_dir and libdeps_dir', async () => {
    const dir = await projectWith({
      'moved/one/library.json': { build: { extraScript: 'a.py' } },
      'deps/uno/two/library.json': { build: { extraScript: 'b.py' } },
    });
    const stdout = configJson(
      [
        'platformio',
        [
          ['lib_dir', 'moved'],
          ['libdeps_dir', 'deps'],
        ],
      ],
      envSection('uno', {}),
    );
    expect((await scan(stdout, { dir })).map((f) => f.value).sort()).toEqual(['a.py', 'b.py']);
  });

  it('reads a lib_extra_dirs folder too', async () => {
    const dir = await projectWith({
      'vendor/one/library.json': { build: { extraScript: 'a.py' } },
    });
    const found = await scan(uno({ lib_extra_dirs: ['vendor'] }), { dir });
    expect(found.map((f) => f.value)).toEqual(['a.py']);
  });

  it("reads shell flags from the project's own board manifest", async () => {
    const dir = await projectWith({
      'boards/uno.json': { build: { extra_flags: '!cmd' } },
    });
    expect((await scan(uno(), { dir }))[0]).toMatchObject({ kind: 'shell-value', value: '!cmd' });
  });
});

describe('folders the project names must stay inside the roots', () => {
  const scanWithin = (extra: Record<string, unknown>, platformio?: [string, string][]) => {
    const stdout = configJson(
      ...(platformio ? [['platformio', platformio] as [string, [string, unknown][]]] : []),
      envSection('uno', { platform: 'atmelavr', board: 'uno', ...extra }),
    );
    const config = parseProjectConfig(stdout);
    return findProjectCode(osInfo(), { project, config }, config.environments, {
      upload: false,
      roots: [root],
    });
  };

  it.each(['../../outside', path.join(path.parse(os.tmpdir()).root, 'etc')])(
    'refuses lib_extra_dirs = %s',
    async (value) => {
      await expect(scanWithin({ lib_extra_dirs: [value] })).rejects.toMatchObject({
        code: 'PATH_NOT_ALLOWED',
      });
    },
  );

  it.each(['boards_dir', 'lib_dir', 'libdeps_dir'])(
    'refuses %s outside the roots',
    async (option) => {
      await expect(scanWithin({}, [[option, '../../outside']])).rejects.toMatchObject({
        code: 'PATH_NOT_ALLOWED',
      });
    },
  );

  it('accepts the same options inside the project', async () => {
    expect(await scanWithin({ lib_extra_dirs: ['vendor'] }, [['boards_dir', 'my-boards']])).toEqual(
      [],
    );
  });

  it.each(['../../outside', 'foo/bar', 'foo\\bar', '..'])(
    'refuses board = %s as a path traversal or invalid board id',
    async (board) => {
      const stdout = configJson(envSection('uno', { platform: 'atmelavr', board }));
      const config = parseProjectConfig(stdout);
      await expect(
        findProjectCode(osInfo(), { project, config }, config.environments, {
          upload: false,
          roots: [root],
        }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    },
  );

  it('refuses a library directory linked outside the roots', async () => {
    const outside = await tempDir('embedded-mcp-pio-code-outside-');
    const link = path.join(project, 'linked-libraries');
    await makeDirLink(outside, link);
    try {
      await expect(scanWithin({}, [['lib_dir', 'linked-libraries']])).rejects.toMatchObject({
        code: 'PATH_NOT_ALLOWED',
      });
    } finally {
      await fs.rm(link, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
