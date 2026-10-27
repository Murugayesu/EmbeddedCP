/**
 * A header Windows could not open is not a missing library.
 *
 * The envelope below is the shape arduino-cli 1.5.1 printed on Windows 11
 * (LongPathsEnabled = 0, arduino:avr 1.8.6) for a sketch including a library
 * that lives under a long folder: the CLI resolved the library and listed it in
 * `used_libraries`, and the compiler then reported the header as not found. The
 * user name is redacted and the fields this module does not read are dropped;
 * the directory depth is kept, because the length is the whole point.
 *
 * Windows is injected as an `OsInfo`, so these run from any host.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CompileEnvelope } from '../../../../src/adapters/arduino/cli.js';
import {
  longIncludePath,
  WINDOWS_MAX_PATH_CHARS,
} from '../../../../src/adapters/arduino/long-paths.js';
import { COMPILE_CODES, parseCompileEnvelope } from '../../../../src/adapters/arduino/parse.js';
import type { RawCompileResult, RawUsedLibrary } from '../../../../src/adapters/arduino/wire.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { baseRunner, call, createHarness, makeFakeCli, tempDir } from './helpers.js';

const win32 = buildOsInfo('win32', { env: {} });
const darwin = buildOsInfo('darwin', { env: {} });

const DEEP =
  'C:\\Users\\user\\Documents\\Projects\\aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' +
  '\\cccccccccccccccccccccccccccccc\\dddddddddddddddddddddddddddddd\\eeeeeeeeeeeeeeeeeeeeeeeeeeeeee' +
  '\\ffffffffffffffffffffffffffffff\\gggggggggggggggggggggggggggggg';

const longLib: RawUsedLibrary = {
  name: 'LongLib',
  install_dir: `${DEEP}\\libraries\\LongLib`,
  source_dir: `${DEEP}\\libraries\\LongLib\\src`,
  provides_includes: ['LongLib.h'],
};

function recordedEnvelope(libraries: RawUsedLibrary[] = [longLib]): CompileEnvelope {
  const raw: RawCompileResult = {
    compiler_out: '',
    compiler_err: `${DEEP}\\UsesLib\\UsesLib.ino:1:10: fatal error: LongLib.h: No such file or directory\ncompilation terminated.\n`,
    builder_result: {
      build_path:
        'C:\\Users\\user\\AppData\\Local\\arduino\\sketches\\792316699FA9F09A33FAA8F6DAFF1AFA',
      used_libraries: libraries,
      diagnostics: [
        {
          severity: 'FATAL',
          message: 'LongLib.h: No such file or directory',
          file: `${DEEP}\\UsesLib\\UsesLib.ino`,
          line: 1,
          column: 10,
        },
      ],
    },
    success: false,
    error: 'Error during build: exit status 1',
  };
  return {
    argv: ['compile'],
    raw,
    run: {
      code: 1,
      signal: null,
      stdout: JSON.stringify(raw),
      stderr: '',
      truncated: false,
      durationMs: 1,
      timedOut: false,
      cancelled: false,
      command: 'arduino-cli',
      args: ['compile'],
      display: 'arduino-cli compile',
    },
  };
}

describe('longIncludePath', () => {
  it('names the library and the path the compiler could not open', () => {
    const found = longIncludePath('LongLib.h', [longLib], win32);
    expect(found?.library).toBe('LongLib');
    expect(found?.path).toBe(`${DEEP}\\libraries\\LongLib\\src\\LongLib.h`);
    expect(found?.length).toBeGreaterThan(WINDOWS_MAX_PATH_CHARS);
  });

  it('matches the header name case-insensitively, as Windows opens it', () => {
    expect(longIncludePath('longlib.h', [longLib], win32)?.library).toBe('LongLib');
  });

  it('says nothing off Windows, where the limit does not apply', () => {
    expect(longIncludePath('LongLib.h', [longLib], darwin)).toBeUndefined();
  });

  it('does not blame a long library for a header it does not provide', () => {
    expect(longIncludePath('Servo.h', [longLib], win32)).toBeUndefined();
  });

  it('does not fire for a library whose header path fits', () => {
    const short: RawUsedLibrary = {
      ...longLib,
      source_dir: 'C:\\Arduino\\libraries\\LongLib\\src',
    };
    expect(longIncludePath('LongLib.h', [short], win32)).toBeUndefined();
  });

  it('puts the boundary at 259 characters, MAX_PATH less its terminator', () => {
    const header = 'LongLib.h';
    const dirFor = (total: number) => `C:\\${'x'.repeat(total - 3 - 1 - header.length)}`;
    const at = (total: number): RawUsedLibrary => ({ ...longLib, source_dir: dirFor(total) });
    expect(longIncludePath(header, [at(259)], win32)).toBeUndefined();
    expect(longIncludePath(header, [at(260)], win32)?.length).toBe(260);
  });
});

describe('parseCompileEnvelope on Windows', () => {
  it('reclassifies the missing header as PATH_TOO_LONG and stops advising an install', () => {
    const outcome = parseCompileEnvelope(recordedEnvelope(), { os: win32 });
    const diagnostic = outcome.diagnostics[0];

    expect(diagnostic?.code).toBe(COMPILE_CODES.pathTooLong);
    expect(diagnostic?.message).toBe('LongLib.h: No such file or directory');
    expect(diagnostic?.context?.at(-1)?.file).toBe(`${DEEP}\\libraries\\LongLib\\src\\LongLib.h`);
    expect(outcome.remediation.join('\n')).toContain('too deep for the compiler on Windows');
    expect(outcome.remediation.join('\n')).not.toContain('arduino_lib_install');
  });

  it('keeps the missing-library advice when no OS is given, as for recorded output', () => {
    const outcome = parseCompileEnvelope(recordedEnvelope());
    expect(outcome.diagnostics[0]?.code).toBe(COMPILE_CODES.missingLibrary);
    expect(outcome.remediation.join('\n')).toContain('arduino_lib_install');
  });

  it('keeps the missing-library advice when the CLI resolved no library at all', () => {
    const outcome = parseCompileEnvelope(recordedEnvelope([]), { os: win32 });
    expect(outcome.diagnostics[0]?.code).toBe(COMPILE_CODES.missingLibrary);
  });
});

describe('arduino_compile', () => {
  let root: string;
  let cliPath: string;
  let sketch: string;

  beforeAll(async () => {
    root = await tempDir('embedded-mcp-long-path-');
    cliPath = await makeFakeCli(root);
    sketch = path.join(root, 'UsesLib');
    await fs.mkdir(sketch, { recursive: true });
    await fs.writeFile(path.join(sketch, 'UsesLib.ino'), '#include <LongLib.h>\n');
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('reads the platform from the injected OsInfo, not from the host', async () => {
    const raw = recordedEnvelope().raw;
    const runner = baseRunner()
      .on('arduino-cli', ['compile'])
      .reply({ code: 1, stdout: JSON.stringify(raw) });
    const h = createHarness({ cliPath, projectRoots: [root], runner });

    const codes = (data: Record<string, unknown> | undefined) =>
      ((data?.diagnostics ?? []) as Array<{ code?: string }>).map((d) => d.code);

    const before = await call(h, 'arduino_compile', { sketch, fqbn: 'arduino:avr:uno' });
    expect(codes(before.envelope.data)).toEqual([COMPILE_CODES.missingLibrary]);

    h.ctx.os = win32;
    const after = await call(h, 'arduino_compile', { sketch, fqbn: 'arduino:avr:uno' });
    expect(codes(after.envelope.data)).toEqual([COMPILE_CODES.pathTooLong]);
    expect(after.summary).toContain('too deep for the compiler on Windows');
  });
});
