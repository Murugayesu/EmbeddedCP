/**
 * Parsers for what a Pi reports. Every fixture here is hand-written from Raspberry
 * Pi's documentation [R]: no Pi has been used, as the fixture README says.
 */

import { describe, expect, it } from 'vitest';
import {
  parseDisk,
  parseInterfaces,
  parseMemory,
  parseOsRelease,
  parseSections,
  parseTemperature,
  parseThrottled,
  piFamily,
} from '../../../../src/adapters/rpi/parse.js';
import { fixture } from './helpers.js';

const sections = (name: string) => parseSections(fixture(`rpi-info/${name}.handwritten.txt`));

describe('piFamily', () => {
  it.each([
    ['Raspberry Pi 3 Model B Plus Rev 1.3', 'Pi 3'],
    ['Raspberry Pi 4 Model B Rev 1.4', 'Pi 4'],
    ['Raspberry Pi 5 Model B Rev 1.0', 'Pi 5'],
    ['Raspberry Pi Zero 2 W Rev 1.0', 'Pi Zero 2 W'],
    ['Raspberry Pi Compute Module 4 Rev 1.0', 'Pi 4'],
    ['Raspberry Pi Model B Rev 2', 'other Raspberry Pi'],
    ['Jetson Nano', 'not a Pi'],
  ])('%s is %s', (model, family) => {
    expect(piFamily(model)).toBe(family);
  });

  it('calls a missing model not a Pi', () => {
    expect(piFamily(undefined)).toBe('not a Pi');
  });
});

describe('parseSections', () => {
  it('splits the script output and shows it reached the end', () => {
    const parsed = sections('pi4-bookworm');
    expect(parsed.get('model')).toEqual(['Raspberry Pi 4 Model B Rev 1.4']);
    expect(parsed.has('end')).toBe(true);
  });

  it('shows when output was cut short', () => {
    expect(parseSections('@@model\nRaspberry Pi 4\n@@os\n').has('end')).toBe(false);
  });

  it('handles CRLF', () => {
    expect(parseSections('@@kernel\r\n6.6\r\n').get('kernel')).toEqual(['6.6']);
  });
});

describe('parseOsRelease', () => {
  it('reads quoted and bare values', () => {
    expect(parseOsRelease(sections('pi4-bookworm').get('os') ?? [])).toEqual({
      prettyName: 'Debian GNU/Linux 12 (bookworm)',
      id: 'debian',
      versionId: '12',
      codename: 'bookworm',
    });
  });
});

describe('parseTemperature', () => {
  it('reads vcgencmd', () => {
    expect(parseTemperature(["temp=42.8'C"])).toBe(42.8);
  });

  it.each([[[]], [['VCHI initialization failed']], [["temp=abc'C"]]])(
    'gives nothing for %j',
    (lines) => {
      expect(parseTemperature(lines)).toBeUndefined();
    },
  );
});

describe('parseThrottled', () => {
  it('calls zero healthy', () => {
    expect(parseThrottled(['throttled=0x0'])).toEqual({
      raw: '0x0',
      healthy: true,
      now: [],
      sinceBoot: [],
    });
  });

  it('decodes the documented example into words', () => {
    expect(parseThrottled(['throttled=0x50005'])).toEqual({
      raw: '0x50005',
      healthy: false,
      now: ['under-voltage', 'throttled'],
      sinceBoot: ['under-voltage', 'throttled'],
    });
  });

  it('separates past trouble from present trouble', () => {
    const state = parseThrottled(['throttled=0x80000']);
    expect(state?.now).toEqual([]);
    expect(state?.sinceBoot).toEqual(['soft temperature limit']);
    expect(state?.healthy).toBe(false);
  });

  it('decodes the two remaining conditions', () => {
    expect(parseThrottled(['throttled=0xa'])?.now).toEqual([
      'ARM frequency capped',
      'soft temperature limit',
    ]);
  });

  it('gives nothing for an error message', () => {
    expect(parseThrottled(['VCHI initialization failed'])).toBeUndefined();
  });
});

describe('parseMemory and parseDisk', () => {
  it('read their sections', () => {
    const parsed = sections('pi4-bookworm');
    expect(parseMemory(parsed.get('mem') ?? [])).toEqual({
      totalKb: 3884492,
      availableKb: 3201412,
    });
    expect(parseDisk(parsed.get('disk') ?? [])).toEqual({
      totalKb: 29140280,
      usedKb: 4520012,
      availableKb: 23110532,
      usedPercent: 17,
    });
  });

  it('reads a filesystem name containing spaces, as Git for Windows really prints', () => {
    const row = 'C:/Program Files/Git 1048576000 524288000 524288000 50% /';
    expect(parseDisk([row])?.usedPercent).toBe(50);
  });

  it('ignores a row that is not the root filesystem', () => {
    expect(parseDisk(['tmpfs 1 1 1 1% /run'])).toBeUndefined();
  });
});

describe('parseInterfaces', () => {
  it('reports what is live and what config.txt asks for', () => {
    const parsed = sections('pi4-bookworm');
    expect(parseInterfaces(parsed.get('devices') ?? [], parsed.get('config') ?? [])).toEqual({
      uart: { enabled: true, configured: true },
      i2c: { enabled: true, configured: true },
      spi: { enabled: false, configured: false },
    });
  });

  it('does not take a commented-out line as configured', () => {
    expect(parseInterfaces([], ['file=/boot/config.txt', '#dtparam=spi=on']).spi.configured).toBe(
      false,
    );
  });

  it('shows a setting waiting for a reboot', () => {
    const parsed = sections('zero2w-undervoltage');
    expect(parseInterfaces(parsed.get('devices') ?? [], parsed.get('config') ?? []).i2c).toEqual({
      enabled: false,
      configured: true,
    });
  });

  it('says unknown, not off, when no config.txt was readable', () => {
    expect(parseInterfaces([], []).uart).toEqual({ enabled: false, configured: null });
  });

  it('does not count /dev/ttyAMA0, which exists for Bluetooth anyway', () => {
    expect(parseInterfaces(['/dev/ttyAMA0'], []).uart.enabled).toBe(false);
  });
});
