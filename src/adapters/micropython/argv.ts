/**
 * Validating every value that reaches mpremote, and building its argv.
 *
 * mpremote has its own command language inside argv, so "no shell" does not make
 * these arguments safe. Verified against 1.29.0: `main()` splits the remaining
 * arguments at the first one equal to `+`, wherever it sits, and runs what
 * follows as a new command. `exec "print(1)" + exec "print(2)"` really does run
 * both, so a path or a snippet equal to `+` is a second command the tool never
 * offered, `fs rm` included. A leading `-` is an option to argparse, and a `:`
 * prefix is what marks a path as remote at all.
 *
 * Paths need more than that. [R] mpremote 1.28 and earlier interpolate a board path
 * into Python unquoted, so a path holding a quote would run as code from a tool that
 * only lists files. Read from the security review, not run here. The rule holds for
 * every mpremote version, so it never depends on knowing which one is installed.
 *
 * `connect auto` is never built. It opens the first USB serial port it finds,
 * which writes control characters into whatever board that happens to be.
 */

import { EmbeddedError } from '../../core/errors.js';
import { isValidPortName, preferCallout, toCliPath } from '../../core/os/ports.js';
import { MPY_INFO_SCRIPT } from './info-script.js';

/** mpremote's command separator. Only this module may put one in an argv. */
const CHAIN = '+';

/** `import machine` first would fail on a port with no such module, before any output. */
const RESET_SCRIPT = 'import time, machine; time.sleep_ms(100); machine.reset()';

/** Windows caps a whole command line at 32767 characters, script text included. */
const MAX_SNIPPET_CHARS = 8000;
const MAX_REMOTE_PATH_CHARS = 255;

/** Whatever could end a Python string or line once a path is pasted into source text. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is being refused.
const UNSAFE_IN_PYTHON = /[\x00-\x1f\x7f-\x9f\\'"]/;

function invalid(message: string, remediation: string, value: string): EmbeddedError {
  return new EmbeddedError('INVALID_ARGUMENT', message, {
    remediation: [remediation],
    details: { value },
  });
}

/** A value mpremote would read as syntax rather than as data. */
function assertData(value: string, label: string): void {
  if (value.trim() === CHAIN) {
    throw invalid(
      `The ${label} \`${value}\` is mpremote's command separator.`,
      `Pass a real ${label}. A bare + would start a second mpremote command.`,
      value,
    );
  }
  if (value.startsWith('-')) {
    throw invalid(
      `The ${label} \`${value}\` starts with a dash, which mpremote reads as an option.`,
      `Pass a ${label} that does not start with -.`,
      value,
    );
  }
}

/**
 * Accepts a serial device name and nothing else.
 *
 * Named so that `auto`, `list`, `id:...` and pyserial URLs such as
 * `socket://host:port`, which `connect` would all honour, are refused: the last
 * of those would point the tool at the network.
 */
export function assertPort(port: string): string {
  if (!isValidPortName(port)) {
    throw invalid(
      `\`${port}\` is not a serial port name.`,
      'Pass a port from port_list, such as COM7 or /dev/ttyACM0.',
      port,
    );
  }
  return preferCallout(toCliPath(port));
}

/**
 * Normalises a path on the board, without its `:` marker.
 *
 * Empty means the board's current directory, which is what mpremote's own `:`
 * means. MicroPython's root is not always writable (a pyboard mounts `/flash`),
 * so empty rather than `/` is the default destination.
 */
export function assertRemotePath(value: string, label = 'remote path'): string {
  const path = value.startsWith(':') ? value.slice(1) : value;
  assertData(path, label);
  if (path.length > MAX_REMOTE_PATH_CHARS) {
    throw invalid(`The ${label} is too long.`, 'Use a shorter path on the board.', value);
  }
  if (UNSAFE_IN_PYTHON.test(path) || path.includes(':')) {
    throw invalid(
      `The ${label} \`${value}\` contains a character that cannot appear in a board path.`,
      'Use forward slashes and plain file names, without quotes or backslashes.',
      value,
    );
  }
  if (path.split('/').includes('..')) {
    throw invalid(
      `The ${label} \`${value}\` climbs out of its directory with \`..\`.`,
      'Name the directory on the board directly.',
      value,
    );
  }
  return path;
}

