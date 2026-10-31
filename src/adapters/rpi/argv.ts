/**
 * Validating what reaches ssh and scp, and building their argv.
 *
 * The rules a reader should be able to check here:
 *
 *   - No user text ever reaches a remote command line. The only remote command
 *     this adapter ever sends is the constant `sh -s`, and the script arrives on
 *     stdin, so there is nothing to quote and nothing to escape.
 *   - Nothing can hang on a prompt. `BatchMode=yes` turns a password or host-key
 *     question into a failure, because this server has no terminal to ask on.
 *   - Host keys are never relaxed. `StrictHostKeyChecking` and `UserKnownHostsFile`
 *     are never set, so OpenSSH's own refusal stands and known_hosts is untouched.
 *   - A destination cannot be an option. Verified with the real binaries: without
 *     `--`, `-oProxyCommand=...` as a host really is run by ssh. With `--`, both
 *     Git's 9.7p1 and Windows' 9.5p1 treat it as a name, for ssh and for scp alike.
 *     The allowlist below refuses it earlier still.
 *
 * Remote paths get an allowlist rather than an escape, because old scp hands them
 * to a remote shell. The path rules also keep `rpi_deploy` from being a shell by
 * another route: copying into `~/.ssh`, `~/.bashrc` or `/etc/cron.d` runs code or
 * grants access, so dot-paths and system directories are refused. A remote check
 * alone is not enough, because a copy lands the local tree below the remote path:
 * `pi/.ssh/authorized_keys` copied to `/home` becomes `/home/pi/.ssh/authorized_keys`.
 * So `/home` and a user's own folder are refused as destinations, and `isDotPath`
 * refuses the same names on the local side.
 */

import { EmbeddedError } from '../../core/errors.js';

/** The one remote command this adapter sends. The script comes over stdin. */
export const REMOTE_COMMAND = 'sh -s';

const CONNECT_TIMEOUT_S = 10;

/** First character alphanumeric, so a value can never begin with `-`. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_NAME_CHARS = 253;

/** A path segment. No leading dot or dash, and no shell metacharacter of any kind. */
const SEGMENT = /^[A-Za-z0-9_@+=,][A-Za-z0-9._@+=,-]*$/;

/** Where an application may go. Anywhere else on a Pi is the operating system. */
const ALLOWED_ABSOLUTE_ROOTS = [
  '/home/',
  '/opt/',
  '/srv/',
  '/tmp/',
  '/mnt/',
  '/media/',
  '/var/www/',
];

/** `/home/<user>/<folder>`: anything shorter is a home directory, not an application's own. */
const MIN_HOME_SEGMENTS = 3;

/**
 * Directories that sit on a login PATH by default (`~/bin`, `~/.local/bin`, or
 * `/home/<u>/bin`): a file copied there is executed the next time its name is typed
 * or a script calls it. `.local` is also refused by SEGMENT; it stays listed so the
 * reason is on record.
 */
const LOGIN_PATH_DIRS = new Set(['bin', 'sbin', '.local']);

export interface Destination {
  host: string;
  user?: string;
  /** `user@host`, or `host`, exactly as handed to ssh and scp. */
  target: string;
}

function invalid(message: string, remediation: string, value: string): EmbeddedError {
  return new EmbeddedError('INVALID_ARGUMENT', message, {
    remediation: [remediation],
    details: { value },
  });
}

export function assertDestination(value: string): Destination {
  const parts = value.split('@');
  const host = parts[parts.length - 1] ?? '';
  const user = parts.length === 2 ? parts[0] : undefined;
  const valid =
    parts.length <= 2 &&
    NAME.test(host) &&
    host.length <= MAX_NAME_CHARS &&
    (user === undefined || (NAME.test(user) && user.length <= MAX_NAME_CHARS));
  if (!valid) {
    throw invalid(
      `\`${value}\` is not a host name.`,
      'Pass a host name or IPv4 address, optionally as user@host, such as pi@raspberrypi.local.',
      value,
    );
  }
  return { host, target: value, ...(user !== undefined ? { user } : {}) };
}

/**
 * Accepts `/opt/app`, `~/app`, or `app` (relative to the login directory).
 *
 * @returns the path unchanged, once it is known to be safe in a remote shell.
 */
