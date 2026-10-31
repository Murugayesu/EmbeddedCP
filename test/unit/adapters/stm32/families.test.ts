/**
 * Behaviour that depends on which STM32 is attached: how readout protection reads
 * on each family, and what the erase check does with the device table. Value
 * tables come from CubeProgrammer's database; the connect output is `[R]`.
 */

import fs from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OptionByte } from '../../../../src/adapters/stm32/parse.js';
import {
  parseOptionBytes,
  productState,
  readoutProtection,
} from '../../../../src/adapters/stm32/parse.js';
import type { HarnessOptions } from './helpers.js';
import {
  baseRunner,
  call,
  cliCalls,
  cliFixture,
  createHarness,
  FakeEnumerator,
  stubBinary,
  tempDir,
} from './helpers.js';

const byte = (value: string, description?: string, name = 'RDP'): OptionByte => ({
  name,
  value,
  ...(description ? { description } : {}),
});

describe('readout protection by family', () => {
  it('reads level 0.5 on TrustZone parts, not level 0', () => {
    const bytes = parseOptionBytes(cliFixture('connect-u575-rdp05-ob.synthetic.txt'));
    expect(readoutProtection(bytes, 'tz')?.level).toBe(0.5);
  });

  it('decodes 0x55 as 0.5 without the wording, on TrustZone parts only', () => {
    expect(readoutProtection([byte('0x55')], 'tz')?.level).toBe(0.5);
    expect(readoutProtection([byte('0x55')], 'aa')?.level).toBe(1);
  });

  it('treats 0xAA as protected on WB0 and WL3, where 0xFF is open', () => {
    expect(readoutProtection([byte('0xAA')], 'wb0')?.level).toBe(1);
    expect(readoutProtection([byte('0xFF')], 'wb0')?.level).toBe(0);
    expect(readoutProtection([byte('0xABACABAD')], 'wb0')?.level).toBe(2);
  });

  it('has no level 2 on an F1, where anything but 0xA5 is level 1', () => {
    expect(readoutProtection([byte('0xA5')], 'f1')?.level).toBe(0);
    expect(readoutProtection([byte('0xCC')], 'f1')?.level).toBe(1);
  });

  it('reads the status-bit form an F1 can also print', () => {
    expect(
      readoutProtection([byte('0x0', 'Flash memory is not read-protected.')], 'f1')?.level,
    ).toBe(0);
  });

  it('decodes the C5 byte values, under its RDP_level name', () => {
    const named = (value: string) => [byte(value, undefined, 'RDP_level')];
    expect(readoutProtection(named('0xED'), 'c5')?.level).toBe(0);
    expect(readoutProtection(named('0x72'), 'c5')?.level).toBe(2);
    expect(readoutProtection(named('0xD1'), 'c5')?.level).toBe(2);
  });

  it('trusts the wording when the CLI prints it', () => {
    expect(
      readoutProtection([byte('0xBB', 'or any value other than 0xAA and 0xCC: Level 1')])?.level,
    ).toBe(1);
    expect(readoutProtection([byte('0xCC', 'Level 2 with Boundary Scan')], 'c5')?.level).toBe(2);
  });
});

describe('product state on H5, H7R/S and V8', () => {
  it('reads a closed chip from the option bytes', () => {
    const bytes = parseOptionBytes(cliFixture('connect-h563-closed-ob.synthetic.txt'));
    expect(productState(bytes)).toMatchObject({ raw: '0x72', open: false });
    expect(readoutProtection(bytes, 'ps')).toBeUndefined();
  });

  it('knows both open values', () => {
    expect(productState([byte('0xED', undefined, 'PRODUCT_STATE')])?.open).toBe(true);
    expect(productState([byte('0x39', undefined, 'PRODUCT_STATE')])?.open).toBe(true);
    expect(productState([byte('0x17', undefined, 'PRODUCT_STATE')])?.open).toBe(false);
  });
});

let root: string;
let cliPath: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-stm32-family-');
  cliPath = await stubBinary(root, 'STM32_Programmer_CLI');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function harness(options: HarnessOptions = {}) {
  return createHarness({
    cliPath,
    projectRoots: [root],
    enumerator: new FakeEnumerator([]),
    ...options,
  });
}

const F401 = cliFixture('connect-nucleo-f401-ob.synthetic.txt');

function runnerFor(connect: string) {
  return baseRunner().on('STM32_Programmer_CLI', ['-c']).reply({ stdout: connect });
}

