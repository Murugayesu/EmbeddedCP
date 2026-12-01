/**
 * The characters a PlatformIO project path may not contain.
 *
 * PlatformIO builds with SCons, which joins each command into one string and runs it
 * through a shell, `cmd /C` on Windows and `sh -c` elsewhere, quoting a word only when
 * it holds a space or tab [R: SCons `Platform/win32.py`, `Platform/posix.py` and
 * `Subst.py`; PlatformIO is not installed where this was written]. The project, build
 * and library folders go into those commands, so their names are read as shell syntax.
 * `argv.ts` records the same hole for the port, where `COM5" & calc & "` ran on
 * cmd.exe.
 *
 * On Windows the Arduino recipe rules apply as they are: they were built for the same
 * `cmd /c` reading, and they refuse the best-fit lookalikes too. Elsewhere they are not
 * enough. An Arduino path stays inside quotes in the bash hooks, so only `" ' $` and the
 * backtick matter there, but an SCons word without a space reaches sh bare, where
 * `; & |` and the rest are syntax.
 */

import { EmbeddedError } from '../../core/errors.js';
import type { OsInfo } from '../../core/os/platform.js';
import { assertRecipeSafePath } from '../arduino/recipe-paths.js';

type Host = Pick<OsInfo, 'platform'>;

const WHY =
  "PlatformIO's build tool (SCons) puts project paths into shell command lines, `cmd /C` on " +
  'Windows and `sh -c` elsewhere, and quotes a path only when it holds a space, so this ' +
  'character would be read as command syntax.';

/**
 * sh syntax in an unquoted word. `#` and `~` are special only at the start of a word,
 * which an absolute path never is, and `!` only in an interactive shell.
 */
const SH_SPECIAL = new Set([';', '&', '|', '<', '>', '(', ')', '*', '?', '[', ']', '{', '}', '\\']);

/**
 * Throws INVALID_ARGUMENT, naming the character and why, if any part of `value` would
 * be read as shell syntax in a PlatformIO build. Returns `value` so it can wrap an
 * expression.
 */
export function assertPioSafePath(value: string, label: string, host: Host): string {
  try {
    assertRecipeSafePath(value, label, host);
  } catch (err) {
    if (err instanceof EmbeddedError && err.code === 'INVALID_ARGUMENT') {
      throw new EmbeddedError('INVALID_ARGUMENT', err.message, {
        hint: `Refused because ${WHY}`,
        ...(err.remediation ? { remediation: [...err.remediation] } : {}),
        ...(err.details ? { details: err.details } : {}),
      });
    }
    throw err;
  }
  if (host.platform === 'win32') return value;
  for (const char of value) {
    if (!SH_SPECIAL.has(char)) continue;
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `The \`${label}\` path has \`${char}\` in it: ${JSON.stringify(value)}.`,
      {
        hint: `Refused because ${WHY}`,
        remediation: [
          `Rename or move the ${label} so no part of its path contains that character.`,
        ],
        details: { argument: label, character: char },
      },
    );
  }
  return value;
}
