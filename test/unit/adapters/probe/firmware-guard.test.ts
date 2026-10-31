/**
 * `probe_flash` reads the file before anything else happens. Every file is synthetic
 * and every subprocess a fake, so these say what the tool refuses, not what a real
 * probe-rs or OpenOCD would do with the file. [R]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildElf,
  HEX_EOF,
  hexFile,
  hexRecord,
  linearBase,
  normalElf,
  normalHex,
} from '../../core/firmware/builders.js';
import type { HarnessOptions } from './helpers.js';
import {
  baseRunner,
  call,
  createHarness,
  openocdInstall,
  probeRsFixture,
  stubBinary,
  tempDir,
  toolCalls,
} from './helpers.js';

const NRF = 'nRF52840_xxAA';
const STM = 'STM32F407VGTx';

let root: string;
let probeRs: string;
let openocd: string;

async function put(name: string, bytes: Uint8Array | string): Promise<string> {
  const file = path.join(root, name);
  await fs.writeFile(file, bytes);
  return file;
}

beforeAll(async () => {
  root = await tempDir('embedded-mcp-probe-guard-');
  probeRs = await stubBinary(root, 'probe-rs');
  openocd = await openocdInstall(path.join(root, 'ocd'), ['target/nordic/nrf52.cfg']);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function harness(options: HarnessOptions = {}) {
  return createHarness({ probeRsPath: probeRs, projectRoots: [root], ...options });
}

const uicrElf = () =>
  buildElf({
    segments: [
      { paddr: 0, filesz: 0x100 },
      { paddr: 0x1000_1014, filesz: 8 },
    ],
    sections: [{ name: '.uicr', segment: 1, addr: 0x1000_1014, size: 8 }],
  });

describe('probe_flash never runs a file that writes protected memory', () => {
  it('refuses an ELF with a UICR segment on a real run, with no tool started and no lease', async () => {
    const h = harness();
    const file = await put('uicr.elf', uicrElf());
    const { envelope, summary } = await call(h, 'probe_flash', { file, chip: NRF });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(summary).toContain('NEVER_ALLOWED');
    expect(toolCalls(h, 'probe-rs')).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });

  it('shows the same refusal in a dry run, so a preview cannot look safe', async () => {
    const h = harness();
    const file = await put('uicr2.elf', uicrElf());
    const { envelope } = await call(h, 'probe_flash', { file, chip: NRF, dryRun: true });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(envelope.error?.message).toContain('section .uicr');
    expect(envelope.error?.remediation?.join(' ')).toContain(
      'arm-none-eabi-objcopy --remove-section .uicr',
    );
    expect(toolCalls(h, 'probe-rs')).toEqual([]);
  });

  it('refuses a HEX with one option-byte record among normal records', async () => {
    const h = harness();
    const file = await put(
      'opt.hex',
      hexFile(
        linearBase(0x0800),
        hexRecord(0, 0, Array(16).fill(0)),
        linearBase(0x1fff),
        hexRecord(0, 0xc000, [0xcc, 0x33]),
        HEX_EOF,
      ),
    );
    const { envelope } = await call(h, 'probe_flash', { file, chip: STM, dryRun: true });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(envelope.error?.message).toContain('STM32F2/F4 option bytes');
    expect(envelope.error?.message).toContain('line 4');
  });

  it('refuses the same way through the OpenOCD backend', async () => {
    const h = createHarness({ openocdPath: openocd, projectRoots: [root] });
    const file = await put('uicr3.elf', uicrElf());
    const { envelope } = await call(h, 'probe_flash', {
      file,
      chip: NRF,
      openocdInterface: 'cmsis-dap',
      anyProbe: true,
    });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(toolCalls(h, 'openocd')).toEqual([]);
  });

  it('treats an OpenOCD config as the target, whatever the chip argument says', async () => {
    const h = createHarness({ openocdPath: openocd, projectRoots: [root] });
    const file = await put('uicr4.elf', uicrElf());
    const { envelope } = await call(h, 'probe_flash', {
      file,
      chip: 'custom-board',
      openocdTarget: 'nrf52',
      openocdInterface: 'cmsis-dap',
      anyProbe: true,
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
  });

  it('refuses a .bin whose address is allowed but whose length reaches UICR', async () => {
    const h = harness();
    const file = await put('long.bin', Buffer.alloc(0x2000));
    const { envelope } = await call(h, 'probe_flash', {
      file,
      chip: NRF,
      address: '0x0ffff000',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
  });

  it('refuses an ELF renamed .bin, which OpenOCD would load as an ELF', async () => {
    const h = createHarness({ openocdPath: openocd, projectRoots: [root] });
    const file = await put('sneaky.bin', uicrElf());
    const { envelope } = await call(h, 'probe_flash', {
      file,
      chip: NRF,
      address: '0x00000000',
      openocdInterface: 'cmsis-dap',
      anyProbe: true,
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });

  it('refuses a truncated ELF before any tool runs', async () => {
    const h = harness();
    const file = await put('cut.elf', normalElf().slice(0, 80));
    const { envelope } = await call(h, 'probe_flash', { file, chip: NRF, dryRun: true });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
    expect(toolCalls(h, 'probe-rs')).toEqual([]);
  });

  it('never accepts a .uf2, so block addresses have no way in', async () => {
    const h = harness();
    const file = await put('app.uf2', Buffer.alloc(512));
    const { envelope } = await call(h, 'probe_flash', { file, chip: 'RP2040', dryRun: true });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });
});

describe('probe_flash still flashes ordinary firmware', () => {
  it('passes an nRF image that stops short of UICR', async () => {
    const h = harness();
    const file = await put('ok.elf', normalElf(0));
    const { envelope } = await call(h, 'probe_flash', { file, chip: NRF, dryRun: true });
    expect(envelope.ok).toBe(true);
  });

  it('passes an RP2040 image at 0x10001000, which is flash there and UICR on an nRF', async () => {
    const h = harness();
    const file = await put(
      'pico.hex',
      hexFile(linearBase(0x1000), hexRecord(0, 0x1000, [1]), HEX_EOF),
    );
    const { envelope } = await call(h, 'probe_flash', { file, chip: 'RP2040', dryRun: true });
    expect(envelope.ok).toBe(true);
  });

  it('flashes an accepted HEX for real, through the fake', async () => {
    const h = harness({
      runner: baseRunner()
        .on('probe-rs', ['download'])
        .reply({ stderr: probeRsFixture('download-finished.stderr.synthetic.txt') }),
    });
    const file = await put('ok.hex', normalHex());
    const { envelope } = await call(h, 'probe_flash', { file, chip: STM, reset: false });
    expect(envelope.data).toMatchObject({ executed: true });
  });
});
