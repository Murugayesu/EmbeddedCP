/**
 * mpremote's own command language as an injection surface.
 *
 * Verified against mpremote 1.29.0: an argument equal to `+` anywhere ends the
 * current command and starts another, and argparse reads a leading `-` as an
 * option. Each test here states a way that could have gone wrong.
 */

import { describe, expect, it } from 'vitest';
import {
  assertCopiedNames,
  assertExplicitPort,
  assertPort,
  assertRemotePath,
  assertSnippet,
  devsArgv,
  infoArgv,
  lsArgv,
  putArgv,
  runArgv,
} from '../../../../src/adapters/micropython/argv.js';
import { MPY_INFO_SCRIPT } from '../../../../src/adapters/micropython/info-script.js';
import { isEmbeddedError } from '../../../../src/core/errors.js';

const LOCAL = '/home/user/project/app.py';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (isEmbeddedError(err)) return err.code;
    throw err;
  }
  return 'no error';
}

describe('assertPort', () => {
  it.each([
    ['COM3', 'COM3'],
    ['com250', 'COM250'],
    ['\\\\.\\COM10', 'COM10'],
    ['/dev/ttyACM0', '/dev/ttyACM0'],
    ['/dev/tty.usbmodem1101', '/dev/cu.usbmodem1101'],
    [
      '/dev/serial/by-id/usb-Raspberry_Pi_Pico-if00',
      '/dev/serial/by-id/usb-Raspberry_Pi_Pico-if00',
    ],
  ])('accepts %s', (input, expected) => {
    expect(assertPort(input)).toBe(expected);
  });

  it.each([
    'auto',
    'list',
    'id:E66138935F123456',
    'port:COM3',
    'socket://127.0.0.1:4000',
    'rfc2217://10.0.0.1:2217',
    'loop://',
    '+',
    '-h',
    '--help',
    '',
    'COM0',
    'COM3 exec',
    '/dev/../etc/passwd',
    'ttyACM0',
  ])('refuses %j, which connect would treat as something other than a port', (port) => {
    expect(codeOf(() => assertPort(port))).toBe('INVALID_ARGUMENT');
  });
});

describe('assertRemotePath', () => {
  it.each([
    ['', ''],
    [':', ''],
    ['main.py', 'main.py'],
    [':main.py', 'main.py'],
    ['/lib/mod.py', '/lib/mod.py'],
    ['lib/', 'lib/'],
    ['a+b.py', 'a+b.py'],
    ['my file.py', 'my file.py'],
  ])('accepts %j', (input, expected) => {
    expect(assertRemotePath(input)).toBe(expected);
  });

  it.each([
    '+',
    ':+',
    ' + ',
    '-r',
    ':-rf',
    '--force',
    '..',
    '../boot.py',
    'lib/../../boot.py',
    'a:b',
    '::main.py',
    'lib\\mod.py',
    'a\nb',
    'a\0b',
    'x'.repeat(256),
  ])('refuses %j', (path) => {
    expect(codeOf(() => assertRemotePath(path))).toBe('INVALID_ARGUMENT');
  });

  it.each([
    "x'); import os; os.remove('main.py'); ('",
    'x"); import os; os.remove("main.py"); ("',
    "it's.py",
    'say"hi".py',
    'trailing\\',
    'a\tb',
    'a\rb',
    'a\x7fb',
    'a\x85b',
  ])('refuses %j, which could end a Python string on the board', (path) => {
    expect(codeOf(() => assertRemotePath(path))).toBe('INVALID_ARGUMENT');
  });

  it('applies through the argv builders, so no tool can skip it', () => {
    const quoted = "x'); import os; os.remove('main.py'); ('";
    expect(codeOf(() => lsArgv('COM7', quoted))).toBe('INVALID_ARGUMENT');
    expect(
      codeOf(() =>
        putArgv({ port: 'COM7', local: LOCAL, remotePath: quoted, recursive: false, reset: false }),
      ),
    ).toBe('INVALID_ARGUMENT');
  });
});

describe('assertCopiedNames', () => {
  it.each([[['main.py', 'lib/mod.py']], [['my file.py']], [['a+b.py']]])(
    'lets %j through',
    (names) => {
      expect(codeOf(() => assertCopiedNames(names))).toBe('no error');
    },
  );

  it.each([
    [["it's.py"]],
    [['app', "lib/it's.py"]],
    [['app', 'lib/say"hi".py']],
    [['app', 'back\\slash.py']],
    [['app', 'line\nbreak.py']],
  ])('refuses %j, whose name mpremote would paste into Python', (names) => {
    expect(codeOf(() => assertCopiedNames(names))).toBe('INVALID_ARGUMENT');
  });
});

describe('assertSnippet', () => {
  it('passes real Python through untouched, including a + inside an expression', () => {
    const code = 'x = 1 + 2\nprint(x)';
    expect(assertSnippet(code)).toBe(code);
  });

  it.each(['+', ' +\n', '-c', '--no-follow', '', '   ', 'x'.repeat(8001)])('refuses %j', (code) => {
    expect(codeOf(() => assertSnippet(code))).toBe('INVALID_ARGUMENT');
  });
});