describe('stm32_info', () => {
  it('reports how the attached family numbers its flash', async () => {
    const h = harness({ runner: runnerFor(F401) });
    const { envelope, summary } = await call(h, 'stm32_info');
    expect(envelope.data?.family).toMatchObject({
      series: 'STM32F4',
      flash: {
        unit: 'sector',
        layouts: [
          {
            sizeBytes: 512 * 1024,
            regions: [
              { codes: '0-3', address: '0x08000000', bytesEach: 16384 },
              { codes: '4', address: '0x08010000', bytesEach: 65536 },
              { codes: '5-7', address: '0x08020000', bytesEach: 131072 },
            ],
          },
        ],
      },
    });
    expect(summary).toContain('Erase sectors: 0-3 at 0x08000000');
  });

  it('warns about RDP 0.5 instead of calling the chip open', async () => {
    const h = harness({ runner: runnerFor(cliFixture('connect-u575-rdp05-ob.synthetic.txt')) });
    const { envelope, summary } = await call(h, 'stm32_info');
    expect(envelope.data?.readoutProtection).toMatchObject({ level: 0.5 });
    expect(summary).toContain('level 0.5');
    expect(summary).toContain('only non-secure');
  });

  it('reports a closed product state as restricted', async () => {
    const h = harness({ runner: runnerFor(cliFixture('connect-h563-closed-ob.synthetic.txt')) });
    const { envelope } = await call(h, 'stm32_info');
    expect(envelope.data?.productState).toMatchObject({ open: false });
    expect(String(envelope.data?.warnings)).toContain('not Open');
  });

  it('says so when the device id is not in the table', async () => {
    const h = harness({ runner: runnerFor('Device ID   : 0x9AB\nDevice name : STM32X9\n') });
    const { envelope } = await call(h, 'stm32_info', { optionBytes: false });
    expect(String(envelope.data?.warnings)).toContain('not in the table');
  });

  it('passes the access port for a second core', async () => {
    const h = harness({ runner: runnerFor(F401) });
    await call(h, 'stm32_info', { accessPort: 3, optionBytes: false });
    expect(cliCalls(h, '-c')[0]).toContain('ap=3');
  });
});

describe('the erase check against the attached chip', () => {
  const connected = (argv: string[]) => !argv.includes('-e');

  it('refuses a sector the chip does not have, and erases nothing', async () => {
    const h = harness({ runner: runnerFor(F401) });
    const { envelope } = await call(h, 'stm32_erase', { sectors: [9], confirm: true });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain('Nothing was erased');
    expect(envelope.error?.remediation?.join(' ')).toContain('0-7');
    expect(cliCalls(h, '-c').filter((a) => a.includes('-e'))).toEqual([]);
    expect(h.ports.calls[0]?.released).toBe(true);
  });

  it('identifies under the same lease, without resetting, then reports the addresses', async () => {
    const h = harness({ runner: runnerFor(F401) });
    const { envelope, summary } = await call(h, 'stm32_erase', { sectors: [5], confirm: true });
    expect(envelope.ok).toBe(true);
    expect(h.ports.calls).toHaveLength(1);
    const first = cliCalls(h, '-c').find(connected);
    expect(first).toContain('mode=HOTPLUG');
    expect(envelope.data?.erased).toEqual([{ code: 5, address: 0x0802_0000, sizeBytes: 0x20000 }]);
    expect(summary).toContain('0x8020000, 131072 bytes');
  });

  it('refuses a chip with no internal flash', async () => {
    const runner = runnerFor('Device ID   : 0x486\nDevice name : STM32N6xx\n');
    const h = harness({ runner, configOverrides: { safety: { allowMassErase: true } } });
    const { envelope } = await call(h, 'stm32_erase', { all: true, confirm: true });
    expect(envelope.error?.message).toContain('no internal flash');
  });

  it('warns about the wireless stack on a WB', async () => {
    const runner = runnerFor('Device ID   : 0x495\nFlash size  : 1 MBytes\n');
    const h = harness({ runner });
    const { envelope } = await call(h, 'stm32_erase', { sectors: [1], confirm: true });
    expect(String(envelope.data?.notes)).toContain('wireless stack');
  });

  it('still erases on an unknown chip, saying the numbers went unchecked', async () => {
    const h = harness({ runner: runnerFor('Device ID   : 0x9AB\n') });
    const { envelope } = await call(h, 'stm32_erase', { sectors: [1], confirm: true });
    expect(envelope.ok).toBe(true);
    expect(String(envelope.data?.notes)).toContain('could not be checked');
  });

  it('makes no connection during a dry run', async () => {
    const h = harness({ runner: runnerFor(F401) });
    const { envelope } = await call(h, 'stm32_erase', { sectors: [9], dryRun: true });
    expect(envelope.ok).toBe(true);
    expect(cliCalls(h, '-c')).toEqual([]);
    expect(String(envelope.data?.notes)).toContain('checked against the chip only on the real run');
  });
});
