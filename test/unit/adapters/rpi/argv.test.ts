/**
 * The SSH security rules. Each test is one rule from the adapter's threat model.
 * The behaviour of `--` was checked with the real ssh and scp binaries first.
 */

import { describe, expect, it } from 'vitest';
import {
  assertDestination,
  assertLandingName,
  assertPlainNames,
  assertRemotePath,
  isDotPath,
  localArgument,
  REMOTE_COMMAND,
  scpArgv,
  scpSupportsSftp,
  sshArgv,
} from '../../../../src/adapters/rpi/argv.js';
import { isEmbeddedError } from '../../../../src/core/errors.js';
import { GIT, WIN } from './helpers.js';

const destination = assertDestination('pi@raspberrypi.local');
const FORBIDDEN = /StrictHostKeyChecking|UserKnownHostsFile|GlobalKnownHostsFile|ProxyCommand/i;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (isEmbeddedError(err)) return err.code;
    throw err;
  }
  return 'no error';
}

const copy = (remotePath = '~/app') =>
  scpArgv({ destination, local: './app', remotePath, recursive: true, sftp: true });

describe('assertDestination', () => {
  it.each([
    ['raspberrypi', { host: 'raspberrypi', target: 'raspberrypi' }],
    ['raspberrypi.local', { host: 'raspberrypi.local', target: 'raspberrypi.local' }],
    ['192.168.1.20', { host: '192.168.1.20', target: '192.168.1.20' }],
    ['pi@my-pi_4', { host: 'my-pi_4', user: 'pi', target: 'pi@my-pi_4' }],
  ])('accepts %s', (input, expected) => {
    expect(assertDestination(input)).toEqual(expected);
  });

  it.each([
    '-oProxyCommand=whoami',
    '--',
    '-V',
    '-o',
    'pi@-oProxyCommand=whoami',
    '-pi@host',
    'host;reboot',
    'host reboot',
    '$(reboot)',
    '`reboot`',
    'a@b@c',
    'host:22',
    'ssh://host',
    '[::1]',
    'host\nProxyCommand x',
    '%h',
    '',
    '@host',
    'pi@',
    `${'a'.repeat(254)}`,
  ])('refuses %j', (value) => {
    expect(codeOf(() => assertDestination(value))).toBe('INVALID_ARGUMENT');
  });
});

describe('assertRemotePath', () => {
  it.each([
    ['~', '~'],
    ['~/app', '~/app'],
    ['~/app/', '~/app'],
    ['app/current', 'app/current'],
    ['/home/pi/app', '/home/pi/app'],
    ['/opt/my_app', '/opt/my_app'],
    ['/var/www/site', '/var/www/site'],
    ['/tmp/x', '/tmp/x'],
  ])('accepts %s', (input, expected) => {
    expect(assertRemotePath(input)).toBe(expected);
  });

  it.each([
    '$(reboot)',
    '`reboot`',
    '~/a;reboot',
    '~/a b',
    '~/a&b',
    '~/a|b',
    '~/a>b',
    "~/a'b",
    '~/a"b',
    '~/a\\b',
    '~/a*',
    '~/a?',
    '~/a\nb',
    '~root/x',
    '../x',
    '~/../x',
    '/home/pi/../../etc',
    '-oProxyCommand=x',
    '~/-r',
    '~/.ssh',
    '~/.ssh/authorized_keys',
    '~/.bashrc',
    '~/.config/autostart',
    '.profile',
    'a:b',
    '',
    '/',
  ])('refuses %j, which a remote shell or scp would act on', (value) => {
    expect(codeOf(() => assertRemotePath(value))).toBe('INVALID_ARGUMENT');
  });

  it.each([
    '/etc',
    '/etc/cron.d',
    '/etc/systemd/system',
    '/boot/firmware',
    '/usr/bin',
    '/root',
    '/var/spool/cron',
  ])('never allows %s, because writing there is running code', (value) => {
    expect(codeOf(() => assertRemotePath(value))).toBe('NEVER_ALLOWED');
  });

  it.each(['/home', '/home/', '/home/pi', '/home/pi/'])(
    'never allows %s, because a folder copied there merges into a home directory',
    (value) => {
      expect(codeOf(() => assertRemotePath(value))).toBe('NEVER_ALLOWED');
    },
  );

  it.each(['/home/pi/app', '/home/pi/app/', '/opt/app', '~', '~/app'])(
    'still accepts %s, a folder an application can own',
    (value) => {
      expect(codeOf(() => assertRemotePath(value))).toBe('no error');
    },
  );
});

describe('isDotPath', () => {
  it.each([
    '.env',
    '.ssh/authorized_keys',
    'config/.env',
    'a/b/.git/config',
    '.config/autostart/x.desktop',
  ])('flags %s', (relative) => {
    expect(isDotPath(relative)).toBe(true);
  });

  it.each(['main.py', 'main.v2.py', 'sub/mod.py', 'a.b/c.d'])(
    'does not flag %s, where the dot is not at the start of a name',
    (relative) => {
      expect(isDotPath(relative)).toBe(false);
    },
  );
});

