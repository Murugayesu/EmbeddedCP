/** Parsers against fixtures; the README says which of those came from what. */

import { describe, expect, it } from 'vitest';
import {
  OutputTail,
  parseBoardInfo,
  parseDevs,
  parseLs,
  parseTraceback,
  parseUpToDate,
} from '../../../../src/adapters/micropython/parse.js';
import { fixture } from './helpers.js';

describe('parseBoardInfo', () => {
  it('reads the fixed script output, ignoring what boot.py printed around it', () => {
    const info = parseBoardInfo(`boot.py says hi\r\n${fixture('info-rp2040.handwritten.txt')}`);
    expect(info).toEqual({
      implementation: 'micropython',
      version: '1.24.1',
      machine: 'Raspberry Pi Pico with RP2040',
      platform: 'rp2',
      release: '1.24.1',
      memFreeBytes: 182000,
      memAllocBytes: 5000,
      fsTotalBytes: 1441792,
      fsFreeBytes: 1400832,
    });
  });

  it('accepts a board that lacks some facts', () => {
    expect(parseBoardInfo('@mpy:name=micropython\n')).toEqual({ implementation: 'micropython' });
  });

  it('returns nothing when no line carries the marker', () => {
    expect(parseBoardInfo('hello\n')).toBeUndefined();
  });
});

describe('parseLs', () => {
  it('tells files from directories and skips the echoed command', () => {
    expect(parseLs(fixture('sim-ls-root.stdout.txt'))).toEqual([
      { name: 'boot.py', isDirectory: false, sizeBytes: 9 },
      { name: 'lib', isDirectory: true, sizeBytes: 0 },
    ]);
  });

  it('keeps a name containing spaces, and copes with CRLF', () => {
    expect(parseLs('ls :\r\n         12 my file.py\r\n')).toEqual([
      { name: 'my file.py', isDirectory: false, sizeBytes: 12 },
    ]);
  });
});

describe('parseUpToDate', () => {
  it('lists the files mpremote skipped', () => {
    expect(parseUpToDate(fixture('sim-cp-tree-up-to-date.stdout.txt'))).toEqual([
      './app/main.py',
      './app/sub/mod.py',
    ]);
  });
});

describe('parseDevs', () => {
  it('keeps ports with a USB identity, including one with an empty serial', () => {
    expect(parseDevs(fixture('devs.stdout.txt'))).toEqual([
      { device: 'COM6', vendorId: '2e8a', productId: '8042' },
      { device: 'COM13', vendorId: '1a86', productId: '7523' },
    ]);
  });
});

describe('parseTraceback', () => {
  it('reports where it was raised, in the local file, with the caller as context', () => {
    const parsed = parseTraceback(fixture('run-traceback.handwritten.txt'), 'C:\\app\\boom.py');
    expect(parsed?.type).toBe('ValueError');
    expect(parsed?.message).toBe('bad value');
    expect(parsed?.diagnostics).toEqual([
      {
        severity: 'error',
        message: 'ValueError: bad value',
        code: 'ValueError',
        file: 'C:\\app\\boom.py',
        line: 3,
        context: [{ file: 'C:\\app\\boom.py', line: 4, message: 'called from <module>' }],
      },
    ]);
  });

  it('handles a syntax error, which has no `in` clause', () => {
    const parsed = parseTraceback(fixture('run-syntax-error.handwritten.txt'), '<snippet>');
    expect(parsed?.type).toBe('SyntaxError');
    expect(parsed?.diagnostics[0]).toMatchObject({ file: '<snippet>', line: 1 });
  });

  it('keeps a module file name the board reported', () => {
    const text =
      'Traceback (most recent call last):\n  File "lib/x.py", line 7, in go\nOSError: [Errno 2] ENOENT\n';
    expect(parseTraceback(text, 'main.py')?.diagnostics[0]).toMatchObject({
      file: 'lib/x.py',
      line: 7,
      code: 'OSError',
      message: 'OSError: [Errno 2] ENOENT',
    });
  });

  it('accepts an exception with an empty message', () => {
    const text =
      'Traceback (most recent call last):\n  File "<stdin>", line 1, in <module>\nKeyboardInterrupt: \n';
    expect(parseTraceback(text)?.type).toBe('KeyboardInterrupt');
  });

  it('uses the last traceback when the script printed an earlier one', () => {
    const first =
      'Traceback (most recent call last):\n  File "<stdin>", line 1, in <module>\nKeyError: a\n';
    const last =
      'Traceback (most recent call last):\n  File "<stdin>", line 9, in <module>\nTypeError: b\n';
    expect(parseTraceback(first + last)?.type).toBe('TypeError');
  });

  it('finds nothing in ordinary output', () => {
    expect(parseTraceback('hello\nworld\n')).toBeUndefined();
  });
});

describe('OutputTail', () => {
  it('keeps the end, because the last lines explain a stalled script', () => {
    const tail = new OutputTail(10);
    for (const line of ['aaaa', 'bbbb', 'cccc']) tail.push(line);
    expect(tail.toString().endsWith('cccc\n')).toBe(true);
    expect(tail.toString().length).toBeLessThanOrEqual(10);
    expect(tail.truncated).toBe(true);
  });
});
