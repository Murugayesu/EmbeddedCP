import { describe, expect, it } from 'vitest';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { buildBatchInvocation, isSafeCmdArg } from '../../../../src/core/process/bat.js';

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
    expect(inv.file).toBe('cmd.exe');
    expect(inv.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(inv.args[3]).toBe('"C:\\Espressif\\export.bat esp-idf-v5.5"');
    expect(inv.windowsVerbatimArguments).toBe(true);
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
