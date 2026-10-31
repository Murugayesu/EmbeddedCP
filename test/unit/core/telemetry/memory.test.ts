/**
 * What a million records really cost.
 *
 * Held as objects they took about 260 MB, so this runs the probe in a clean child
 * process and holds the buffer to a figure objects could not reach. A small CI
 * runner still runs it, for the record count, but cannot give a meaningful RSS.
 */

import { execFile } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const probe = fileURLToPath(new URL('../../../helpers/telemetry-memory-probe.ts', import.meta.url));
const RSS_LIMIT_MB = 200;
const SMALL_RUNNER_BYTES = 2 * 1024 * 1024 * 1024;
const smallRunner = process.env.CI !== undefined && os.totalmem() < SMALL_RUNNER_BYTES;

describe('a telemetry session at full capacity', () => {
  it('holds a million three-channel records in under 200 MB of RSS', async () => {
    const { stdout } = await run(process.execPath, ['--import', 'tsx', probe], {
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    });
    const result = JSON.parse(stdout) as {
      records: number;
      returned: number;
      last: Record<string, number>;
      rssMb: number;
    };
    console.error(`[memory] ${stdout.trim()}`);

    expect(result.records).toBe(1_000_000);
    expect(result.returned).toBe(100);
    // Line 999999, so a miscounted or overwritten record cannot pass.
    expect(result.last).toEqual({ a: 999_999 % 1024, b: 0, c: 24.75 });
    if (!smallRunner) expect(result.rssMb).toBeLessThan(RSS_LIMIT_MB);
  }, 150_000);
});
