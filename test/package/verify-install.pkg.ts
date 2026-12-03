/**
 * The environment `--doctor` gets when an installed copy is checked.
 *
 * It runs on developers' machines, where a board may be in use, so the doctor must
 * find no toolchain to probe. These tests never start the server: a stand-in entry
 * prints the environment it was given, in the JSON the real doctor would print.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_TOOL_SPECS } from '../../src/core/toolchain/candidates.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface VerifyModule {
  DOCTOR_TOOL_OVERRIDES: string[];
  doctorEnv(home: string, base?: NodeJS.ProcessEnv): Record<string, string>;
  runDoctor(entry: string, cwd: string): Record<string, string>;
}

const { DOCTOR_TOOL_OVERRIDES, doctorEnv, runDoctor } = (await import(
  pathToFileURL(path.join(repoRoot, 'scripts/lib/verify-install.mjs')).href
)) as VerifyModule;

let work: string;

beforeEach(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-verify-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('the doctor environment', () => {
  it('stops the search for every tool the doctor probes', () => {
    // A tool added to the doctor and not to this list would be run for real.
    const probed = ALL_TOOL_SPECS.map((spec) => spec.overrideEnv);
    expect([...DOCTOR_TOOL_OVERRIDES].sort()).toEqual([...probed].sort());
  });

  it('points home at the empty directory, on every platform spelling', () => {
    expect(doctorEnv('/empty')).toMatchObject({
      HOME: '/empty',
      USERPROFILE: '/empty',
      APPDATA: '/empty',
      LOCALAPPDATA: '/empty',
    });
  });

  it('keeps what Windows needs in order to start a process, and nothing else', () => {
    const base = { SystemRoot: 'C:\\Windows', PATH: '/usr/bin', TEMP: '/real/tmp', SECRET: 'x' };
    const env = doctorEnv('/empty', base);
    expect(env.SystemRoot).toBe('C:\\Windows');
    expect(env.SECRET).toBeUndefined();
    // Set, not left out: Windows would copy the parent's into a gap.
    expect(env.PATH).toBe('/empty');
    expect(env.TEMP).toBe('/empty');
    expect(env.TMP).toBe('/empty');
  });
});

describe('running the doctor', () => {
  it('hides this machine from the doctor unless a caller asks otherwise', () => {
    vi.stubEnv('ARDUINO_DIRECTORIES_DATA', '/real/arduino');
    vi.stubEnv('IDF_TOOLS_PATH', '/real/idf');
    const entry = path.join(work, 'entry.mjs');
    fs.writeFileSync(entry, 'console.log(JSON.stringify(process.env));\n');

    const seen = runDoctor(entry, work);

    expect(seen.HOME).toBe(work);
    expect(seen.ARDUINO_CLI_PATH).toBe('embedded-mcp-no-such-tool');
    // The child's own view, after Windows has filled in what it copies from a parent.
    expect(seen.PATH).toBe(work);
    expect(seen.TEMP).toBe(work);
    expect(seen.ARDUINO_DIRECTORIES_DATA).toBeUndefined();
    expect(seen.IDF_TOOLS_PATH).toBeUndefined();
  });

  it('accepts exit 1 only when clean JSON reports an unusable setup', () => {
    const entry = path.join(work, 'entry.mjs');
    fs.writeFileSync(
      entry,
      'console.log(JSON.stringify({ reports: [{ status: "unusable" }] })); process.exitCode = 1;\n',
    );
    expect(runDoctor(entry, work)).toMatchObject({ reports: [{ status: 'unusable' }] });

    fs.writeFileSync(
      entry,
      'console.log(JSON.stringify({ reports: [{ status: "ok" }] })); process.exitCode = 1;\n',
    );
    expect(() => runDoctor(entry, work)).toThrow('--doctor exited 1');

    fs.writeFileSync(entry, 'console.log("not JSON"); process.exitCode = 1;\n');
    expect(() => runDoctor(entry, work)).toThrow('--doctor did not print clean JSON');
  });
});
