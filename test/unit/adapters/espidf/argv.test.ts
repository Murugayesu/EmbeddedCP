/**
 * The argument vectors handed to esptool and idf.py.
 *
 * The v4/v5 spellings are the ones each binary's own --help printed, and the
 * rejection this guards against is recorded: esptool 4.12 refuses
 * `write-flash` and `default-reset` outright.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  dialectFor,
  eraseFlashArgv,
  flashIdArgv,
  idfBuildArgv,
  idfSetTargetArgv,
  idfSizeArgv,
  writeFlashArgv,
} from '../../../../src/adapters/espidf/argv.js';
import { realIdfFs } from '../../../../src/adapters/espidf/files.js';
import { loadFlashPlan, parseOffset } from '../../../../src/adapters/espidf/flasher-args.js';
import { assertImageLayout } from '../../../../src/adapters/espidf/images.js';
import { esptoolFixture, idfFixture, makeBuild, makeProject, tempDir } from './helpers.js';

const conn = {
  port: 'COM5',
  chip: 'esp32',
  baud: 460_800,
  before: 'default-reset',
  after: 'hard-reset',
} as const;

describe('esptool dialect', () => {
  it('reads the version each recorded binary reports', () => {
    expect(dialectFor(esptoolFixture('5.0.0', 'version.stdout.txt').trim().split('\n').pop())).toBe(
      'v5',
    );
    expect(
      dialectFor(esptoolFixture('4.12.0', 'version.stdout.txt').trim().split('\n').pop()),
    ).toBe('v4');
  });

  it('falls back to the v4 spelling, which v5 still accepts, when the version is unknown', () => {
    expect(dialectFor(undefined)).toBe('v4');
    expect(esptoolFixture('5.0.0', 'underscore-deprecated.stdout.txt')).toContain(
      "Choice 'default_reset' for option '--before' is deprecated",
    );
  });
});

describe('write-flash', () => {
  const images = [
    { offset: 0x10000, file: 'app.bin' },
    { offset: 0x1000, file: 'bootloader.bin' },
  ];
  const settings = { flashMode: 'dio', flashFreq: '40m', flashSize: '2MB' };

  it('uses hyphens for esptool 5', () => {
    expect(writeFlashArgv('v5', conn, images, settings)).toEqual([
      '--chip',
      'esp32',
      '--port',
      'COM5',
      '--baud',
      '460800',
      '--before',
      'default-reset',
      '--after',
      'hard-reset',
      'write-flash',
      '--flash-mode',
      'dio',
      '--flash-freq',
      '40m',
      '--flash-size',
      '2MB',
      '0x1000',
      'bootloader.bin',
      '0x10000',
      'app.bin',
    ]);
  });

  it('translates the command, the three flash options and the reset modes for esptool 4', () => {
    const argv = writeFlashArgv('v4', conn, images, settings);
    expect(argv).toEqual([
      '--chip',
      'esp32',
      '--port',
      'COM5',
      '--baud',
      '460800',
      '--before',
      'default_reset',
      '--after',
      'hard_reset',
      'write_flash',
      '--flash_mode',
      'dio',
      '--flash_freq',
      '40m',
      '--flash_size',
      '2MB',
      '0x1000',
      'bootloader.bin',
      '0x10000',
      'app.bin',
    ]);
    // Every option used must appear in esptool 4.12's own help.
    const help = `${esptoolFixture('4.12.0', 'help.stdout.txt')}${esptoolFixture('4.12.0', 'help-write_flash.stdout.txt')}`;
    for (const flag of argv.filter((a) => a.startsWith('--'))) expect(help).toContain(flag);
  });

  it('only uses options esptool 5 lists in its help', () => {
    const help = `${esptoolFixture('5.0.0', 'help.stdout.txt')}${esptoolFixture('5.0.0', 'help-write-flash.stdout.txt')}`;
    const argv = writeFlashArgv('v5', { ...conn, noStub: true }, images, settings);
    for (const flag of argv.filter((a) => a.startsWith('--'))) expect(help).toContain(flag);
  });

  it('leaves already-hyphenated v4 options alone', () => {
    expect(writeFlashArgv('v4', { port: 'COM5', noStub: true }, images)).toContain('--no-stub');
  });

  it('omits flash settings it was not given, so the image header decides', () => {
    expect(writeFlashArgv('v5', { port: 'COM5' }, images)).toEqual([
      '--port',
      'COM5',
      'write-flash',
      '0x1000',
      'bootloader.bin',
      '0x10000',
      'app.bin',
    ]);
  });
});

describe('erase and identify', () => {
  it('never passes --force, which would override the secure-boot refusal', () => {
    expect(eraseFlashArgv('v5', conn)).not.toContain('--force');
    expect(eraseFlashArgv('v4', conn).slice(-1)).toEqual(['erase_flash']);
    expect(eraseFlashArgv('v5', conn).slice(-1)).toEqual(['erase-flash']);
  });

  it('identifies the chip with flash-id / flash_id', () => {
    expect(flashIdArgv('v5', { port: 'COM5' })).toEqual(['--port', 'COM5', 'flash-id']);
    expect(flashIdArgv('v4', { port: 'COM5' })).toEqual(['--port', 'COM5', 'flash_id']);
  });
});

describe('idf.py', () => {
  const p = { project: 'C:\\p\\hello world', buildDir: 'C:\\p\\hello world\\build' };

  it('puts -C and -B before the action, as idf.py --help lists them as global options', () => {
    expect(idfBuildArgv(p)).toEqual(['-C', p.project, '-B', p.buildDir, 'build']);
    const help = idfFixture('idf-help.stdout.txt');
    expect(help).toContain('-C, --project-dir PATH');
    expect(help).toContain('-B, --build-dir PATH');
  });

  it('passes --preview only when asked, before set-target', () => {
    expect(idfSetTargetArgv(p, 'esp32s3', false)).toEqual([
      '-C',
      p.project,
      '-B',
      p.buildDir,
      'set-target',
      'esp32s3',
    ]);
    expect(idfSetTargetArgv(p, 'esp32h4', true)).toEqual([
      '-C',
      p.project,
      '-B',
      p.buildDir,
      '--preview',
      'set-target',
      'esp32h4',
    ]);
  });

  it('asks size for json2 written to a file, flags verified in size --help', () => {
    expect(idfSizeArgv(p, 'out.json').slice(-5)).toEqual([
      'size',
      '--format',
      'json2',
      '--output-file',
      'out.json',
    ]);
    const help = idfFixture('idf-help-size.stdout.txt');
    expect(help).toContain('json2');
    expect(help).toContain('--output-file');
  });
});

describe('flash plans from flasher_args.json', () => {
  let root: string;
  let build: string;

  beforeAll(async () => {
    root = await tempDir('espidf-plan-');
    build = await makeBuild(await makeProject(root));
  });
  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('reads the recorded file into offsets, settings and reset modes in canonical spelling', async () => {
    const plan = await loadFlashPlan(build, realIdfFs, path);
    expect(plan.chip).toBe('esp32');
    expect(plan.settings).toEqual({ flashMode: 'dio', flashSize: '2MB', flashFreq: '40m' });
    expect(plan.before).toBe('default-reset');
    expect(plan.after).toBe('hard-reset');
    expect(plan.noStub).toBe(false);
    expect(plan.images.map((i) => [i.offset, path.relative(build, i.file)])).toEqual([
      [0x1000, path.join('bootloader', 'bootloader.bin')],
      [0x10000, 'hello_world.bin'],
      [0x8000, path.join('partition_table', 'partition-table.bin')],
    ]);
    expect(plan.images[1]?.bytes).toBe(0x21660);
  });

  it('refuses a project built for flash encryption', async () => {
    const raw = JSON.parse(idfFixture('flasher_args.json')) as Record<
      string,
      { encrypted?: string }
    >;
    if (raw.app) raw.app.encrypted = 'true';
    const dir = await tempDir('espidf-enc-');
    await fs.writeFile(path.join(dir, 'flasher_args.json'), JSON.stringify(raw));
    await expect(loadFlashPlan(dir, realIdfFs, path)).rejects.toMatchObject({
      code: 'NEVER_ALLOWED',
    });
    await fs.rm(dir, { recursive: true, force: true });
  });

  // The dangerous case: a first plaintext flash marks no image encrypted, and the
  // bootloader burns the eFuses on the board's first boot.
  it.each([
    [{ SECURE_FLASH_ENC_ENABLED: true }, 'SECURE_FLASH_ENC_ENABLED'],
    [{ SECURE_BOOT_V2_ENABLED: true }, 'SECURE_BOOT_V2_ENABLED'],
    [{ CONFIG_SECURE_DISABLE_ROM_DL_MODE: true }, 'SECURE_DISABLE_ROM_DL_MODE'],
  ])(
    'refuses a build configured with %o, though no image is marked encrypted',
    async (config, name) => {
      const project = await makeProject(await tempDir('espidf-secure-'));
      const secured = await makeBuild(project, config);
      await expect(loadFlashPlan(secured, realIdfFs, path)).rejects.toMatchObject({
        code: 'NEVER_ALLOWED',
        details: { options: [name] },
      });
    },
  );

  it('refuses a build whose configuration cannot be read, since the answer is unknown', async () => {
    const project = await makeProject(await tempDir('espidf-noconfig-'));
    const bare = await makeBuild(project);
    await fs.rm(path.join(bare, 'config', 'sdkconfig.json'));
    await expect(loadFlashPlan(bare, realIdfFs, path)).rejects.toMatchObject({
      code: 'ARTIFACT_INVALID',
      message: expect.stringContaining('sdkconfig.json'),
    });
  });

  it('holds a project flash to the same layout rules as raw images', () => {
    const at = (offset: number, file: string, bytes = 16) => ({ offset, file, bytes });
    expect(() => assertImageLayout([at(0x10000, 'app.bin')])).not.toThrow();
    expect(() => assertImageLayout([at(4097, 'app.bin')])).toThrow(/not a usable flash offset/);
    expect(() => assertImageLayout([at(0x10000, 'app.elf')])).toThrow(/not a raw flash image/);
    expect(() => assertImageLayout([at(0x10000, 'app.uf2')])).toThrow(/not a raw flash image/);
    expect(() => assertImageLayout([at(0x10000, 'empty.bin', 0)])).toThrow(/not a raw flash image/);
    expect(() =>
      assertImageLayout([at(0x1000, 'boot.bin', 0x8000), at(0x8000, 'table.bin')]),
    ).toThrow(/overlaps/);
  });

  it('refuses esptool arguments it does not understand instead of passing them on', async () => {
    const raw = JSON.parse(idfFixture('flasher_args.json')) as { write_flash_args: string[] };
    raw.write_flash_args.push('--encrypt');
    const dir = await tempDir('espidf-args-');
    await fs.writeFile(path.join(dir, 'flasher_args.json'), JSON.stringify(raw));
    await expect(loadFlashPlan(dir, realIdfFs, path)).rejects.toMatchObject({
      code: 'NEVER_ALLOWED',
    });
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('refuses an image path that climbs out of the build directory', async () => {
    const dir = await tempDir('espidf-escape-');
    // A clean configuration, so the refusal can only be about the path.
    await fs.mkdir(path.join(dir, 'config'));
    await fs.writeFile(path.join(dir, 'config', 'sdkconfig.json'), '{"SECURE_BOOT": false}');
    await fs.writeFile(
      path.join(dir, 'flasher_args.json'),
      JSON.stringify({ flash_files: { '0x1000': '../../secret.bin' } }),
    );
    await expect(loadFlashPlan(dir, realIdfFs, path)).rejects.toMatchObject({
      code: 'ARTIFACT_INVALID',
    });
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('refuses a flash image reached through a symlink outside buildDir', async (ctx) => {
    const dir = await tempDir('espidf-sym-');
    const outside = await tempDir('espidf-outside-');
    const secret = path.join(outside, 'secret.bin');
    await fs.writeFile(secret, 'secret');
    await fs.mkdir(path.join(dir, 'config'));
    await fs.writeFile(path.join(dir, 'config', 'sdkconfig.json'), '{"SECURE_BOOT": false}');
    try {
      await fs.symlink(secret, path.join(dir, 'secret.bin'), 'file');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        ctx.skip('This host cannot create file symlinks without extra rights.');
      }
      throw err;
    }
    await fs.writeFile(
      path.join(dir, 'flasher_args.json'),
      JSON.stringify({ flash_files: { '0x1000': 'secret.bin' } }),
    );
    await expect(loadFlashPlan(dir, realIdfFs, path)).rejects.toMatchObject({
      code: 'ARTIFACT_INVALID',
    });
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('says to build first when there is no flasher_args.json', async () => {
    await expect(loadFlashPlan(path.join(root, 'nope'), realIdfFs, path)).rejects.toMatchObject({
      code: 'ARTIFACT_INVALID',
      remediation: expect.arrayContaining(['Build it first with esp_build.']),
    });
  });

  it('parses hex and decimal offsets and nothing else', () => {
    expect(parseOffset('0x10000')).toBe(0x10000);
    expect(parseOffset('4096')).toBe(4096);
    expect(parseOffset('0x1000; rm')).toBeUndefined();
    expect(parseOffset('-1')).toBeUndefined();
  });
});