export function assertRemotePath(value: string): string {
  const trimmed = value.endsWith('/') && value.length > 1 ? value.slice(0, -1) : value;
  const home = trimmed === '~' || trimmed.startsWith('~/');
  const absolute = trimmed.startsWith('/');
  const body = home ? trimmed.slice(1) : trimmed;
  const segments = body.split('/').filter((s, i) => !(i === 0 && s === ''));

  if (!home && segments.length === 0) {
    throw invalid(
      'The remote path is empty.',
      'Pass a directory such as ~/app or /opt/app.',
      value,
    );
  }
  if (!segments.every((s) => SEGMENT.test(s))) {
    throw invalid(
      `The remote path \`${value}\` contains a character or segment that is not allowed.`,
      'Use plain names of letters, digits, dot, dash and underscore. Names may not start with a dot or dash, and `..` is refused.',
      value,
    );
  }
  if (absolute && !ALLOWED_ABSOLUTE_ROOTS.some((root) => `${trimmed}/`.startsWith(root))) {
    throw new EmbeddedError(
      'NEVER_ALLOWED',
      `\`${value}\` is outside the directories an application may be deployed to.`,
      {
        hint: 'Writing into system directories amounts to running code, and arbitrary remote execution is never offered.',
        remediation: [
          `Deploy under ~/ or one of: ${ALLOWED_ABSOLUTE_ROOTS.join(', ')}`,
          'Install system files yourself over a normal ssh session.',
        ],
        details: { value },
      },
    );
  }
  if (absolute && segments[0] === 'home' && segments.length < MIN_HOME_SEGMENTS) {
    throw new EmbeddedError(
      'NEVER_ALLOWED',
      `\`${value}\` is a home directory, not a folder for an application.`,
      {
        hint: 'A copy here merges into a user’s home directory, which is where login files and SSH keys live.',
        remediation: ['Deploy to a folder of its own, such as ~/app or /home/pi/app.'],
        details: { value },
      },
    );
  }
  const underHome = home
    ? segments
    : absolute
      ? segments[0] === 'home'
        ? segments.slice(2)
        : undefined
      : segments;
  if (underHome?.[0] !== undefined && LOGIN_PATH_DIRS.has(underHome[0])) {
    throw loginPathRefused(value, underHome[0]);
  }
  return trimmed;
}

function loginPathRefused(value: string, segment: string): EmbeddedError {
  return new EmbeddedError('NEVER_ALLOWED', `\`${value}\` is on a login PATH (\`${segment}\`).`, {
    hint: 'A program copied into ~/bin or ~/.local/bin runs the next time anything calls it by name. /opt and /var/www are not refused, but a service may execute what lands there.',
    remediation: ['Deploy to a folder of its own, such as ~/app, and run the program from there.'],
    details: { value, segment },
  });
}

/**
 * The folder or file name lands inside the remote path, so deploying `bin` to `~`
 * (or to a user's own folder) puts it at `~/bin` just the same.
 */
export function assertLandingName(remotePath: string, name: string): void {
  const home = remotePath === '~' || remotePath === '~/';
  const own = /^\/home\/[^/]+\/?$/.test(remotePath);
  if ((home || own) && LOGIN_PATH_DIRS.has(name))
    throw loginPathRefused(`${remotePath}/${name}`, name);
}

/**
 * Local names travel to the Pi inside scp's protocol, and an scp without SFTP mode
 * hands them to a remote shell as well. A newline or escape in a name is the usual way
 * to make that shell, or a terminal showing the listing, see something else.
 */
export function assertPlainNames(names: readonly string[]): void {
  const bad = names.find((name) => CONTROL.test(name));
  if (bad === undefined) return;
  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    `A file name contains a control character (${JSON.stringify(bad).slice(0, 80)}), so nothing was copied.`,
    {
      remediation: ['Rename the file without newlines, tabs or other control characters.'],
      details: { name: JSON.stringify(bad).slice(0, 200) },
    },
  );
}

/**
 * C0, DEL and C1 controls, the line and paragraph separators, and format characters
 * (`\p{Cf}`: bidirectional overrides, zero-width joiners), which make one name read as
 * another in a terminal or a listing.
 */
const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** True for `.env`, `.ssh/authorized_keys` or `app/.git/config`, but not `main.v2.py`. */
export function isDotPath(relative: string): boolean {
  return relative.split('/').some((segment) => segment.startsWith('.'));
}

interface Connection {
  destination: Destination;
  port?: number;
}

function commonOptions(): string[] {
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${CONNECT_TIMEOUT_S}`,
    '-o',
    'ConnectionAttempts=1',
    // A model chooses this host, so a user's `ForwardAgent yes` must not hand it their keys.
    '-o',
    'ForwardAgent=no',
  ];
}

/** Stdin stays open on purpose, so no `-n`: the script is what is being sent down it. */
export function sshArgv(connection: Connection): string[] {
  return [
    ...commonOptions(),
    '-T',
    ...(connection.port !== undefined ? ['-p', String(connection.port)] : []),
    '--',
    connection.destination.target,
    REMOTE_COMMAND,
  ];
}

export interface ScpRequest extends Connection {
  /** Relative to the working directory the caller runs scp in. See `localArgument`. */
  local: string;
  remotePath: string;
  recursive: boolean;
  /** Clients since OpenSSH 8.7 have `-s`, which keeps remote shells out of it altogether. */
  sftp: boolean;
}

/**
 * The local path as scp should see it: `./name`, run from the parent directory.
 *
 * scp decides a path is remote by finding a `:` before any `/`, so `C:\app` can
 * read as host `C`. The `./` prefix rules that out on every client, and also
 * covers a name starting with `-`.
 */
export function localArgument(name: string): string {
  return `./${name}`;
}

export function scpArgv(request: ScpRequest): string[] {
  return [
    ...(request.sftp ? ['-s'] : []),
    ...(request.recursive ? ['-r'] : []),
    ...commonOptions(),
    ...(request.port !== undefined ? ['-P', String(request.port)] : []),
    '--',
    request.local,
    `${request.destination.target}:${assertRemotePath(request.remotePath)}`,
  ];
}

/** Verified on 9.5p1 and 9.7p1: `usage: scp [-346ABCOpqRrsTv] ...`, `s` being SFTP mode. */
export function scpSupportsSftp(usage: string): boolean {
  return /usage: scp \[-[0-9A-Za-z]*s[0-9A-Za-z]*\]/.test(usage);
}
