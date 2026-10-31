/**
 * The stm32_* tools through the shipped registrar: names and tiers, the
 * confirmation and mass-erase gates, probe selection, argument vectors, and
 * which leases each operation takes. Only the subprocess, the serial
 * enumeration and the port coordinator are fakes.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stm32Adapter } from '../../../../src/adapters/stm32/index.js';
import { MAX_TOOL_NAME_LENGTH } from '../../../../src/mcp/registrar.js';
import { normalElf } from '../../core/firmware/builders.js';
import type { HarnessOptions } from './helpers.js';
import {
  baseRunner,
  call,
  cliCalls,
  cliFixture,
  createHarness,
  DONGLE_SN,
  FakeEnumerator,
  NUCLEO_SN,
  stubBinary,
  stVcp,
  tempDir,
} from './helpers.js';

let root: string;
let cliPath: string;
let elf: string;
let bin: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-stm32-tools-');
  cliPath = await stubBinary(root, 'STM32_Programmer_CLI');
  elf = path.join(root, 'Debug', 'app.elf');
  bin = path.join(root, 'Debug', 'app.bin');
  await fs.mkdir(path.dirname(elf), { recursive: true });
  await fs.writeFile(elf, normalElf());
  await fs.writeFile(bin, 'BIN');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function harness(options: HarnessOptions = {}) {
  return createHarness({
    cliPath,
    projectRoots: [root],
    enumerator: new FakeEnumerator([stVcp('COM7', NUCLEO_SN)]),
    ...options,
  });
}

describe('the tool surface', () => {
  it('registers six tools, all short enough for every client', () => {
    const h = harness();
    expect([...h.tools.keys()].sort()).toEqual([
      'stm32_build',
      'stm32_erase',
      'stm32_flash',
      'stm32_info',
      'stm32_list_probes',
      'stm32_reset',
    ]);
    for (const name of h.tools.keys())
      expect(name.length).toBeLessThanOrEqual(MAX_TOOL_NAME_LENGTH);
    expect(stm32Adapter.id).toBe('stm32');
  });

  it('offers dryRun on every device write, and confirm so the always policy can be met', () => {
    const h = harness();
    const props = (name: string) =>
      Object.keys(
        ((h.tools.get(name)?.config.inputSchema as { shape?: Record<string, unknown> })?.shape ??
          {}) as Record<string, unknown>,
      );
    expect(props('stm32_flash')).toContain('dryRun');
    expect(props('stm32_flash')).toContain('confirm');
    expect(props('stm32_reset')).toContain('dryRun');
    expect(props('stm32_erase')).toEqual(expect.arrayContaining(['dryRun', 'confirm']));
    expect(props('stm32_info')).not.toContain('dryRun');
    expect(h.tools.get('stm32_info')?.config.annotations?.readOnlyHint).toBe(true);
    expect(h.tools.get('stm32_list_probes')?.config.annotations?.readOnlyHint).toBe(true);
    expect(h.tools.get('stm32_build')?.config.annotations?.readOnlyHint).toBe(false);
    expect(h.tools.get('stm32_erase')?.config.annotations?.destructiveHint).toBe(true);
  });
});

describe('stm32_list_probes', () => {
  it('reports the probe, its VCP matched by serial, and where the CLI is', async () => {
    const h = harness();
    const { envelope, summary } = await call(h, 'stm32_list_probes');
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.probes).toEqual([
      {
        serial: NUCLEO_SN,
        firmware: 'V2J45M31',
        board: 'NUCLEO-F401RE',
        hasVcp: true,
        vcpPorts: ['COM7'],
        vcpMatch: 'serial',
      },
    ]);
    expect(envelope.data?.programmer).toMatchObject({ path: cliPath, version: '2.22.0' });
    expect(summary).toContain('serial output on COM7');
    expect(cliCalls(h, '-l')).toEqual([
      ['-l', 'st-link-only'],
      ['-l', 'usb'],
    ]);
  });

  it('reports a driver fault Windows sees when the programmer sees no probe', async () => {
    const h = harness({
      runner: baseRunner(cliFixture('list-stlink-no-probe.stdout.txt')),
      enumerator: new FakeEnumerator(
        [],
        [
          {
            description: 'ST-Link/V2-1 by STMicroelectronics',
            vendorId: '0483',
            productId: '374b',
            reason: 'The driver is not installed (code 28).',
            driver: { status: 'missing' },
            remediation: ['Install the ST-LINK USB driver (STSW-LINK009).'],
            source: 'windows-pnp',
          },
        ],
      ),
    });
    const { envelope, summary } = await call(h, 'stm32_list_probes');
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.probes).toEqual([]);
    expect(summary).toContain('code 28');
    expect(summary).toContain('STSW-LINK009');
  });

  it('says how to install STM32CubeProgrammer when it cannot be found', async () => {
    const h = createHarness({ projectRoots: [root] });
    const { envelope } = await call(h, 'stm32_list_probes');
    expect(envelope.error?.code).toBe('TOOLCHAIN_NOT_FOUND');
    expect(envelope.error?.remediation?.join(' ')).toContain('STM32_PROGRAMMER_CLI_PATH');
  });
});

describe('stm32_flash', () => {
  it('dry run resolves the probe and builds the command without taking any lease', async () => {
    const h = harness();
    const { envelope, summary } = await call(h, 'stm32_flash', { file: elf, dryRun: true });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.executed).toBe(false);
    expect(envelope.data?.args).toEqual([
      '-c',
      'port=SWD',
      `sn=${NUCLEO_SN}`,
      '-q',
      '-d',
      elf,
      '-v',
      '-rst',
    ]);
    expect(h.ports.calls).toEqual([]);
    expect(cliCalls(h, '-c')).toEqual([]);
    expect(summary).toContain('Dry run');
  });

  it('a dry run still works with no probe attached, and says so', async () => {
    const h = harness({ runner: baseRunner(cliFixture('list-stlink-no-probe.stdout.txt')) });
    const { envelope } = await call(h, 'stm32_flash', { file: elf, dryRun: true });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.args).not.toContain(`sn=${NUCLEO_SN}`);
    expect(String(envelope.data?.notes)).toContain('No ST-Link is attached');
  });

  it('flashes under a flash lease on the probe that also holds its VCP, then releases it', async () => {
    const runner = baseRunner()
      .on('STM32_Programmer_CLI', ['-c'])
      .reply({
        stdout: cliFixture('flash-elf-ok.synthetic.txt'),
      });
    const h = harness({ runner });
    const { envelope, summary } = await call(h, 'stm32_flash', { file: elf });
    expect(envelope.ok).toBe(true);
    expect(h.ports.calls).toEqual([
      {
        port: `stlink:${NUCLEO_SN.toLowerCase()}`,
        purpose: 'flash',
        options: { timeoutMs: 30_000, suspendSessions: true, relatedKeys: ['COM7'] },
        released: true,
      },
    ]);
    expect(envelope.data?.result).toMatchObject({ verified: true, resetPerformed: true });
    expect(summary).toContain('Verified');
  });

  it('refuses a .bin without an address before running anything', async () => {
    const h = harness();
    const { envelope } = await call(h, 'stm32_flash', { file: bin, dryRun: true });
    expect(envelope.error?.code).toBe('ADDRESS_INVALID');
    expect(cliCalls(h, '-l')).toEqual([]);
  });

  it('passes the address of a .bin after the file', async () => {
    const h = harness();
    const { envelope } = await call(h, 'stm32_flash', {
      file: bin,
      address: '0x08000000',
      dryRun: true,
    });
    expect(((envelope.data?.args ?? []) as string[]).slice(4, 7)).toEqual([
      '-d',
      bin,
      '0x08000000',
    ]);
  });

  it('refuses a file outside the project roots and one of an unknown type', async () => {
    const outside = harness({ projectRoots: [path.join(root, 'Debug', 'nested')] });
    await fs.mkdir(path.join(root, 'Debug', 'nested'), { recursive: true });
    expect(
      (await call(outside, 'stm32_flash', { file: elf, dryRun: true })).envelope.error?.code,
    ).toBe('PATH_NOT_ALLOWED');
    const map = path.join(root, 'Debug', 'app.map');
    await fs.writeFile(map, 'x');
    expect(
      (await call(harness(), 'stm32_flash', { file: map, dryRun: true })).envelope.error?.code,
    ).toBe('ARTIFACT_INVALID');
  });

  it('releases the lease and reports verify failure when the read-back differs', async () => {
    const runner = baseRunner()
      .on('STM32_Programmer_CLI', ['-c'])
      .reply({
        code: 1,
        stdout: cliFixture('flash-verify-failed.synthetic.txt'),
      });
    const h = harness({ runner });
    const { envelope } = await call(h, 'stm32_flash', { file: elf });
    expect(envelope.error?.code).toBe('VERIFY_FAILED');
    expect(h.ports.calls[0]?.released).toBe(true);
  });

  it('treats an Error line as failure even if the CLI exits 0', async () => {
    const runner = baseRunner()
      .on('STM32_Programmer_CLI', ['-c'])
      .reply({
        code: 0,
        stdout: cliFixture('connect-no-target.synthetic.txt'),
      });
    const { envelope } = await call(harness({ runner }), 'stm32_flash', { file: elf });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(envelope.error?.hint).toContain('0 V');
  });

  it('will not guess between two probes', async () => {
    const h = harness({ runner: baseRunner(cliFixture('list-stlink-two-probes.synthetic.txt')) });
    const { envelope } = await call(h, 'stm32_flash', { file: elf, dryRun: true });
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
    expect(envelope.error?.remediation?.[0]).toContain(DONGLE_SN);
  });

  it('targets the named probe of two, and gives the dongle no VCP to hold', async () => {
    const h = harness({ runner: baseRunner(cliFixture('list-stlink-two-probes.synthetic.txt')) });
    const { envelope } = await call(h, 'stm32_flash', {
      file: elf,
      probe: DONGLE_SN,
      dryRun: true,
    });
    expect(envelope.data?.args).toContain(`sn=${DONGLE_SN}`);
    expect(envelope.data?.vcpPorts).toEqual([]);
  });

  it('reports a named probe that is not attached', async () => {
    const h = harness();
    const { envelope } = await call(h, 'stm32_flash', { file: elf, probe: DONGLE_SN });
    expect(envelope.error?.code).toBe('PROBE_NOT_FOUND');
    expect(envelope.error?.remediation?.[0]).toContain(NUCLEO_SN);
  });
});

describe('stm32_erase', () => {
  it('needs confirm for a real run, but not for a dry run', async () => {
    const h = harness();
    expect((await call(h, 'stm32_erase', { sectors: [1] })).envelope.error?.code).toBe(
      'CONFIRMATION_REQUIRED',
    );
    const dry = await call(h, 'stm32_erase', { sectors: [2, 1], dryRun: true });
    expect(dry.envelope.data?.args).toEqual([
      '-c',
      'port=SWD',
      `sn=${NUCLEO_SN}`,
      '-q',
      '-e',
      '1',
      '2',
    ]);
    expect(h.ports.calls).toEqual([]);
  });

  it('refuses a whole-chip erase unless the mass-erase setting is on, even as a dry run', async () => {
    const off = harness();
    const { envelope } = await call(off, 'stm32_erase', { all: true, dryRun: true });
    expect(envelope.error?.code).toBe('PERMISSION_DENIED');
    expect(envelope.error?.remediation?.join(' ')).toContain('EMBEDDED_MCP_ALLOW_MASS_ERASE');

    const on = harness({ configOverrides: { safety: { allowMassErase: true } } });
    const allowed = await call(on, 'stm32_erase', { all: true, dryRun: true });
    expect(((allowed.envelope.data?.args ?? []) as string[]).slice(-2)).toEqual(['-e', 'all']);
  });

  it('needs exactly one of sectors and all', async () => {
    const h = harness({ configOverrides: { safety: { allowMassErase: true } } });
    expect((await call(h, 'stm32_erase', { dryRun: true })).envelope.error?.code).toBe(
      'INVALID_ARGUMENT',
    );
    expect(
      (await call(h, 'stm32_erase', { all: true, sectors: [1], dryRun: true })).envelope.error
        ?.code,
    ).toBe('INVALID_ARGUMENT');
  });

  it('erases under a flash lease that holds the VCP', async () => {
    const runner = baseRunner().on('STM32_Programmer_CLI', ['-c']).reply({ stdout: 'Erase done' });
    const h = harness({ runner });
    const { envelope } = await call(h, 'stm32_erase', { sectors: [3], confirm: true });
    expect(envelope.ok).toBe(true);
    expect(h.ports.calls[0]).toMatchObject({
      purpose: 'flash',
      options: { relatedKeys: ['COM7'] },
      released: true,
    });
  });
});

describe('stm32_reset and stm32_info', () => {
  it('resets under a probe lease that leaves the VCP monitor alone', async () => {
    const runner = baseRunner().on('STM32_Programmer_CLI', ['-c']).reply({ stdout: 'MCU Reset' });
    const h = harness({ runner });
    const { envelope } = await call(h, 'stm32_reset', { kind: 'hardware' });
    expect(envelope.ok).toBe(true);
    expect(cliCalls(h, '-c')).toEqual([
      ['-c', 'port=SWD', `sn=${NUCLEO_SN}`, 'mode=HOTPLUG', '-hardRst'],
    ]);
    expect(h.ports.calls).toEqual([
      {
        port: `stlink:${NUCLEO_SN.toLowerCase()}`,
        purpose: 'probe',
        options: { timeoutMs: 30_000, suspendSessions: false },
        released: true,
      },
    ]);
  });

  it('identifies the chip in hot-plug mode and reports the RDP level', async () => {
    const runner = baseRunner()
      .on('STM32_Programmer_CLI', ['-c'])
      .reply({
        stdout: cliFixture('connect-nucleo-f401-ob.synthetic.txt'),
      });
    const h = harness({ runner });
    const { envelope, summary } = await call(h, 'stm32_info');
    expect(envelope.ok).toBe(true);
    expect(cliCalls(h, '-c')[0]).toEqual([
      '-c',
      'port=SWD',
      `sn=${NUCLEO_SN}`,
      'mode=HOTPLUG',
      '-ob',
      'displ',
    ]);
    expect(envelope.data?.readoutProtection).toMatchObject({ level: 0 });
    expect(h.ports.calls[0]).toMatchObject({ purpose: 'probe', released: true });
    expect(summary).toContain('STM32F401xD/E');
    expect(summary).toContain('level 0');
  });

  it('warns that leaving RDP level 1 would erase the chip', async () => {
    const runner = baseRunner()
      .on('STM32_Programmer_CLI', ['-c'])
      .reply({
        stdout: cliFixture('connect-bluepill-rdp1-ob.synthetic.txt'),
      });
    const { envelope } = await call(harness({ runner }), 'stm32_info');
    expect(String(envelope.data?.warnings)).toContain('mass-erases');
  });

  it('maps a busy probe to PORT_BUSY_EXTERNAL', async () => {
    const runner = baseRunner()
      .on('STM32_Programmer_CLI', ['-c'])
      .reply({
        code: 1,
        stdout: cliFixture('connect-usb-comm-error.synthetic.txt'),
      });
    const { envelope } = await call(harness({ runner }), 'stm32_info');
    expect(envelope.error?.code).toBe('PORT_BUSY_EXTERNAL');
  });
});

describe('a probe nobody named', () => {
  it.each(['stm32_flash', 'stm32_reset', 'stm32_info', 'stm32_erase'])(
    '%s reaches nothing and offers the attached probe instead',
    async (name) => {
      const h = harness();
      const args = { file: elf, confirm: true, sectors: [0], probe: undefined };
      const { envelope } = await call(h, name, args);

      expect(envelope.ok).toBe(false);
      expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
      expect(cliCalls(h, '-c')).toEqual([]);
    },
  );

  it('still suggests the attached probe in a dry run', async () => {
    const { envelope } = await call(harness(), 'stm32_flash', { file: elf, dryRun: true });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.args).toContain(`sn=${NUCLEO_SN}`);
  });
});
