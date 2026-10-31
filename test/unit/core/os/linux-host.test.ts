/**
 * Recognising the things around a board that break it on Linux. Fixtures only:
 * none of these file shapes has been read on a real Linux machine.
 */

import { describe, expect, it } from 'vitest';
import {
  brlttyRulesMatch,
  detectSnaps,
  detectWsl,
  readBrlttyRules,
  runningProcesses,
  snapAdvice,
} from '../../../../src/core/os/linux-host.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { FakeHostFs, hostFs } from './fake-host-fs.js';

const linux = buildOsInfo('linux');
const release = (text: string) =>
  new FakeHostFs({ files: { '/proc/sys/kernel/osrelease': `${text}\n` } });

describe('detectWsl', () => {
  it('recognises WSL2 by its kernel release', async () => {
    expect(await detectWsl(linux, await hostFs('host-wsl2.json'))).toBe('wsl2');
  });

  it('recognises WSL1, whose release has neither marker', async () => {
    expect(await detectWsl(linux, release('4.4.0-19041-Microsoft'))).toBe('wsl1');
  });

  it('falls back to the environment for a custom kernel', async () => {
    const os = buildOsInfo('linux', { env: { WSL_DISTRO_NAME: 'Ubuntu' } });
    expect(await detectWsl(os, release('6.1.0-custom'))).toBe('wsl2');
  });

  it('leaves an ordinary kernel alone', async () => {
    expect(await detectWsl(linux, await hostFs('host-pc-phantom-ttys.json'))).toBeUndefined();
  });
});

describe('runningProcesses', () => {
  it('finds a daemon from /proc without ps', async () => {
    const fs = new FakeHostFs({
      files: {
        '/proc/1/comm': 'systemd\n',
        '/proc/812/comm': 'ModemManager\n',
        '/proc/self/comm': 'node\n',
      },
    });
    const found = await runningProcesses(fs, ['ModemManager', 'brltty']);
    expect([...found]).toEqual(['ModemManager']);
  });

  it('copes with a process exiting mid-scan', async () => {
    const fs = new FakeHostFs({ files: { '/proc/1/status': 'x' } });
    expect((await runningProcesses(fs, ['brltty'])).size).toBe(0);
  });
});

describe('brltty rules', () => {
  it('reads every rule file it finds, and nothing when it is not installed', async () => {
    const fs = await hostFs('sysfs-ch340-taken-by-brltty.json');
    expect(await readBrlttyRules(fs)).toContain('1a86/7523');
    expect(await readBrlttyRules(new FakeHostFs())).toBeUndefined();
  });

  it('matches an FTDI rule written without the leading zero the kernel drops from PRODUCT', () => {
    const rules = 'ENV{PRODUCT}=="403/6001/*", ENV{BRLTTY_BRAILLE_DRIVER}="bm"';
    expect(brlttyRulesMatch(rules, '0403', '6001')).toBe(true);
  });

  it('does not match an id that merely contains the wanted digits', () => {
    const rules = 'ENV{PRODUCT}=="1403/6001/*"\nENV{PRODUCT}=="403/60015/*"';
    expect(brlttyRulesMatch(rules, '0403', '6001')).toBe(false);
  });

  it('matches the CH340 and CP210x ids and no other', async () => {
    const rules = (await readBrlttyRules(await hostFs('sysfs-ch340-taken-by-brltty.json'))) ?? '';
    expect(brlttyRulesMatch(rules, '1a86', '7523')).toBe(true);
    expect(brlttyRulesMatch(rules, '10c4', 'ea60')).toBe(true);
    expect(brlttyRulesMatch(rules, '2341', '0043')).toBe(false);
  });
});

describe('detectSnaps', () => {
  it('finds a tool from either snap path form', () => {
    const found = detectSnaps(linux, [
      '/snap/bin/arduino-cli',
      '/snap/node/current/bin/node',
      '/usr/bin/openocd',
      undefined,
    ]);
    expect(found.map((f) => f.snap)).toEqual(['arduino-cli', 'node']);
  });

  it('finds a snap under the /var/lib/snapd/snap root Fedora and Arch use', () => {
    const found = detectSnaps(linux, [
      '/var/lib/snapd/snap/bin/arduino-cli',
      '/var/lib/snapd/snap/node/current/bin/node',
      '/var/lib/snapd/snap/bin/chromium.chromedriver',
    ]);
    expect(found.map((f) => f.snap)).toEqual(['arduino-cli', 'node', 'chromium']);
  });

  it('does not take an unrelated path that only mentions snapd for a snap', () => {
    expect(detectSnaps(linux, ['/usr/lib/snapd/snap/node/bin/node', '/opt/snap/x/y'])).toEqual([]);
  });

  it('names the snap, not its command, for /snap/bin/<snap>.<app>', () => {
    const found = detectSnaps(linux, ['/snap/bin/chromium.chromedriver']);
    expect(found.map((f) => f.snap)).toEqual(['chromium']);
  });

  it('notices a server started from inside a confined host', () => {
    const os = buildOsInfo('linux', { env: { SNAP_NAME: 'code', SNAP: '/snap/code/170' } });
    expect(detectSnaps(os, ['/usr/bin/node'])).toEqual([{ snap: 'code', path: '/snap/code/170' }]);
  });

  it('prints the commands for that snap, conditionally', () => {
    const advice = snapAdvice('arduino-cli').join(' ');
    expect(advice).toContain('sudo snap connect arduino-cli:raw-usb');
    expect(advice).toMatch(/if the arduino-cli snap uses strict/i);
  });
});
