import { describe, expect, it } from 'vitest';
import { EmbeddedError } from '../../../../src/core/errors.js';
import {
  buildBatchInvocation,
  isSafeCmdArg,
  resolveSystem32Binary,
} from '../../../../src/core/process/bat.js';

describe('cmd.exe argument safety', () => {
  it('accepts ordinary paths and flags', () => {
    for (const arg of ['C:\\Espressif\\export.bat', '--flag', 'esp-idf-v5.5', '/O:2', 'a b']) {
      expect(isSafeCmdArg(arg), arg).toBe(true);
    }
  });

  it('rejects every character cmd.exe would reinterpret', () => {
    // Each of these is a command separator, a redirect, an escape, or a
    // variable expansion once cmd.exe re-parses the line.
    for (const arg of [
      'a&b',
      'a|b',
      'a>b',
      'a<b',
      'a^b',
      '%PATH%',
      '!DELAYED!',
      'a"b',
      'a`b',
      'a\nb',
    ]) {
      expect(isSafeCmdArg(arg), arg).toBe(false);
    }
  });

  it('builds a cmd.exe line with the flags that make quoting predictable', () => {
    const inv = buildBatchInvocation('C:\\Espressif\\export.bat', ['esp-idf-v5.5']);
    expect(inv.file).toMatch(/^[A-Za-z]:\\.*\\cmd\.exe$/i);
    expect(inv.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(inv.args[3]).toBe('"C:\\Espressif\\export.bat esp-idf-v5.5"');
    expect(inv.windowsVerbatimArguments).toBe(true);
  });

  it('resolves cmd.exe without PATH via comSpec, env.ComSpec, SystemRoot, windir, or C:\\Windows', () => {
    expect(
      buildBatchInvocation('a.bat', [], 'D:\\Custom\\cmd.exe', {
        ComSpec: 'E:\\Other\\cmd.exe',
      }).file,
    ).toBe('D:\\Custom\\cmd.exe');

    expect(
      buildBatchInvocation('a.bat', [], undefined, {
        ComSpec: 'D:\\Windows\\System32\\cmd.exe',
      }).file,
    ).toBe('D:\\Windows\\System32\\cmd.exe');

    expect(
      buildBatchInvocation('a.bat', [], undefined, {
        ComSpec: 'cmd.exe',
        SystemRoot: 'D:\\WinRoot',
      }).file,
    ).toBe('D:\\WinRoot\\System32\\cmd.exe');

    expect(
      buildBatchInvocation('a.bat', [], undefined, {
        ComSpec: '/bin/sh',
        SystemRoot: 'relative\\path',
        windir: 'E:\\WinDir',
      }).file,
    ).toBe('E:\\WinDir\\System32\\cmd.exe');

    expect(buildBatchInvocation('a.bat', [], undefined, {}).file).toBe(
      'C:\\Windows\\System32\\cmd.exe',
    );
  });

  it('resolves System32 binaries such as taskkill.exe under stripped env', () => {
    expect(resolveSystem32Binary('taskkill.exe', {})).toBe('C:\\Windows\\System32\\taskkill.exe');
    expect(resolveSystem32Binary('taskkill.exe', { SystemRoot: 'D:\\Windows' })).toBe(
      'D:\\Windows\\System32\\taskkill.exe',
    );
    expect(resolveSystem32Binary('taskkill.exe', { SystemRoot: 'bad', windir: 'E:\\Win' })).toBe(
      'E:\\Win\\System32\\taskkill.exe',
    );
  });

  it('quotes only the arguments that contain spaces', () => {
    const inv = buildBatchInvocation('C:\\Program Files\\tool.bat', ['plain']);
    expect(inv.args[3]).toBe('""C:\\Program Files\\tool.bat" plain"');
  });

  it('refuses rather than trying to escape a dangerous argument', () => {
    // Escaping cmd.exe correctly is not reliably possible, so this must fail
    // closed instead of guessing.
    expect(() => buildBatchInvocation('run.bat', ['x & calc.exe'])).toThrow(EmbeddedError);
    try {
      buildBatchInvocation('run.bat', ['x & calc.exe']);
    } catch (err) {
      expect((err as EmbeddedError).code).toBe('ARG_UNSAFE_FOR_CMD');
    }
  });
});
