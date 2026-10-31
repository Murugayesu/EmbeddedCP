/**
 * Board Manager URLs: what is accepted, and what reaches arduino-cli.
 *
 * The merge is the part that matters most. Recorded on 1.5.1, `--additional-urls`
 * replaces the configured list, so a call that passes only its own URL hides
 * every core the user configured.
 */

import { describe, expect, it } from 'vitest';
import {
  coreInstallArgv,
  coreListArgv,
  coreUpdateIndexArgv,
} from '../../../../src/adapters/arduino/argv.js';
import {
  assertAdditionalUrls,
  BoardIndexes,
  knownIndexUrl,
  MAX_ADDITIONAL_URLS,
} from '../../../../src/adapters/arduino/board-manager.js';
import { EmbeddedError } from '../../../../src/core/errors.js';

const A = 'https://example.com/package_a_index.json';
const B = 'https://example.com/package_b_index.json';

function rejected(urls: string[]): EmbeddedError {
  try {
    assertAdditionalUrls(urls);
  } catch (err) {
    if (err instanceof EmbeddedError) return err;
    throw err;
  }
  throw new Error('it was accepted');
}

describe('assertAdditionalUrls', () => {
  it('accepts https URLs unchanged', () => {
    expect(assertAdditionalUrls([A, B])).toEqual([A, B]);
  });

  it('refuses anything but https, because an index names binaries this machine runs', () => {
    for (const url of [
      'http://example.com/package_x_index.json',
      'file:///etc/passwd',
      'ftp://example.com/x.json',
    ]) {
      expect(rejected([url]).code).toBe('INVALID_ARGUMENT');
    }
    expect(rejected(['http://example.com/x.json']).message).toContain('only https');
  });

  it('refuses a comma, which arduino-cli would split into two URLs', () => {
    expect(rejected([`${A},${B}`]).message).toContain('comma');
  });

  it('refuses a value that could read as a flag, or that hides a second argument', () => {
    expect(rejected(['--config-file=/tmp/x']).code).toBe('INVALID_ARGUMENT');
    expect(rejected(['https://example.com/x.json --json']).code).toBe('INVALID_ARGUMENT');
    expect(rejected(['https://example.com/\nx.json']).code).toBe('INVALID_ARGUMENT');
  });

  it('refuses credentials in the URL, which would land in logs and dry runs', () => {
    expect(rejected(['https://user:secret@example.com/x.json']).message).toContain('password');
  });

  it('caps how many it takes', () => {
    const many = Array.from({ length: MAX_ADDITIONAL_URLS + 1 }, (_, i) => `${A}?${i}`);
    expect(rejected(many).code).toBe('INVALID_ARGUMENT');
  });
});

describe('knownIndexUrl', () => {
  it('finds the index from a core id or a full FQBN, whatever the case of the packager', () => {
    const url = 'https://espressif.github.io/arduino-esp32/package_esp32_index.json';
    expect(knownIndexUrl('esp32:esp32')).toBe(url);
    expect(knownIndexUrl('esp32:esp32@3.0.5')).toBe(url);
    expect(knownIndexUrl('esp32:esp32:esp32s3:PSRAM=opi')).toBe(url);
    expect(knownIndexUrl('STMicroelectronics:stm32')).toContain('stmicroelectronics');
    expect(knownIndexUrl('stmicroelectronics:stm32')).toContain('stmicroelectronics');
  });

  it('knows nothing about Arduino official cores or an unknown packager', () => {
    expect(knownIndexUrl('arduino:avr')).toBeUndefined();
    expect(knownIndexUrl('nosuch:thing')).toBeUndefined();
    // Object.prototype keys must not read as packagers.
    expect(knownIndexUrl('constructor:x')).toBeUndefined();
  });
});

describe('BoardIndexes', () => {
  it('leaves the flag off when there is nothing to add', () => {
    expect(new BoardIndexes([]).forCall()).toEqual([]);
    expect(new BoardIndexes([A]).forCall()).toEqual([]);
  });

  it('keeps the configured URLs when adding one, because the flag replaces the list', () => {
    expect(new BoardIndexes([A]).forCall({ explicit: [B] })).toEqual([A, B]);
  });

  it('adds nothing for a URL the config already has', () => {
    expect(new BoardIndexes([A]).forCall({ explicit: [A] })).toEqual([]);
  });

  it('brings in the well-known index for a core', () => {
    const url = knownIndexUrl('rp2040:rp2040');
    expect(new BoardIndexes([A]).forCall({ target: 'rp2040:rp2040' })).toEqual([A, url]);
    expect(new BoardIndexes([]).forCall({ target: 'arduino:avr' })).toEqual([]);
  });

  it('remembers a URL for later calls in this server, and not in another one', () => {
    const one = new BoardIndexes([]);
    one.remember([B]);
    expect(one.forCall()).toEqual([B]);
    expect(new BoardIndexes([]).forCall()).toEqual([]);
  });
});

describe('argument vectors', () => {
  it('passes one comma-joined value before the separator', () => {
    const argv = coreInstallArgv('esp32:esp32', { additionalUrls: [A, B] });
    expect(
      argv.slice(argv.indexOf('--additional-urls'), argv.indexOf('--additional-urls') + 2),
    ).toEqual(['--additional-urls', `${A},${B}`]);
    expect(argv.indexOf('--additional-urls')).toBeLessThan(argv.indexOf('--'));
    expect(argv.at(-1)).toBe('esp32:esp32');
  });

  it('adds no flag for an empty list', () => {
    expect(coreListArgv({ additionalUrls: [] })).toEqual(['core', 'list', '--json', '--no-color']);
    expect(coreUpdateIndexArgv()).toEqual(['core', 'update-index', '--json', '--no-color']);
  });
});
