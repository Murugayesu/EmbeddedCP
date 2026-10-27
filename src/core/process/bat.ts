/**
 * Running Windows batch files safely.
 *
 * Node refuses to spawn a `.bat` or `.cmd` without a shell (the fix for
 * CVE-2024-27980), because cmd.exe re-parses the command line and its
 * metacharacters escape any normal argv quoting. Several toolchains hand us
 * batch entry points anyway: ESP-IDF's `export.bat` and `idf_cmd_init.bat`, and
 * the shims that scoop and npm generate.
 *
 * The rule here is that arguments are validated against a conservative
 * allowlist before they are ever concatenated into a command line. Anything
 * carrying a cmd.exe metacharacter is rejected rather than escaped, because
 * escaping cmd.exe correctly is not reliably possible.
 */

import { EmbeddedError } from '../errors.js';

/**
 * Characters permitted in an argument passed through cmd.exe.
 *
 * Deliberately excludes & | < > ^ % ! ( ) " ` and newlines. `%` and `!` matter
 * because cmd.exe expands `%VAR%` and, under delayed expansion, `!VAR!`.
 */
const SAFE_CMD_ARG = /^[A-Za-z0-9_\-.:\\/=+@,~ ]*$/;

export function isSafeCmdArg(arg: string): boolean {
  return SAFE_CMD_ARG.test(arg);
}

export function assertSafeCmdArgs(file: string, args: readonly string[]): void {
  const offenders = [file, ...args].filter((a) => !isSafeCmdArg(a));
  if (offenders.length === 0) return;
  throw new EmbeddedError(
    'ARG_UNSAFE_FOR_CMD',
    `Refusing to run a Windows batch file with arguments that cmd.exe would reinterpret: ${offenders
      .map((o) => JSON.stringify(o))
      .join(', ')}`,
    {
      hint: 'cmd.exe re-parses its command line, so characters like & | > ^ % ! and quotes cannot be escaped safely.',
      remediation: [
        'Remove the flagged characters from the argument.',
        'If a path contains them, move or rename the project directory.',
      ],
      details: { offenders },
    },
  );
}

/** Wraps a batch invocation in a `cmd.exe /d /s /c "..."` command line. */
export interface BatchInvocation {
  file: string;
  args: string[];
  windowsVerbatimArguments: true;
}

/**
 * Builds the cmd.exe invocation for a batch file.
 *
 * `/d` skips AutoRun registry commands, `/s` fixes cmd.exe's quote stripping so
 * the outer quotes behave predictably, and `/c` runs and exits. The whole
 * command line is passed verbatim because Node's own quoting would fight
 * cmd.exe's.
 */
export function buildBatchInvocation(
  file: string,
  args: readonly string[],
  comSpec?: string,
): BatchInvocation {
  assertSafeCmdArgs(file, args);
  const quoted = [file, ...args].map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ');
  return {
    file: comSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `"${quoted}"`],
    windowsVerbatimArguments: true,
  };
}
