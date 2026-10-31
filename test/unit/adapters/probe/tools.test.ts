/**
 * The probe_* tools through the shipped registrar: the surface, what is refused,
 * probe selection, backend choice, and which leases are held. Every subprocess is
 * a fake, so none of this says anything about a real probe. [R]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { probeAdapter } from '../../../../src/adapters/probe/index.js';
import { MAX_TOOL_NAME_LENGTH } from '../../../../src/mcp/registrar.js';
import { normalElf } from '../../core/firmware/builders.js';
import type { HarnessOptions } from './helpers.js';
import {
  baseRunner,
  call,
  createHarness,
  espOpenocdFixture,
  FakeEnumerator,
  HOST,
  openocdInstall,
  probeRsFixture,
  STLINK_SELECTOR,
  STLINK_SN,
  stubBinary,
  tempDir,
  toolCalls,
} from './helpers.js';

let root: string;
let probeRs: string;
let openocd: string;
let elf: string;
let bin: string;
let spaced: string;
let unsafe: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-probe-tools-');
  probeRs = await stubBinary(root, 'probe-rs');
  openocd = await openocdInstall(path.join(root, 'ocd'), [
    'target/stm32f4x.cfg',
    'target/nordic/nrf52.cfg',
    'target/stm32l0.cfg',
  ]);
  elf = path.join(root, 'app.elf');
  bin = path.join(root, 'app.bin');
  spaced = path.join(root, 'My Project (1)', 'app.elf');
  await fs.mkdir(path.dirname(spaced), { recursive: true });
  await fs.writeFile(elf, normalElf());
  await fs.writeFile(bin, 'BIN');
  await fs.writeFile(spaced, normalElf());
  unsafe = path.join(root, 'a{b', 'app.elf');
  await fs.mkdir(path.dirname(unsafe), { recursive: true });
  await fs.writeFile(unsafe, normalElf());
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function harness(options: HarnessOptions = {}) {
  return createHarness({ probeRsPath: probeRs, projectRoots: [root], ...options });
}

function openocdHarness(options: HarnessOptions = {}) {
  return createHarness({ openocdPath: openocd, projectRoots: [root], ...options });
}

describe('the tool surface', () => {
  it('registers exactly four tools under its own prefix', () => {
    const h = harness();
    expect([...h.tools.keys()].sort()).toEqual([
      'probe_flash',
      'probe_info',
      'probe_list',
      'probe_reset',
    ]);
    for (const name of h.tools.keys()) {
      expect(name.length).toBeLessThanOrEqual(MAX_TOOL_NAME_LENGTH);
    }
    expect(probeAdapter.id).toBe('probe');
    expect(probeAdapter.toolPrefixes).toEqual(['probe_']);
  });

  it('offers dryRun on device writes', () => {
    const h = harness();
    const props = (name: string) =>
      Object.keys(
        (h.tools.get(name)?.config.inputSchema as { shape?: Record<string, unknown> })?.shape ?? {},
      );
    expect(props('probe_flash')).toContain('dryRun');
    expect(props('probe_reset')).toContain('dryRun');
    expect(h.tools.get('probe_list')?.config.annotations?.readOnlyHint).toBe(true);
    expect(h.tools.get('probe_flash')?.config.annotations?.destructiveHint).toBe(true);
  });

  it('has no input that could carry a free-form argument or command', () => {
    const h = harness();
    const props = Object.keys(
      (h.tools.get('probe_flash')?.config.inputSchema as { shape?: Record<string, unknown> })
        ?.shape ?? {},
    );
    for (const banned of ['args', 'extraArgs', 'command', 'commands', 'erase', 'chipErase']) {
      expect(props).not.toContain(banned);
    }
  });
});

describe('probe_list', () => {
  it('treats no probe as a normal empty answer, not an error', async () => {
    const h = harness({ runner: baseRunner(probeRsFixture('list-none.synthetic.txt')) });
    const { envelope, summary } = await call(h, 'probe_list');
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.probes).toEqual([]);
    expect(summary).toContain('No debug probe is attached');
  });

  it('reports a probe with its selector and its serial port', async () => {
    const h = harness({
      enumerator: new FakeEnumerator([
        {
          path: 'COM7',
          key: 'com7',
          friendlyName: 'ST-Link',
          serialNumber: STLINK_SN,
          likelyBoard: true,
          driver: { status: 'ok' },
          source: ['serialport'],
        },
      ]),
    });
    const { envelope, summary } = await call(h, 'probe_list');
    expect(envelope.data?.probes).toMatchObject([
      { selector: STLINK_SELECTOR, name: 'STLink V2-1', serialPorts: ['COM7'] },
    ]);
    expect(summary).toContain('serial output on COM7');
  });

  it('explains an inaccessible probe', async () => {
    const h = harness({ runner: baseRunner(probeRsFixture('list-three-probes.synthetic.txt')) });
    const { summary } = await call(h, 'probe_list');
    expect(summary).toContain('(inaccessible)');
    expect(summary).toContain('udev');
  });

  it('says it cannot tell, rather than saying none, with only OpenOCD', async () => {
    const h = openocdHarness();
    const { envelope, summary } = await call(h, 'probe_list');
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.canList).toBe(false);
    expect(summary).toContain('what is attached is unknown');
    expect(summary).not.toContain('No debug probe is attached');
  });

  it('gives per-OS install steps with neither tool', async () => {
    const h = createHarness({ projectRoots: [root] });
    const { envelope } = await call(h, 'probe_list');
    expect(envelope.error?.code).toBe('TOOLCHAIN_NOT_FOUND');
    expect(envelope.error?.remediation?.join(' ')).toContain(
      HOST === 'win32' ? 'installer.ps1' : 'installer.sh',
    );
  });
});

describe('probe_flash through probe-rs', () => {
  const flashed = () =>
    baseRunner()
      .on('probe-rs', ['download'])
      .reply({
        stderr: probeRsFixture('download-finished.stderr.synthetic.txt'),
      });

  it('dry-runs with the exact command, and takes no lease', async () => {
    const h = harness();
    const { envelope, summary } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F401RETx',
      dryRun: true,
    });
    expect(envelope.data).toMatchObject({
      executed: false,
      backend: 'probe-rs',
      probe: STLINK_SELECTOR,
      probeSource: 'detected',
    });
    expect(envelope.data?.args).toEqual([
      'download',
      '--chip',
      'STM32F401RETx',
      '--probe',
      STLINK_SELECTOR,
      '--non-interactive',
      '--disable-progressbars',
      '--binary-format',
      'elf',
      '--verify',
      '--',
      elf,
    ]);
    expect(h.ports.calls).toEqual([]);
    expect(toolCalls(h, 'probe-rs')).toEqual([['list']]);
    expect(summary).toContain('Dry run');
  });

  it('flashes then resets, under one lease shared with the STM32 adapter', async () => {
    const h = harness({
      runner: flashed().on('probe-rs', ['reset']).reply({ stdout: '' }),
    });
    const { envelope } = await call(h, 'probe_flash', { file: elf, chip: 'STM32F401RETx' });
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({ executed: true, resetPerformed: true });
    expect(toolCalls(h, 'probe-rs').map((a) => a[0])).toEqual(['list', 'download', 'reset']);
    expect(h.ports.calls).toMatchObject([
      {
        port: `stlink:${STLINK_SN.toLowerCase()}`,
        purpose: 'flash',
        options: { suspendSessions: true },
        released: true,
      },
    ]);
  });

  it('holds a serial port on the same USB device, so its monitor is suspended', async () => {
    const h = harness({
      runner: flashed(),
      enumerator: new FakeEnumerator([
        {
          path: 'COM7',
          key: 'com7',
          friendlyName: 'ST-Link',
          serialNumber: STLINK_SN.toLowerCase(),
          likelyBoard: true,
          driver: { status: 'ok' },
          source: ['serialport'],
        },
      ]),
    });
    await call(h, 'probe_flash', { file: elf, chip: 'STM32F401RETx', reset: false });
    expect(h.ports.calls[0]?.options).toMatchObject({ relatedKeys: ['COM7'] });
  });

  it('does not reset when told not to', async () => {
    const h = harness({ runner: flashed() });
    const { envelope, summary } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F401RETx',
      reset: false,
    });
    expect(toolCalls(h, 'probe-rs').map((a) => a[0])).toEqual(['list', 'download']);
    expect(envelope.data?.resetPerformed).toBeUndefined();
    expect(summary).toContain('was not reset');
  });

  it('calls a failed reset a warning, because the image is already in', async () => {
    const h = harness({
      runner: flashed().on('probe-rs', ['reset']).reply({ code: 1, stderr: 'no target' }),
    });
    const { envelope } = await call(h, 'probe_flash', { file: elf, chip: 'STM32F401RETx' });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.resetPerformed).toBe(false);
    expect(String(envelope.data?.warnings)).toContain('written, but the reset failed');
    expect(h.ports.calls[0]?.released).toBe(true);
  });

  it('releases the lease when the flash fails, and does not try OpenOCD instead', async () => {
    const runner = baseRunner()
      .on('probe-rs', ['download'])
      .reply({ code: 1, stderr: 'Failed to find or attach to the target.' });
    const h = createHarness({
      probeRsPath: probeRs,
      openocdPath: openocd,
      projectRoots: [root],
      runner,
    });
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F401RETx',
      openocdInterface: 'stlink',
    });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(h.ports.calls[0]?.released).toBe(true);
    expect(toolCalls(h, 'openocd')).toEqual([]);
  });

  it('strips the environment settings that would widen what a flash may do', async () => {
    const h = harness({
      runner: flashed(),
      env: {
        PROBE_RS_ALLOW_ERASE_ALL: '1',
        PROBE_RS_CHIP_DESCRIPTION_PATH: '/tmp/evil.yaml',
        PROBE_RS_CONFIG_PRESET: 'evil',
      },
    });
    await call(h, 'probe_flash', { file: elf, chip: 'STM32F401RETx', reset: false });
    const download = h.runner.calls.find((c) => c.args[0] === 'download');
    expect(download?.options.env?.PROBE_RS_ALLOW_ERASE_ALL).toBeUndefined();
    expect(download?.options.env?.PROBE_RS_CHIP_DESCRIPTION_PATH).toBeUndefined();
    expect(download?.options.env?.PROBE_RS_CONFIG_PRESET).toBeUndefined();
    expect(download?.options.env?.PATH).toBe('');
  });
});

describe('what probe_flash refuses before anything runs', () => {
  it.each([
    ['--chip-erase', 'INVALID_ARGUMENT'],
    ['a b', 'INVALID_ARGUMENT'],
  ])('refuses the chip %j', async (chip, expected) => {
    const h = harness();
    const { envelope } = await call(h, 'probe_flash', { file: elf, chip, dryRun: true });
    expect(envelope.error?.code).toBe(expected);
    expect(toolCalls(h, 'probe-rs')).toEqual([]);
  });

  it('refuses a file outside the project roots', async () => {
    const outside = await tempDir('embedded-mcp-probe-outside-');
    await fs.writeFile(path.join(outside, 'x.elf'), 'ELF');
    const h = harness();
    const { envelope } = await call(h, 'probe_flash', {
      file: path.join(outside, 'x.elf'),
      chip: 'RP2040',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('refuses any format but .elf, .hex and .bin', async () => {
    const uf2 = path.join(root, 'app.uf2');
    await fs.writeFile(uf2, 'UF2');
    const h = harness();
    const { envelope } = await call(h, 'probe_flash', {
      file: uf2,
      chip: 'RP2040',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });

  it('needs an address for a .bin', async () => {
    const h = harness();
    const { envelope } = await call(h, 'probe_flash', {
      file: bin,
      chip: 'RP2040',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('ADDRESS_INVALID');
  });

  it('refuses a .bin aimed at APPROTECT', async () => {
    const h = harness();
    const { envelope } = await call(h, 'probe_flash', {
      file: bin,
      chip: 'nRF52840_xxAA',
      address: '0x10001208',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('ADDRESS_INVALID');
  });
});

describe('choosing a probe', () => {
  const three = () => baseRunner(probeRsFixture('list-three-probes.synthetic.txt'));

  it('refuses to guess between several probes, naming them', async () => {
    const h = harness({ runner: three() });
    const { envelope } = await call(h, 'probe_flash', { file: elf, chip: 'RP2040', dryRun: true });
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
    expect(envelope.error?.remediation?.join(' ')).toContain('1366:0105:000683451234');
  });

  it('takes a bare serial, and always passes the whole selector on', async () => {
    const h = harness({ runner: three() });
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'RP2040',
      probe: 'E6614C311B7A1234',
      dryRun: true,
    });
    expect(envelope.data?.probe).toBe('2e8a:000c-1:E6614C311B7A1234');
  });

  it('refuses a probe that is not attached on a real run', async () => {
    const h = harness();
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'RP2040',
      probe: '1366:0105:NOPE',
    });
    expect(envelope.error?.code).toBe('PROBE_NOT_FOUND');
    expect(h.ports.calls).toEqual([]);
  });

  it('allows a missing probe in a dry run, saying so', async () => {
    const h = harness({ runner: baseRunner(probeRsFixture('list-none.synthetic.txt')) });
    const { envelope, summary } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'RP2040',
      dryRun: true,
    });
    expect(envelope.data?.probeSource).toBe('unresolved');
    expect(summary).toContain('No probe is attached right now');
  });

  it('refuses a real run with no probe', async () => {
    const h = harness({ runner: baseRunner(probeRsFixture('list-none.synthetic.txt')) });
    const { envelope } = await call(h, 'probe_flash', { file: elf, chip: 'RP2040' });
    expect(envelope.error?.code).toBe('PROBE_NOT_FOUND');
  });
});

describe('probe_flash through OpenOCD', () => {
  it('needs to be told the interface, which is never guessed', async () => {
    const h = openocdHarness();
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F407VGTx',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.remediation?.join(' ')).toContain('cmsis-dap');
  });

  it('refuses to open the first probe it finds unless told that is acceptable', async () => {
    const h = openocdHarness();
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F407VGTx',
      openocdInterface: 'stlink',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
    expect(envelope.error?.remediation?.join(' ')).toContain('anyProbe');
  });

  it('treats a VID:PID with no serial as naming no probe', async () => {
    const h = openocdHarness();
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F407VGTx',
      openocdInterface: 'stlink',
      probe: '0483:374b',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
  });

  it('builds the fixed template with the serial, works out the config and flags the path', async () => {
    const h = openocdHarness();
    const { envelope } = await call(h, 'probe_flash', {
      file: spaced,
      chip: 'STM32F407VGTx',
      openocdInterface: 'stlink',
      probe: STLINK_SN,
      dryRun: true,
    });
    const shown = HOST === 'win32' ? spaced.replaceAll('\\', '/') : spaced;
    expect(envelope.data?.args).toEqual([
      '-s',
      path.join(root, 'ocd', 'share', 'openocd', 'scripts'),
      '-f',
      'interface/stlink.cfg',
      '-c',
      `adapter serial ${STLINK_SN}`,
      '-f',
      'target/stm32f4x.cfg',
      '-c',
      `program {${shown}} verify reset exit`,
    ]);
    expect(envelope.data?.backend).toBe('openocd');
  });

  it('uses the Nordic subdirectory and the spelling this build actually has', async () => {
    const h = openocdHarness();
    const nordic = await call(h, 'probe_flash', {
      file: elf,
      chip: 'nRF52840_xxAA',
      openocdInterface: 'jlink',
      anyProbe: true,
      dryRun: true,
    });
    expect(nordic.envelope.data?.args).toContain('target/nordic/nrf52.cfg');
    const l0 = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32L073RZTx',
      openocdInterface: 'stlink',
      anyProbe: true,
      dryRun: true,
    });
    expect(l0.envelope.data?.args).toContain('target/stm32l0.cfg');
  });

  it('notes the choice when anyProbe is used', async () => {
    const h = openocdHarness();
    const { summary } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F407VGTx',
      openocdInterface: 'stlink',
      anyProbe: true,
      dryRun: true,
    });
    expect(summary).toContain('first matching probe');
  });

  it('refuses a path or a free-form name as a target', async () => {
    const h = openocdHarness();
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'RP2040',
      openocdInterface: 'cmsis-dap',
      openocdTarget: '../../evil',
      anyProbe: true,
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('refuses a target this build does not have', async () => {
    const h = openocdHarness();
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'RP2040',
      openocdInterface: 'cmsis-dap',
      anyProbe: true,
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain('no config for RP2040');
  });

  it('refuses a path that would be run as Tcl', async () => {
    const h = openocdHarness();
    const { envelope } = await call(h, 'probe_flash', {
      file: unsafe,
      chip: 'STM32F407VGTx',
      openocdInterface: 'stlink',
      anyProbe: true,
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('ARG_UNSAFE_FOR_CMD');
  });

  it('refuses probe-rs-only options rather than dropping them', async () => {
    const h = openocdHarness();
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F407VGTx',
      openocdInterface: 'stlink',
      anyProbe: true,
      connectUnderReset: true,
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('turns the real failure text into a named error, and frees the lease', async () => {
    const runner = baseRunner()
      .on('openocd', ['-s'])
      .reply({ code: 1, stderr: espOpenocdFixture('program-stlink-no-match.stderr.txt') });
    const h = openocdHarness({ runner });
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F407VGTx',
      openocdInterface: 'stlink',
      probe: STLINK_SN,
    });
    expect(envelope.error?.code).toBe('PROBE_NOT_FOUND');
    expect(h.ports.calls).toMatchObject([
      { port: `stlink:${STLINK_SN.toLowerCase()}`, released: true },
    ]);
  });

  it('reports the milestones of a successful run', async () => {
    const runner = baseRunner().on('openocd', ['-s']).reply({
      stderr:
        '** Programming Started **\n** Programming Finished **\n** Verify Started **\n** Verified OK **\n** Resetting Target **\n',
    });
    const h = openocdHarness({ runner });
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F407VGTx',
      openocdInterface: 'stlink',
      anyProbe: true,
    });
    expect(envelope.data).toMatchObject({ executed: true, verified: true, resetPerformed: true });
  });

  it('prefers probe-rs when both are installed', async () => {
    const h = createHarness({ probeRsPath: probeRs, openocdPath: openocd, projectRoots: [root] });
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F407VGTx',
      dryRun: true,
    });
    expect(envelope.data?.backend).toBe('probe-rs');
  });

  it('honours an explicit backend when both are installed', async () => {
    const h = createHarness({ probeRsPath: probeRs, openocdPath: openocd, projectRoots: [root] });
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'STM32F407VGTx',
      backend: 'openocd',
      openocdInterface: 'stlink',
      anyProbe: true,
      dryRun: true,
    });
    expect(envelope.data?.backend).toBe('openocd');
    expect(toolCalls(h, 'probe-rs')).toEqual([]);
  });

  it('gives install steps with neither tool', async () => {
    const h = createHarness({ projectRoots: [root] });
    const { envelope } = await call(h, 'probe_flash', {
      file: elf,
      chip: 'RP2040',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('TOOLCHAIN_NOT_FOUND');
  });
});

describe('probe_info', () => {
  it('reports the detected chip under a probe lease that leaves a monitor alone', async () => {
    const runner = baseRunner()
      .on('probe-rs', ['info'])
      .reply({ stdout: probeRsFixture('info-detected.synthetic.txt') });
    const h = harness({ runner });
    const { envelope, summary } = await call(h, 'probe_info');
    expect(envelope.data?.detectedChip).toBe('STM32F401RETx');
    expect(summary).toContain('STM32F401RETx');
    expect(h.ports.calls).toMatchObject([
      { purpose: 'probe', options: { suspendSessions: false }, released: true },
    ]);
  });

  it('needs probe-rs', async () => {
    const h = openocdHarness();
    const { envelope } = await call(h, 'probe_info');
    expect(envelope.error?.code).toBe('TOOLCHAIN_NOT_FOUND');
  });
});

describe('probe_reset', () => {
  it('dry-runs without touching the device', async () => {
    const h = harness();
    const { envelope } = await call(h, 'probe_reset', { method: 'pin', dryRun: true });
    expect(envelope.data?.args).toEqual([
      'reset',
      '--probe',
      STLINK_SELECTOR,
      '--non-interactive',
      '--method',
      'pin',
    ]);
    expect(h.ports.calls).toEqual([]);
    expect(toolCalls(h, 'probe-rs')).toEqual([['list']]);
  });

  it('resets under a probe lease', async () => {
    const runner = baseRunner().on('probe-rs', ['reset']).reply({ stdout: '' });
    const h = harness({ runner });
    const { envelope } = await call(h, 'probe_reset');
    expect(envelope.data?.executed).toBe(true);
    expect(h.ports.calls).toMatchObject([{ purpose: 'probe', released: true }]);
  });
});

describe('a probe nobody named', () => {
  it.each(['probe_flash', 'probe_reset', 'probe_info'])(
    '%s reaches nothing and offers the attached probe instead',
    async (name) => {
      const h = harness();
      const args = { file: elf, chip: 'STM32F401RETx', probe: undefined };
      const { envelope } = await call(h, name, args);

      expect(envelope.ok).toBe(false);
      expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
      expect(toolCalls(h, 'probe-rs').map((a) => a[0])).toEqual(['list']);
    },
  );
});

describe('a probe whose serial is a MAC address', () => {
  const MAC_LISTING = () => baseRunner(probeRsFixture('list-esp-usb-jtag-mac.synthetic.txt'));
  const SELECTOR = '303a:1001:11:22:33:44:55:66';

  it('probe_list reports a selector that probe_info and probe_reset accept back', async () => {
    const h = harness({ runner: MAC_LISTING() });
    const listed = await call(h, 'probe_list');
    const probes = (listed.envelope.data?.probes ?? []) as Array<{ selector: string }>;
    const reported = probes[0]?.selector;
    expect(reported).toBe(SELECTOR);

    const runner = MAC_LISTING()
      .on('probe-rs', ['info'])
      .reply({ stdout: probeRsFixture('info-detected.synthetic.txt') })
      .on('probe-rs', ['reset'])
      .reply({ stdout: '' });
    const h2 = harness({ runner });
    const info = await call(h2, 'probe_info', { probe: reported });
    const reset = await call(h2, 'probe_reset', { probe: reported });
    expect(info.envelope.error).toBeUndefined();
    expect(reset.envelope.error).toBeUndefined();
    expect(toolCalls(h2, 'probe-rs')).toContainEqual([
      'info',
      '--probe',
      SELECTOR,
      '--non-interactive',
    ]);
    expect(toolCalls(h2, 'probe-rs')).toContainEqual([
      'reset',
      '--probe',
      SELECTOR,
      '--non-interactive',
    ]);
  });

  it('is found by its bare serial too, and the whole selector is what reaches probe-rs', async () => {
    const runner = MAC_LISTING().on('probe-rs', ['reset']).reply({ stdout: '' });
    const h = harness({ runner });
    const { envelope } = await call(h, 'probe_reset', { probe: '11:22:33:44:55:66' });
    expect(envelope.error).toBeUndefined();
    expect(toolCalls(h, 'probe-rs')).toContainEqual([
      'reset',
      '--probe',
      SELECTOR,
      '--non-interactive',
    ]);
  });
});

describe('probe_reset on a probe-rs whose reset has no --method (0.32)', () => {
  const rejected = () => probeRsFixture('reset-method-rejected.stderr.synthetic.txt');

  it('retries method: core without the flag, which is the same reset, and says so', async () => {
    const runner = baseRunner()
      .on('probe-rs', [
        'reset',
        '--chip',
        'esp32c3',
        '--probe',
        STLINK_SELECTOR,
        '--protocol',
        'jtag',
        '--non-interactive',
        '--method',
      ])
      .reply({ code: 2, stderr: rejected() })
      .on('probe-rs', ['reset'])
      .reply({ stdout: '' });
    const h = harness({ runner });
    const { envelope } = await call(h, 'probe_reset', {
      probe: STLINK_SELECTOR,
      chip: 'esp32c3',
      protocol: 'jtag',
      method: 'core',
    });
    expect(envelope.error).toBeUndefined();
    const resets = toolCalls(h, 'probe-rs').filter((a) => a[0] === 'reset');
    expect(resets).toHaveLength(2);
    expect(resets[1]).toEqual([
      'reset',
      '--chip',
      'esp32c3',
      '--probe',
      STLINK_SELECTOR,
      '--protocol',
      'jtag',
      '--non-interactive',
    ]);
    expect(envelope.data?.args).toEqual(resets[1]);
  });

  it('cannot emulate method: pin, so it reports the refused flag and the output', async () => {
    const runner = baseRunner().on('probe-rs', ['reset']).reply({ code: 2, stderr: rejected() });
    const h = harness({ runner });
    const { envelope, summary } = await call(h, 'probe_reset', { method: 'pin' });
    expect(envelope.error?.code).toBe('VERSION_MISMATCH');
    expect(summary).toContain('--method');
    expect(toolCalls(h, 'probe-rs').filter((a) => a[0] === 'reset')).toHaveLength(1);
  });
});

describe('an unclassified probe-rs failure', () => {
  it('carries the stderr tail in the message and in details', async () => {
    const runner = baseRunner()
      .on('probe-rs', ['reset'])
      .reply({ code: 1, stderr: 'something new went wrong\n' });
    const h = harness({ runner });
    const { envelope, summary } = await call(h, 'probe_reset', { probe: STLINK_SELECTOR });
    expect(envelope.error?.code).toBe('TOOL_FAILED');
    expect(envelope.error?.message).toContain('something new went wrong');
    expect(summary).toContain('something new went wrong');
    expect(summary).toContain('Tool output:');
  });

  it('says plainly when probe-rs printed nothing, with the exit code', async () => {
    const runner = baseRunner().on('probe-rs', ['reset']).reply({ code: 3 });
    const h = harness({ runner });
    const { envelope } = await call(h, 'probe_reset', { probe: STLINK_SELECTOR });
    expect(envelope.error?.message).toContain('exit code 3');
    expect(envelope.error?.message).toContain('printed nothing');
  });
});

describe('probe-rs output in an error message', () => {
  it('is stripped of escape codes and controls and capped, however much probe-rs printed', async () => {
    const noisy = `\u001b[31mERROR\u001b[0m ${'x'.repeat(10_000)}\u0007\u0000 end`;
    const runner = baseRunner().on('probe-rs', ['reset']).reply({ code: 1, stderr: noisy });
    const h = harness({ runner });
    const { envelope } = await call(h, 'probe_reset', { probe: STLINK_SELECTOR });
    const message = envelope.error?.message ?? '';
    expect(message.length).toBeLessThan(700);
    expect([...message].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127)).toBe(true);
    expect(message).not.toContain('[31m');
    expect(message.endsWith('end')).toBe(true);
  });

  it('does not spawn a second reset when a different flag was refused', async () => {
    const runner = baseRunner().on('probe-rs', ['reset']).reply({
      code: 2,
      stderr: "error: unexpected argument '--speed' found\n",
    });
    const h = harness({ runner });
    const { envelope } = await call(h, 'probe_reset', {
      probe: STLINK_SELECTOR,
      method: 'core',
      speedKHz: 1000,
    });
    expect(envelope.error?.code).toBe('VERSION_MISMATCH');
    expect(toolCalls(h, 'probe-rs').filter((a) => a[0] === 'reset')).toHaveLength(1);
  });
});
