/**
 * The argument builders on their own.
 *
 * The property being pinned is that nothing is ever concatenated into a command
 * string: a sketch path with a space, a quote or a semicolon must arrive as one
 * argv element, and a query that starts with a dash must not become a flag.
 */

import { describe, expect, it } from 'vitest';
import {
  boardListArgv,
  compileArgv,
  compileShowPropertiesArgv,
  libSearchArgv,
  uploadArgv,
} from '../../../../src/adapters/arduino/argv.js';

describe('positional arguments', () => {
  it('keeps a path containing spaces as a single element', () => {
    const sketch = '/Users/someone/Desktop/Projects/My Sketch';
    const argv = compileArgv({ sketch, fqbn: 'arduino:avr:uno' });
    expect(argv.at(-1)).toBe(sketch);
    expect(argv.filter((a) => a.includes('My Sketch'))).toHaveLength(1);
  });

  it('keeps shell metacharacters inert rather than escaping them', () => {
    const sketch = '/tmp/weird; rm -rf $HOME/`whoami`';
    expect(compileArgv({ sketch, fqbn: 'arduino:avr:uno' }).at(-1)).toBe(sketch);
  });

  it('puts a search term after -- so a leading dash cannot become a flag', () => {
    const argv = libSearchArgv('--names');
    expect(argv.slice(-2)).toEqual(['--', '--names']);
    // The one before the separator is the real flag this builder adds.
    expect(argv.indexOf('--omit-releases-details')).toBeLessThan(argv.indexOf('--'));
  });
});

describe('flags', () => {
  it('emits nothing optional when nothing optional was asked for', () => {
    expect(boardListArgv()).toEqual(['board', 'list', '--json', '--no-color']);
  });

  it('repeats --libraries rather than joining with commas', () => {
    const argv = compileArgv({
      sketch: '/roots/Blink',
      fqbn: 'arduino:avr:uno',
      libraries: ['/roots/lib,one', '/roots/lib two'],
    });
    expect(argv.filter((a) => a === '--libraries')).toHaveLength(2);
    expect(argv).toContain('/roots/lib,one');
    expect(argv).toContain('/roots/lib two');
  });

  it('asks for the build directory with a bare --show-properties that cannot swallow the next flag', () => {
    expect(compileShowPropertiesArgv('/roots/Blink', 'arduino:avr:uno')).toEqual([
      'compile',
      '--fqbn',
      'arduino:avr:uno',
      '--show-properties',
      '--json',
      '--no-color',
      '--',
      '/roots/Blink',
    ]);
  });

  it('always ends the upload vector with the sketch after a separator', () => {
    const argv = uploadArgv({
      sketch: '/roots/Blink',
      fqbn: 'arduino:avr:uno',
      port: '/dev/cu.usbmodem1101',
    });
    expect(argv).toEqual([
      'upload',
      '--fqbn',
      'arduino:avr:uno',
      '--port',
      '/dev/cu.usbmodem1101',
      '--json',
      '--no-color',
      '--',
      '/roots/Blink',
    ]);
  });
});
