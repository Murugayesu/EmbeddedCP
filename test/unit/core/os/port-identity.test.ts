/**
 * Two names for one device. The symlinks are injected, because the point is the
 * Linux behaviour and no Linux host is available to test it on.
 */

import { describe, expect, it } from 'vitest';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { resolvedPortKey, resolvePortPath } from '../../../../src/core/os/port-identity.js';
import { FakeHostFs } from './fake-host-fs.js';

const BY_ID = '/dev/serial/by-id/usb-Arduino__www.arduino.cc__0043_REDACTED-if00';
const BY_PATH = '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.0-port0';

const fs = new FakeHostFs({
  links: {
    [BY_ID]: '/dev/ttyACM0',
    [BY_PATH]: '/dev/ttyACM0',
    '/dev/serial0': '/dev/ttyS0',
    '/dev/evil': '/etc/passwd',
  },
  stats: { '/dev/ttyACM0': { uid: 0, gid: 20, mode: 0o20660 } },
});
const deps = { os: buildOsInfo('linux'), fs };

describe('resolvedPortKey', () => {
  it('gives every spelling of one device the same key', async () => {
    const keys = await Promise.all(
      [BY_ID, BY_PATH, '/dev/ttyACM0'].map((p) => resolvedPortKey(p, deps)),
    );
    expect(new Set(keys)).toEqual(new Set(['dev:ttyacm0']));
  });

  it('sees through the Raspberry Pi alias', async () => {
    expect(await resolvedPortKey('/dev/serial0', deps)).toBe('dev:ttys0');
  });
});

describe('resolvePortPath', () => {
  it('keeps the name when a device is gone', async () => {
    expect(await resolvePortPath('/dev/ttyUSB9', deps)).toBe('/dev/ttyUSB9');
  });

  it('refuses a link that leaves /dev', async () => {
    expect(await resolvePortPath('/dev/evil', deps)).toBe('/dev/evil');
  });

  it('does not touch the filesystem for a Windows name', async () => {
    const win = { os: buildOsInfo('win32'), fs };
    expect(await resolvePortPath('COM7', win)).toBe('COM7');
    expect(await resolvePortPath('/dev/serial0', win)).toBe('/dev/serial0');
  });
});
