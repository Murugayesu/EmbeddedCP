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

import path from 'node:path';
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

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:\\/;
const DEFAULT_WINDOWS_ROOT = 'C:\\Windows';

/**
 * Resolves a binary inside Windows' System32 directory without relying on `PATH`.
 *
 * Checks `SystemRoot` then `windir`, accepting only drive-qualified paths so a
 * relative or poisoned env value cannot hijack the lookup, and falls back to
 * `C:\Windows`.
 */
export function resolveSystem32Binary(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidates = [env.SystemRoot, env.SYSTEMROOT, env.windir, env.WINDIR];
  const systemRoot =
    candidates.find((v) => v !== undefined && WINDOWS_DRIVE_PATH.test(v)) ?? DEFAULT_WINDOWS_ROOT;
  return path.win32.join(systemRoot, 'System32', binary);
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
  env: NodeJS.ProcessEnv = process.env,
): BatchInvocation {
  assertSafeCmdArgs(file, args);
  const quoted = [file, ...args].map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ');
  const envComSpec = env.ComSpec ?? env.COMSPEC;
  const cmdExe =
    comSpec ||
    (envComSpec !== undefined && WINDOWS_DRIVE_PATH.test(envComSpec)
      ? envComSpec
      : resolveSystem32Binary('cmd.exe', env));
  return {
    file: cmdExe,
    args: ['/d', '/s', '/c', `"${quoted}"`],
    windowsVerbatimArguments: true,
  };
}