describe('sshArgv', () => {
  const argv = sshArgv({ destination });

  it('can never stop at a password prompt', () => {
    expect(argv.join(' ')).toContain('-o BatchMode=yes');
  });

  it('sets a connect timeout', () => {
    expect(argv.join(' ')).toMatch(/-o ConnectTimeout=\d+/);
  });

  it('never relaxes host-key checking or touches known_hosts', () => {
    expect(argv.join(' ')).not.toMatch(FORBIDDEN);
  });

  it('does not forward the user’s agent to a host a model chose', () => {
    expect(argv.join(' ')).toContain('-o ForwardAgent=no');
  });

  it('puts -- right before the destination, and only the constant after it', () => {
    expect(argv.slice(-3)).toEqual(['--', 'pi@raspberrypi.local', REMOTE_COMMAND]);
    expect(REMOTE_COMMAND).toBe('sh -s');
  });

  it('adds a port with -p, before the separator', () => {
    const withPort = sshArgv({ destination, port: 2222 });
    expect(withPort.indexOf('-p')).toBeLessThan(withPort.indexOf('--'));
    expect(withPort[withPort.indexOf('-p') + 1]).toBe('2222');
  });

  it('keeps stdin open with no -n, because the script is sent down it', () => {
    expect(argv).not.toContain('-n');
  });
});

describe('scpArgv', () => {
  it('holds to the same rules as ssh', () => {
    const text = copy().join(' ');
    expect(text).toContain('-o BatchMode=yes');
    expect(text).toMatch(/-o ConnectTimeout=\d+/);
    expect(text).not.toMatch(FORBIDDEN);
  });

  it('puts -- before both paths', () => {
    expect(copy().slice(-3)).toEqual(['--', './app', 'pi@raspberrypi.local:~/app']);
  });

  it('uses SFTP mode when the client has it, and -r only for a folder', () => {
    expect(copy()).toContain('-s');
    expect(copy()).toContain('-r');
    const file = scpArgv({
      destination,
      local: './a.py',
      remotePath: '~/app',
      recursive: false,
      sftp: false,
    });
    expect(file).not.toContain('-s');
    expect(file).not.toContain('-r');
  });

  it('uses capital -P, because scp and ssh differ', () => {
    const argv = scpArgv({
      destination,
      port: 2222,
      local: './a',
      remotePath: '~/a',
      recursive: false,
      sftp: true,
    });
    expect(argv[argv.indexOf('-P') + 1]).toBe('2222');
    expect(argv).not.toContain('-p');
  });

  it('never passes -T, which turns off scp’s own remote file name checks', () => {
    expect(copy()).not.toContain('-T');
  });

  it('validates the remote path itself', () => {
    expect(codeOf(() => copy('$(reboot)'))).toBe('INVALID_ARGUMENT');
  });
});

describe('localArgument', () => {
  it('stops a drive letter reading as a host, and a dash reading as an option', () => {
    expect(localArgument('app')).toBe('./app');
    expect(localArgument('-r')).toBe('./-r');
    expect(localArgument('my app')).toBe('./my app');
  });
});

describe('scpSupportsSftp', () => {
  it('finds -s in the real usage text of both clients', () => {
    expect(scpSupportsSftp(GIT('scp-usage'))).toBe(true);
    expect(scpSupportsSftp(WIN('scp-usage'))).toBe(true);
  });

  it('detects an older client', () => {
    expect(scpSupportsSftp('usage: scp [-346BCpqrTv] [-c cipher] [-F ssh_config]')).toBe(false);
  });

  it('assumes nothing from unrelated text', () => {
    expect(scpSupportsSftp('')).toBe(false);
  });
});

describe('login PATH directories', () => {
  it.each([
    '~/bin',
    '~/bin/tools',
    '~/sbin',
    '/home/pi/bin',
    '/home/pi/bin/x',
    'bin',
    '~/.local/bin',
  ])('refuses %s as a destination', (value) => {
    expect(() => assertRemotePath(value)).toThrow(/NEVER_ALLOWED|login PATH|not allowed/);
  });

  it.each(['~/app/bin', '/opt/bin', '/var/www/bin', '/home/pi/app/bin', '/srv/bin'])(
    'accepts %s, where bin is not on a login PATH',
    (value) => {
      expect(assertRemotePath(value)).toBe(value);
    },
  );

  it.each([
    ['~', 'bin'],
    ['~/', 'sbin'],
    ['/home/pi', 'bin'],
  ])('refuses deploying a folder into %s named %s', (remote, name) => {
    expect(() => assertLandingName(remote, name)).toThrow(/login PATH/);
  });

  it('allows a folder named bin anywhere that is not a home directory', () => {
    expect(() => assertLandingName('~/app', 'bin')).not.toThrow();
    expect(() => assertLandingName('/opt/app', 'bin')).not.toThrow();
    expect(() => assertLandingName('~', 'app')).not.toThrow();
  });
});

describe('assertPlainNames', () => {
  it.each([
    'a\nb',
    'a\tb',
    'a\u001b[31m',
    'a\u007f',
    'a\u0085',
    'a\u2028b',
    'a\u2029b',
    'a\u202eb',
    'a\u200bb',
  ])('refuses %j', (name) => {
    expect(() => assertPlainNames(['ok.py', name])).toThrow(/control character/);
  });

  it('accepts spaces, unicode and dots', () => {
    expect(() => assertPlainNames(['my app', 'caf\u00e9.py', 'main.v2.py'])).not.toThrow();
  });
});
