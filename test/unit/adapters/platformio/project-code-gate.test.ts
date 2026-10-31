/**
 * The gate in front of project code, at the level of the tools.
 *
 * Asserting on which `pio run` calls did not happen is the point: refusing with the
 * right code proves nothing if the build also ran. Scripted subprocess throughout.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PioEnvironment } from '../../../../src/adapters/platformio/config.js';
import { assertSafeUploadSettings } from '../../../../src/adapters/platformio/config.js';
import { NOT_COVERED } from '../../../../src/adapters/platformio/project-code.js';
import type { FakeReply } from '../../../helpers/fake-runner.js';
import {
  call,
  configJson,
  createHarness,
  envSection,
  fixture,
  runCalls,
  scriptedRunner,
  stubPio,
  tempDir,
  UNO_CONFIG,
  uploadCalls,
} from './helpers.js';

let root: string;
let pioPath: string;
let project: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-pio-gate-');
  pioPath = await stubPio(root);
  project = path.join(root, 'proj');
  await fs.mkdir(project);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const success: FakeReply = { stdout: fixture('run-uno-success.stdout.txt') };

function harness(config: string, configOverrides?: Record<string, unknown>) {
  return createHarness({
    pioPath,
    projectRoots: [root],
    runner: scriptedRunner(config, success),
    ...(configOverrides ? { configOverrides } : {}),
  });
}

const uno = (extra: Record<string, unknown> = {}) =>
  configJson(envSection('uno', { platform: 'atmelavr', board: 'uno', ...extra }));

describe('pio_build with a git lib_deps', () => {
  const git = uno({ lib_deps: ['https://github.com/someone/lib.git'] });

  it('refuses before anything runs, and runs once confirmed', async () => {
    const h = harness(git);
    const refused = await call(h, 'pio_build', { dir: project });
    expect(refused.envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(refused.envelope.error?.message).toContain(
      'lib_deps = https://github.com/someone/lib.git',
    );
    expect(runCalls(h)).toEqual([]);

    const ok = await call(harness(git), 'pio_build', { dir: project, confirm: true });
    expect(ok.envelope.ok).toBe(true);
  });
});

describe('pio_build', () => {
  const risky = uno({ extra_scripts: ['pre:gen.py'], build_flags: ['!echo -DX'] });

  it('refuses before anything runs, naming each option and value', async () => {
    const h = harness(risky);
    const { envelope } = await call(h, 'pio_build', { dir: project });

    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(envelope.error?.message).toContain('extra_scripts = pre:gen.py');
    expect(envelope.error?.message).toContain('build_flags = !echo -DX');
    expect(envelope.error?.message).toContain('run as code on this computer');
    expect(envelope.error?.hint).toContain('Libraries can run');
    expect(envelope.error?.remediation?.join(' ')).toContain('confirm: true');
    expect(envelope.error?.details?.findings).toHaveLength(2);
    expect(runCalls(h)).toEqual([]);
  });

  it('runs on confirm: true, and says what ran', async () => {
    const h = harness(risky);
    const { envelope, summary } = await call(h, 'pio_build', { dir: project, confirm: true });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.success).toBe(true);
    expect(envelope.data?.projectCode).toHaveLength(2);
    expect(runCalls(h)).toHaveLength(1);
    expect(summary).toContain('ran as code on this computer');
    expect(summary).toContain('pre:gen.py');
    expect(summary).toContain('Libraries can run');
  });

  it('asks nothing of an ordinary project, and still does not claim it is clean', async () => {
    const h = harness(UNO_CONFIG);
    const { envelope, summary } = await call(h, 'pio_build', { dir: project });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.projectCode).toEqual([]);
    expect(runCalls(h)).toHaveLength(1);
    expect(summary).toContain(NOT_COVERED);
  });

  it('a dry run reports the findings and runs nothing', async () => {
    const h = harness(risky);
    const { envelope, summary } = await call(h, 'pio_build', { dir: project, dryRun: true });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.executed).toBe(false);
    expect(envelope.data?.success).toBe(false);
    expect(envelope.data?.projectCode).toHaveLength(2);
    expect(runCalls(h)).toEqual([]);
    expect(summary).toContain('Nothing was built');
    expect(summary).toContain('build_flags = !echo -DX');
    expect(summary).toContain('Libraries can run');
  });

  it('a dry run on an ordinary project runs nothing either', async () => {
    const h = harness(UNO_CONFIG);
    const { envelope } = await call(h, 'pio_build', { dir: project, dryRun: true });
    expect(envelope.data?.executed).toBe(false);
    expect(runCalls(h)).toEqual([]);
  });

  it('dryRun wins over confirm: reporting never runs anything', async () => {
    const h = harness(risky);
    await call(h, 'pio_build', { dir: project, dryRun: true, confirm: true });
    expect(runCalls(h)).toEqual([]);
  });

  it('is not gated by an environment it will not build', async () => {
    const config = configJson(
      envSection('clean', { board: 'uno' }),
      envSection('scripted', { board: 'uno', extra_scripts: ['x.py'] }),
    );
    const h = harness(config);
    expect((await call(h, 'pio_build', { dir: project, env: 'clean' })).envelope.ok).toBe(true);
    const refused = await call(h, 'pio_build', { dir: project, env: 'scripted' });
    expect(refused.envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
  });

  it('covers every environment of an allEnvs build, before building any', async () => {
    const config = configJson(
      envSection('clean', { board: 'uno' }),
      envSection('scripted', { board: 'uno', extra_scripts: ['x.py'] }),
    );
    const h = harness(config);
    const { envelope } = await call(h, 'pio_build', { dir: project, allEnvs: true });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(runCalls(h)).toEqual([]);
  });

  it('does not ask about an upload_command, which a build never runs', async () => {
    const h = harness(uno({ upload_protocol: 'custom', upload_command: 'mytool $SOURCE' }));
    expect((await call(h, 'pio_build', { dir: project })).envelope.ok).toBe(true);
  });

  it('a confirmation does not reach past the targets check', async () => {
    const h = harness(uno({ targets: ['fuses'], extra_scripts: ['x.py'] }));
    const { envelope } = await call(h, 'pio_build', { dir: project, confirm: true });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(runCalls(h)).toEqual([]);
  });

  it('honours the policy switch, and still reports what ran', async () => {
    const h = harness(risky, { safety: { confirm: 'never' } });
    const { envelope, summary } = await call(h, 'pio_build', { dir: project });
    expect(envelope.ok).toBe(true);
    expect(summary).toContain('ran as code on this computer');
  });

  it('keeps its tier and declares both inputs, which the SDK would otherwise strip', () => {
    const tool = harness(UNO_CONFIG).tools.get('pio_build');
    const schema = tool?.config.inputSchema as { shape: Record<string, unknown> } | undefined;
    expect(schema?.shape.confirm).toBeDefined();
    expect(schema?.shape.dryRun).toBeDefined();
    expect(tool?.config.annotations?.destructiveHint).toBe(false);
    expect(tool?.config.description).toContain('Libraries can run build scripts');
  });
});

describe('pio_upload', () => {
  const args = { port: 'COM250' };
  const scripted = uno({ upload_protocol: 'arduino', extra_scripts: ['post:x.py'] });
  const customCommand = uno({ upload_protocol: 'custom', upload_command: 'mytool $SOURCE' });

  it('refuses before the build, and takes no lease', async () => {
    const h = harness(scripted);
    const { envelope } = await call(h, 'pio_upload', { ...args, dir: project });

    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(envelope.error?.message).toContain('extra_scripts = post:x.py');
    expect(envelope.error?.message).toContain('run as code on this computer');
    expect(runCalls(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });

  it('builds and uploads on confirm: true, and says what ran', async () => {
    const h = harness(scripted);
    const { envelope, summary } = await call(h, 'pio_upload', {
      ...args,
      dir: project,
      confirm: true,
    });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.projectCode).toHaveLength(1);
    expect(uploadCalls(h)).toHaveLength(1);
    expect(summary).toContain('ran as code on this computer');
    expect(summary).toContain('Libraries can run');
  });

  it('asks nothing of an ordinary project', async () => {
    const h = harness(uno({ upload_protocol: 'arduino' }));
    const { envelope, summary } = await call(h, 'pio_upload', { ...args, dir: project });
    expect(envelope.ok).toBe(true);
    expect(uploadCalls(h)).toHaveLength(1);
    expect(summary).toContain('Libraries can run');
  });

  it('a dry run reports the findings and runs nothing', async () => {
    const h = harness(scripted);
    const { envelope, summary } = await call(h, 'pio_upload', {
      ...args,
      dir: project,
      dryRun: true,
    });

    expect(envelope.data?.executed).toBe(false);
    expect(envelope.data?.projectCode).toHaveLength(1);
    expect(summary).toContain('post:x.py');
    expect(summary).toContain('confirm: true');
    expect(runCalls(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });

  it('refuses a custom upload_command without confirmation', async () => {
    const h = harness(customCommand);
    const { envelope } = await call(h, 'pio_upload', { ...args, dir: project });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(envelope.error?.message).toContain('upload_command = mytool $SOURCE');
    expect(runCalls(h)).toEqual([]);
  });

  it('runs a custom upload_command once confirmed', async () => {
    const h = harness(customCommand);
    const { envelope } = await call(h, 'pio_upload', { ...args, dir: project, confirm: true });
    expect(envelope.ok).toBe(true);
    expect(uploadCalls(h)).toHaveLength(1);
  });

  it('treats upload_command the same when the protocol is not custom', async () => {
    const h = harness(uno({ upload_protocol: 'arduino', upload_command: 'mytool' }));
    const { envelope } = await call(h, 'pio_upload', { ...args, dir: project });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
  });

  it('confirm cannot allow a destructive command', async () => {
    const h = harness(uno({ upload_protocol: 'custom', upload_command: 'nrfjprog --rbp ALL' }));
    for (const extra of [{ confirm: true }, { dryRun: true }, {}]) {
      const { envelope } = await call(h, 'pio_upload', { ...args, dir: project, ...extra });
      expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    }
    expect(runCalls(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });

  it('sees a destructive line past the first of a multi-line command', async () => {
    const h = harness(
      uno({
        upload_protocol: 'custom',
        upload_command: 'mytool $SOURCE\nesptool.py erase_region 0 4096',
      }),
    );
    const { envelope } = await call(h, 'pio_upload', { ...args, dir: project, confirm: true });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
  });

  it('sees all of a command that arrives as a list', async () => {
    const h = harness(
      uno({ upload_protocol: 'custom', upload_command: ['mytool', 'nrfjprog --recover'] }),
    );
    const { envelope } = await call(h, 'pio_upload', { ...args, dir: project, confirm: true });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
  });

  it('describes the gate and its limit', () => {
    const tool = harness(UNO_CONFIG).tools.get('pio_upload');
    expect(tool?.config.description).toContain('Libraries can run build');
    expect(tool?.config.description).toContain('confirm: true');
  });
});

describe('destructive upload settings', () => {
  const env = (uploadCommand: string): PioEnvironment => ({
    name: 'x',
    frameworks: [],
    targets: [],
    uploadFlags: [],
    extraScripts: [],
    options: {},
    uploadCommand,
  });

  it.each([
    'nrfjprog --rbp ALL',
    'nrfjprog --rbp=ALL -f nrf52',
    'nrfjprog --eraseall',
    'nrfjprog --eraseuicr',
    'nrfjprog --erasepage 0x0',
    'nrfjprog --qspieraseall',
    'nrfjprog --program a.hex --sectoranduicrerase',
    'nrfjprog --recover',
    'nrfutil device recover',
    'nrfutil device protection-set All',
    'nrfutil device erase',
    'esptool.py erase_region 0x0 0x1000',
    'esptool.py erase-region 0x0 0x1000',
    'esptool.py erase_flash',
    'esptool --erase-all write_flash 0 a.bin',
    'espsecure.py sign_data',
    'openocd -c "stm32f1x mass_erase 0"',
    'openocd -c "flash erase_sector 0 0 last"',
    'openocd -c "stm32f2x unlock 0"',
    'openocd -c "flash protect 0 0 last on"',
    'dfu-util -s 0x08000000:mass-erase:force -D a.bin',
    'STM32_Programmer_CLI -c port=SWD -e all',
    'STM32_Programmer_CLI -c port=SWD -ob RDP=0xCC',
    'STM32_Programmer_CLI -c port=SWD --optionbytes displ',
    'STM32_Programmer_CLI -rdu',
    'st-flash erase',
    'pyocd erase --chip',
    'probe-rs erase --chip nRF52840',
    'picotool erase',
    'picotool otp set 0x0 1',
    'avrdude --chip-erase',
    'NRFJPROG --RBP ALL',
  ])('refuses %j', (command) => {
    expect(() => assertSafeUploadSettings(env(command))).toThrow(/Nothing was built or written/);
  });

  it.each([
    'avrdude -c arduino -p m328p -U flash:w:$SOURCE:i',
    'esptool.py --chip esp32 --before default_reset write_flash 0x0 $SOURCE',
    'openocd -f board.cfg -c "program $SOURCE verify reset exit"',
    'nrfjprog --program $SOURCE --verify --reset',
    'picotool load $SOURCE',
    'st-flash write $SOURCE 0x8000000',
    'python tools/flash.py $SOURCE',
    'pyocd flash $SOURCE',
  ])('lets %j through to the confirmation', (command) => {
    expect(() => assertSafeUploadSettings(env(command))).not.toThrow();
  });
});
