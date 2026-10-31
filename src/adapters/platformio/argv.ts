/**
 * Argument vectors for the PlatformIO CLI, and the checks on what goes into them.
 *
 * `pio run` is the one dangerous command here, because what it does is whatever
 * its targets say. With no `-t`, it takes them from the project: `run/cli.py`
 * reads `targets or config.get("env:<name>", "targets")`, so a plain `pio run` on
 * a project with `targets = fuses` writes fuses, and with `targets = upload` it
 * flashes whichever board it auto-detects. So no vector built here is ever
 * without a `-t`, and the two targets below are constants: no argument of any
 * tool can name one. `fuses`, `erase`, `bootloader`, `uploadfs`, `nobuild` and the
 * rest are unreachable by construction.
 *
 * `buildprog` alone, because adding `checkprogsize` makes SCons fail with a
 * dependency cycle (verified on 6.2.0); `buildprog` already prints the size report.
 *
 * Flags were read from `--help` on 6.2.0 (test/fixtures/platformio).
 */

import { EmbeddedError } from '../../core/errors.js';
import { isValidPortName } from '../../core/os/ports.js';

const BUILD_TARGET = 'buildprog';
const UPLOAD_TARGET = 'upload';

const BOARD_ID = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/;
/** Section names can hold more than this, but every value passed is also checked against the project. */
const ENV_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:+-]{0,127}$/;
const MAX_QUERY = 128;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
const CONTROL = /[\u0000-\u001f\u007f]/;

export function boardsArgv(options: { query?: string; installed?: boolean }): string[] {
  const args = ['boards', '--json-output'];
  if (options.installed) args.push('--installed');
  // Verified on 6.2.0: click stops reading flags at `--`.
  if (options.query !== undefined) args.push('--', options.query);
  return args;
}

export function projectConfigArgv(dir: string): string[] {
  return ['project', 'config', '-d', dir, '--json-output'];
}

export function systemInfoArgv(): string[] {
  return ['system', 'info', '--json-output'];
}

export function initArgv(board: string, dir: string): string[] {
  return ['project', 'init', '--board', board, '-d', dir];
}

export function buildArgv(dir: string, env: string): string[] {
  return ['run', '-d', dir, '-e', env, '-t', BUILD_TARGET];
}

/** `port` is omitted only for a probe protocol the caller has already proved never auto-detects. */
export function uploadArgv(dir: string, env: string, port?: string): string[] {
  const args = ['run', '-d', dir, '-e', env, '-t', UPLOAD_TARGET];
  if (port !== undefined) args.push('--upload-port', port);
  return args;
}

export function assertBoardId(board: string): string {
  const trimmed = board.trim();
  if (BOARD_ID.test(trimmed)) return trimmed;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${board}\` is not a PlatformIO board id.`, {
    remediation: ['Use an id exactly as pio_boards reports it, for example esp32dev or uno.'],
    details: { board },
  });
}

export function assertEnvName(env: string): string {
  const trimmed = env.trim();
  if (ENV_NAME.test(trimmed)) return trimmed;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${env}\` is not a usable environment name.`, {
    remediation: ['Use a name from the [env:<name>] sections of platformio.ini.'],
    details: { env },
  });
}

export function assertQuery(query: string): string {
  const trimmed = query.trim();
  if (trimmed.length > 0 && trimmed.length <= MAX_QUERY && !CONTROL.test(trimmed)) return trimmed;
  throw new EmbeddedError('INVALID_ARGUMENT', 'That board search text is not usable.', {
    remediation: [`Pass 1 to ${MAX_QUERY} printable characters, for example "esp32" or "nucleo".`],
    details: { query },
  });
}

/**
 * The port leaves here as one argv element and does not stay one: SCons puts it
 * in `"$UPLOAD_PORT"` inside a shell command, where `COM5" & calc & "` ran on a
 * real cmd.exe. The same check keeps out a pattern: `COM*` would hand the choice
 * of device straight back to PlatformIO (`is_pattern_port`).
 */
export function assertPort(port: string): string {
  if (isValidPortName(port)) return port;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${port}\` is not one specific port.`, {
    hint:
      'A wildcard would let PlatformIO choose the device, which could be the wrong board, and ' +
      'PlatformIO hands the port to a shell.',
    remediation: [
      'Name one port exactly as port_list reports it, for example COM5 or /dev/ttyUSB0.',
    ],
    details: { port },
  });
}
