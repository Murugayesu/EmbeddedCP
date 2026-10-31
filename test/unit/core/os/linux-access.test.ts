/**
 * Turning "Permission denied" into the command that fixes it, on hand-written
 * fixtures. The group is always read from the device, never assumed.
 */

import { describe, expect, it } from 'vitest';
import type { ProcessIdentity } from '../../../../src/core/os/host-fs.js';
import {
  checkTtyAccess,
  missingSerialGroup,
  parseEtcGroup,
  serialGroupName,
  UDEV_RULES_ADVICE,
} from '../../../../src/core/os/linux-access.js';
import { FakeHostFs, hostFs } from './fake-host-fs.js';

const dev: ProcessIdentity = { uid: 1000, gids: [1000], user: 'dev' };
const TTY_MODE = 0o20660;

function ttyFs(group: string, gid: number, mode = TTY_MODE): FakeHostFs {
  return new FakeHostFs({
    files: { '/etc/group': group },
    stats: { '/dev/ttyUSB0': { uid: 0, gid, mode } },
    denied: ['/dev/ttyUSB0'],
  });
}

describe('parseEtcGroup', () => {
  it('reads names, ids and members, and skips what is not a group', () => {
    const groups = parseEtcGroup('# comment\ndialout:x:20:alice,bob\nbroken\nuucp:x:14:\n');
    expect(groups).toEqual([
      { name: 'dialout', gid: 20, members: ['alice', 'bob'] },
      { name: 'uucp', gid: 14, members: [] },
    ]);
  });

  it('prefers dialout and falls back to uucp', () => {
    expect(serialGroupName(parseEtcGroup('uucp:x:14:\n'))).toBe('uucp');
    expect(serialGroupName(parseEtcGroup('uucp:x:14:\ndialout:x:20:\n'))).toBe('dialout');
    expect(serialGroupName([])).toBeUndefined();
  });
});

describe('checkTtyAccess', () => {
  it('names the group from the device, with the exact command', async () => {
    const fs = await hostFs('host-pc-phantom-ttys.json');
    const access = await checkTtyAccess('/dev/ttyUSB0', { fs, identity: dev });
    expect(access.status).toBe('denied');
    expect(access.group).toBe('dialout');
    expect(access.remediation[0]).toBe('Run: sudo usermod -aG dialout dev');
    expect(access.remediation.join(' ')).toMatch(/log out/i);
  });

  it('uses uucp on a distribution that owns ttys with it', async () => {
    const fs = ttyFs('uucp:x:14:\n', 14);
    const access = await checkTtyAccess('/dev/ttyUSB0', { fs, identity: dev });
    expect(access.remediation[0]).toBe('Run: sudo usermod -aG uucp dev');
  });

  it('does not repeat usermod to someone who only needs to log in again', async () => {
    const fs = ttyFs('dialout:x:20:dev\n', 20);
    const access = await checkTtyAccess('/dev/ttyUSB0', { fs, identity: dev });
    expect(access.remediation.join(' ')).not.toContain('usermod');
    expect(access.remediation[0]).toContain('already listed');
  });

  it('does not send a user to the tty group for a console-held UART', async () => {
    const fs = await hostFs('host-pi4.json');
    const access = await checkTtyAccess('/dev/ttyS0', { fs, identity: dev });
    expect(access.status).toBe('denied');
    expect(access.remediation.join(' ')).not.toContain('usermod');
    expect(access.remediation.join(' ')).toContain('do_serial_cons');
  });

  it('points at a udev rule when no group could help', async () => {
    const fs = ttyFs('root:x:0:\n', 0, 0o20600);
    const access = await checkTtyAccess('/dev/ttyUSB0', { fs, identity: dev });
    expect(access.remediation.join(' ')).not.toContain('usermod');
    expect(access.remediation.join(' ')).toContain('udev');
  });

  it('looks past groups when this process already has the right one', async () => {
    const fs = ttyFs('dialout:x:20:dev\n', 20);
    const access = await checkTtyAccess('/dev/ttyUSB0', {
      fs,
      identity: { ...dev, gids: [1000, 20] },
    });
    expect(access.remediation.join(' ')).toMatch(/snap or a container/);
  });

  it('accepts access that came from an ACL rather than the group', async () => {
    const fs = new FakeHostFs({ stats: { '/dev/ttyACM0': { uid: 0, gid: 20, mode: TTY_MODE } } });
    const access = await checkTtyAccess('/dev/ttyACM0', { fs, identity: dev });
    expect(access.status).toBe('ok');
    expect(access.remediation).toEqual([]);
  });

  it('calls root allowed and a vanished port missing', async () => {
    const fs = ttyFs('dialout:x:20:\n', 20);
    const root = { uid: 0, gids: [0], user: 'root' };
    expect((await checkTtyAccess('/dev/ttyUSB0', { fs, identity: root })).status).toBe('ok');
    expect((await checkTtyAccess('/dev/ttyUSB9', { fs, identity: dev })).status).toBe('missing');
  });
});

describe('missingSerialGroup', () => {
  const groups = parseEtcGroup('dialout:x:20:\n');

  it('warns before any board is plugged in', () => {
    expect(missingSerialGroup(groups, dev)?.remediation[0]).toBe(
      'Run: sudo usermod -aG dialout dev',
    );
  });

  it('is silent for a member, for root, and where no such group exists', () => {
    expect(missingSerialGroup(groups, { ...dev, gids: [20] })).toBeUndefined();
    expect(missingSerialGroup(groups, { uid: 0, gids: [], user: 'root' })).toBeUndefined();
    expect(missingSerialGroup([], dev)).toBeUndefined();
  });
});

describe('UDEV_RULES_ADVICE', () => {
  it('tells Arch and Fedora, which have no plugdev group, how to create it', () => {
    const text = UDEV_RULES_ADVICE.join(' ');
    expect(text).toContain('sudo groupadd plugdev');
    expect(text).toMatch(/Arch and Fedora/);
  });
});
