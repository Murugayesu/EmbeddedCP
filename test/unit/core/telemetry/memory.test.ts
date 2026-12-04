/**
 * What a million records really cost.
 *
 * Held as objects they took about 260 MB, so this runs the probe in a clean child
 * process. It collects temporary parsing allocations before asserting on the
 * retained heap and typed arrays, which are what the buffer holds. RSS also
 * carries Node, the tsx source loader, and OS allocator pages;
 * it varies across runtime versions and machines, so it gets only a loose
 * sanity check. A small machine still runs this for the record count, but
 * cannot give a meaningful figure.
 */

import { execFile } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const probe = fileURLToPath(new URL('../../../helpers/telemetry-memory-probe.ts', import.meta.url));
const HELD_LIMIT_MB = 120;
const RSS_SANITY_MB = 320;
const SMALL_MACHINE_BYTES = 2 * 1024 * 1024 * 1024;
const smallMachine = os.totalmem() < SMALL_MACHINE_BYTES;

describe('a telemetry session at full capacity', () => {
  it('holds a million three-channel records in under 120 MB', async () => {
    const { stdout } = await run(process.execPath, ['--expose-gc', '--import', 'tsx', probe], {
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    });
    const result = JSON.parse(stdout) as {
      records: number;
      returned: number;
      last: Record<string, number>;
      rssMb: number;
      heapMb: number;
      arrayBuffersMb: number;
    };
    console.error(`[memory] ${stdout.trim()}`);

    expect(result.records).toBe(1_000_000);
    expect(result.returned).toBe(100);
    // Line 999999, so a miscounted or overwritten record cannot pass.
    expect(result.last).toEqual({ a: 999_999 % 1024, b: 0, c: 24.75 });
    if (smallMachine) return;
    expect(result.heapMb + result.arrayBuffersMb).toBeLessThan(HELD_LIMIT_MB);
    expect(result.rssMb).toBeLessThan(RSS_SANITY_MB);
  }, 150_000);
});
