/**
 * `stm32_flash` reads the file before anything else happens, because a `.elf`, `.hex`
 * or `.srec` carries its own addresses. Every file here is synthetic, the CLI is a
 * stub and the runner a fake, so nothing here says what the real CLI does with such
 * a file. [R]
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
  srecRecord,
} from '../../core/firmware/builders.js';
import type { HarnessOptions } from './helpers.js';
import { baseRunner, call, createHarness, stubBinary, tempDir } from './helpers.js';

let root: string;
let cliPath: string;

async function put(name: string, bytes: Uint8Array | string): Promise<string> {
  const file = path.join(root, name);
  await fs.writeFile(file, bytes);
  return file;
}

beforeAll(async () => {
  root = await tempDir('embedded-mcp-stm32-guard-');
  cliPath = await stubBinary(root, 'STM32_Programmer_CLI');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function harness(options: HarnessOptions = {}) {
  return createHarness({ cliPath, projectRoots: [root], ...options });
}

/** Every CLI call but the version probe discovery makes. */
function cliRuns(h: ReturnType<typeof harness>) {
  return h.runner.calls.filter((c) => !c.args.includes('--version'));
}

const optionBytesHex = () =>
  hexFile(
    linearBase(0x0800),
    hexRecord(0, 0, Array(16).fill(0)),
    linearBase(0x1fff),
    hexRecord(0, 0xf800, [0x33, 0xcc]),
    linearBase(0x0800),
    hexRecord(0, 0x10, Array(16).fill(0)),
    HEX_EOF,
  );

describe('stm32_flash never runs a file that writes option bytes or OTP', () => {
  it('refuses a HEX with one option-byte record, with no CLI call and no lease', async () => {
    const h = harness();
    const file = await put('rdp.hex', optionBytesHex());
    const { envelope } = await call(h, 'stm32_flash', { file });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(cliRuns(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });

  it('shows the same refusal in a dry run, so a preview cannot look safe', async () => {
    const h = harness();
    const file = await put('rdp2.hex', optionBytesHex());
    const { envelope } = await call(h, 'stm32_flash', { file, dryRun: true });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(envelope.error?.message).toContain('0x1FFFF800-0x1FFFF801');
    expect(envelope.error?.message).toContain('line 4');
    expect(cliRuns(h)).toEqual([]);
  });

  it('refuses an ELF section loaded into option bytes, by physical address', async () => {
    const h = harness();
    const file = await put(
      'opt.elf',
      buildElf({
        segments: [{ paddr: 0x1fff_c000, vaddr: 0x2000_0000, filesz: 16 }],
        sections: [{ name: '.optionbytes', addr: 0x2000_0000, size: 16 }],
      }),
    );
    const { envelope } = await call(h, 'stm32_flash', { file, dryRun: true });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(envelope.error?.message).toContain('section .optionbytes');
    expect(envelope.error?.remediation?.join(' ')).toContain(
      'arm-none-eabi-objcopy --remove-section .optionbytes opt.elf',
    );
  });

  it('refuses an ELF64, since a format switch must not skip the check', async () => {
    const h = harness();
    const file = await put(
      'opt64.elf',
      buildElf({ wide: true, segments: [{ paddr: 0x1fff_7800, filesz: 8 }] }),
    );
    const { envelope } = await call(h, 'stm32_flash', { file, dryRun: true });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
  });

  it.each(['.srec', '.s19'])(
    'refuses option bytes in a %s, a format only this tool accepts',
    async (ext) => {
      const h = harness();
      const records = [
        srecRecord(3, 0x0800_0000, [1, 2]),
        srecRecord(3, 0x1fff_c000, [0xaa]),
        srecRecord(7, 0, []),
      ];
      const file = await put(`opt${ext}`, records.join('\n'));
      const { envelope } = await call(h, 'stm32_flash', { file, dryRun: true });
      expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    },
  );

  it('refuses L0 option bytes, which sit below the 0x1FFF0000 range', async () => {
    const h = harness();
    const file = await put('l0.hex', hexFile(linearBase(0x1ff8), hexRecord(0, 0, [0xaa]), HEX_EOF));
    const { envelope } = await call(h, 'stm32_flash', { file, dryRun: true });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(envelope.error?.message).toContain('STM32L0/L1 option bytes');
  });

  it('refuses a .bin renamed from an ELF', async () => {
    const h = harness();
    const file = await put('sneaky.bin', normalElf());
    const { envelope } = await call(h, 'stm32_flash', {
      file,
      address: '0x08000000',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });

  it('refuses a truncated ELF before any tool runs', async () => {
    const h = harness();
    const file = await put('cut.elf', normalElf().slice(0, 80));
    const { envelope } = await call(h, 'stm32_flash', { file, dryRun: true });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
    expect(cliRuns(h)).toEqual([]);
  });

  it('never accepts a .uf2, so block addresses have no way in', async () => {
    const h = harness();
    const file = await put('app.uf2', Buffer.alloc(512));
    const { envelope } = await call(h, 'stm32_flash', { file, dryRun: true });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });
});

describe('stm32_flash still flashes ordinary firmware', () => {
  it('passes an ordinary ELF and HEX', async () => {
    const h = harness({ runner: baseRunner() });
    for (const file of [await put('a.elf', normalElf()), await put('a.hex', normalHex())]) {
      const { envelope } = await call(h, 'stm32_flash', { file, dryRun: true });
      expect(envelope.ok).toBe(true);
    }
  });

  it('passes an ELF with initialised CCM RAM, whose virtual address is not a write', async () => {
    const h = harness();
    const file = await put(
      'ccm.elf',
      buildElf({ segments: [{ paddr: 0x0800_0100, vaddr: 0x1000_1800, filesz: 0x100 }] }),
    );
    const { envelope } = await call(h, 'stm32_flash', { file, dryRun: true });
    expect(envelope.ok).toBe(true);
  });
});