describe('argv building', () => {
  it('reads with resume, so a query does not soft-reset the board', () => {
    expect(infoArgv('COM7')).toEqual(['connect', 'COM7', 'resume', 'exec', MPY_INFO_SCRIPT]);
    expect(lsArgv('COM7', '/lib')).toEqual(['connect', 'COM7', 'resume', 'fs', 'ls', ':/lib']);
    expect(lsArgv('COM7', '')).toEqual(['connect', 'COM7', 'resume', 'fs', 'ls', ':']);
  });

  it('copies with the destination marked remote, recursively only for a folder', () => {
    expect(
      putArgv({ port: 'COM7', local: LOCAL, remotePath: '', recursive: false, reset: false }),
    ).toEqual(['connect', 'COM7', 'fs', 'cp', LOCAL, ':']);
    expect(
      putArgv({ port: 'COM7', local: LOCAL, remotePath: 'lib', recursive: true, reset: false }),
    ).toEqual(['connect', 'COM7', 'fs', 'cp', '-r', LOCAL, ':lib']);
  });

  it('adds a separator only for its own fixed reset command', () => {
    const argv = putArgv({
      port: 'COM7',
      local: LOCAL,
      remotePath: '',
      recursive: false,
      reset: true,
    });
    expect(argv.filter((a) => a === '+')).toHaveLength(1);
    expect(argv.slice(argv.indexOf('+'))).toEqual([
      '+',
      'exec',
      '--no-follow',
      'import time, machine; time.sleep_ms(100); machine.reset()',
    ]);
  });

  it('adds no separator otherwise', () => {
    const plain = putArgv({
      port: 'COM7',
      local: LOCAL,
      remotePath: 'a+b',
      recursive: true,
      reset: false,
    });
    expect(plain).not.toContain('+');
    expect(runArgv({ port: 'COM7', file: LOCAL, follow: true })).not.toContain('+');
    expect(runArgv({ port: 'COM7', code: 'print(1 + 2)', follow: true })).not.toContain('+');
  });

  it('refuses a local path that would be syntax rather than a file', () => {
    const put = (local: string) => () =>
      putArgv({ port: 'COM7', local, remotePath: '', recursive: false, reset: false });
    expect(codeOf(put('+'))).toBe('INVALID_ARGUMENT');
    expect(codeOf(put('-r'))).toBe('INVALID_ARGUMENT');
    expect(codeOf(() => runArgv({ port: 'COM7', file: '+', follow: true }))).toBe(
      'INVALID_ARGUMENT',
    );
  });

  it('runs a file or snippet with --no-follow when asked', () => {
    expect(runArgv({ port: 'COM7', file: LOCAL, follow: false })).toEqual([
      'connect',
      'COM7',
      'run',
      '--no-follow',
      LOCAL,
    ]);
    expect(runArgv({ port: 'COM7', code: 'print(1)', follow: false })).toEqual([
      'connect',
      'COM7',
      'exec',
      '--no-follow',
      'print(1)',
    ]);
  });
});

describe('assertExplicitPort, the last check before mpremote starts', () => {
  it.each([
    [['connect', 'COM7', 'resume', 'fs', 'ls', ':']],
    [['connect', '/dev/ttyACM0', 'exec', 'print(1)']],
    [devsArgv()],
  ])('lets %j through', (args) => {
    expect(() => assertExplicitPort(args)).not.toThrow();
  });

  it.each([
    [[]],
    [['exec', 'print(1)']],
    [['fs', 'ls', ':']],
    [['run', 'app.py']],
    [['repl']],
    [['resume', 'exec', 'print(1)']],
    [['connect']],
    [['connect', 'auto']],
    [['connect', 'auto', 'exec', 'print(1)']],
    [['connect', 'auto', 'list']],
    [['connect', 'list', 'exec', 'print(1)']],
    [['connect', 'id:1234', 'exec', 'print(1)']],
    [['connect', 'port:COM7', 'exec', 'print(1)']],
    [['connect', 'socket://127.0.0.1:1', 'exec', 'print(1)']],
    [['connect', '<port>', 'exec', 'print(1)']],
    // Connecting with no action falls through to an interactive REPL.
    [['connect', 'COM7']],
    [['a0', 'exec', 'print(1)']],
    [['c1', 'exec', 'print(1)']],
  ])('stops %j', (args) => {
    expect(codeOf(() => assertExplicitPort(args))).toBe('INTERNAL');
  });
});

describe('port names shared with every other adapter', () => {
  it('accepts a stable Linux by-path name', () => {
    const name = '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.0-port0';
    expect(assertPort(name)).toBe(name);
  });

  it.each(['COM5\n', ' COM5', 'COM5" & calc', '/dev/../etc/passwd', 'socket://10.0.0.1:23'])(
    'refuses %j whole, rather than trimming it into something valid',
    (port) => {
      expect(() => assertPort(port)).toThrow();
    },
  );
});