/**
 * `fs cp` builds a board path from each local name, so a file called `it's.py` would
 * otherwise reach the same interpolation as a remote path the caller typed.
 */
export function assertCopiedNames(names: readonly string[]): void {
  const unsafe = names.find((name) => UNSAFE_IN_PYTHON.test(name));
  if (unsafe === undefined) return;
  throw invalid(
    `\`${unsafe}\` cannot be copied with mpremote: its name would reach the board as Python.`,
    'Rename it without quotes, backslashes or control characters.',
    unsafe,
  );
}

export function assertSnippet(code: string): string {
  if (code.trim().length === 0) {
    throw invalid('The code snippet is empty.', 'Pass the Python to run, or a file.', code);
  }
  if (code.length > MAX_SNIPPET_CHARS) {
    throw invalid(
      `The code snippet is ${code.length} characters; the limit is ${MAX_SNIPPET_CHARS}.`,
      'Save it as a .py file inside a project directory and pass `file` instead.',
      code.slice(0, 60),
    );
  }
  assertData(code, 'code snippet');
  return code;
}

/** `port` has been through `assertPort`, or is the dry-run placeholder. */
function connect(port: string, options: { resume: boolean }): string[] {
  return ['connect', port, ...(options.resume ? ['resume'] : [])];
}

/**
 * `resume` skips the soft reset mpremote otherwise performs before its first
 * command. A read should not wipe the board's RAM and restart boot.py. It still
 * sends Ctrl-C, so a running program stops either way.
 */
export function infoArgv(port: string): string[] {
  return [...connect(port, { resume: true }), 'exec', MPY_INFO_SCRIPT];
}

export function lsArgv(port: string, remotePath: string): string[] {
  return [...connect(port, { resume: true }), 'fs', 'ls', `:${assertRemotePath(remotePath)}`];
}

export interface PutRequest {
  port: string;
  /** Absolute and already proven to sit inside a project root. */
  local: string;
  remotePath: string;
  recursive: boolean;
  reset: boolean;
}

export function putArgv(request: PutRequest): string[] {
  assertData(request.local, 'local path');
  const args = [
    ...connect(request.port, { resume: false }),
    'fs',
    'cp',
    ...(request.recursive ? ['-r'] : []),
    request.local,
    `:${assertRemotePath(request.remotePath, 'destination')}`,
  ];
  if (!request.reset) return args;
  // --no-follow: the reset drops the connection, so there is nothing to wait for.
  return [...args, CHAIN, 'exec', '--no-follow', RESET_SCRIPT];
}

export interface RunRequest {
  port: string;
  /** Absolute and already proven to sit inside a project root. */
  file?: string;
  code?: string;
  follow: boolean;
}

export function runArgv(request: RunRequest): string[] {
  const base = connect(request.port, { resume: false });
  const follow = request.follow ? [] : ['--no-follow'];
  if (request.file !== undefined) {
    assertData(request.file, 'file');
    return [...base, 'run', ...follow, request.file];
  }
  return [...base, 'exec', ...follow, assertSnippet(request.code ?? '')];
}

/** `connect list` only reads the host's port table; it never opens a port. */
export function devsArgv(): string[] {
  return ['connect', 'list'];
}

/**
 * The last check before mpremote starts, whatever a tool built.
 *
 * mpremote with no `connect` auto-connects, as does bare `mpremote`, and either
 * interrupts the first USB serial device it can open. That has reached real
 * hardware from a one-line mistake, so this is enforced where every board-facing
 * run passes through rather than left to each builder. Anything not naming a port
 * explicitly is a bug in this server, hence INTERNAL rather than a user error.
 */
export function assertExplicitPort(args: readonly string[]): void {
  if (args.length === 2 && args[0] === 'connect' && args[1] === 'list') return;
  const port = args[1];
  const named = args[0] === 'connect' && port !== undefined && isValidPortName(port);
  if (named && !port.split('/').includes('..') && args.length > 2) return;
  throw new EmbeddedError(
    'INTERNAL',
    'Refused to start mpremote without an explicit port: it would auto-connect to a board.',
    { details: { args: [...args] } },
  );
}
