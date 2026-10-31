/**
 * Capturing the environment ESP-IDF needs, without a shell.
 *
 * `idf.py` only works with the toolchain directories on PATH and a handful of
 * variables set (IDF_PATH, IDF_TOOLS_PATH, IDF_PYTHON_ENV_PATH and friends).
 * Installers provide them through a script the user sources in a terminal. A
 * GUI-launched MCP host never runs that script, so the variables are captured
 * here and handed to each child process explicitly.
 *
 * Two strategies, chosen by what the installation offers:
 *
 *   - **EIM activation script, read as data.** EIM writes every value as a
 *     literal into `Microsoft.v<ver>.PowerShell_profile.ps1` (verified on EIM
 *     2.0 / ESP-IDF 5.5.5). The script is parsed, never executed: running it
 *     would also register completions, activate a venv and call `eim select`.
 *     Only plain literals are accepted; anything interpolated is skipped.
 *   - **`idf_tools.py export --format key-value`** for the legacy installers and
 *     a bare `IDF_PATH`. On an EIM install it fails ("tool xtensa-esp-elf has no
 *     installed versions") because idf_tools.py looks for tools under
 *     `$IDF_TOOLS_PATH/tools/<tool>`, while EIM sets IDF_TOOLS_PATH to that
 *     `tools` directory itself. Verified: pointing IDF_TOOLS_PATH at the parent
 *     (`C:\Espressif`) makes it succeed, so the export runs against the parent
 *     whenever the configured path is itself named `tools`.
 *
 * Both are keyed on the source file's mtime and cached (`env-cache.ts`), because the export
 * takes seconds and every tool call needs the result.
 */

import type { OsInfo } from '../../core/os/platform.js';

export type EnvSource = 'activation-script' | 'idf-tools-export';

export interface CapturedEnv {
  source: EnvSource;
  /** The file whose mtime keys the cache: the activation script or idf_tools.py. */
  sourceFile: string;
  sourceMtimeMs: number;
  /** Variables to set, PATH excluded. */
  vars: Record<string, string>;
  /** Directories to put in front of the host PATH, in order. */
  pathEntries: string[];
  /** Lines that were not plain literals, or other things worth showing in the doctor. */
  warnings: string[];
}

/**
 * Variables an MSYS2 / Git Bash shell exports. `idf.py` checks `MSYSTEM` and,
 * when present, prints "MSys/Mingw is no longer supported" and exits 0 without
 * running the command at all (verified on 5.5.5), so a host started from Git
 * Bash would report every build as a success that never happened.
 * `idf_tools.py` refuses outright on the same variable.
 */
export const MSYS_VARIABLES = [
  'MSYSTEM',
  'MSYSTEM_PREFIX',
  'MSYSTEM_CARCH',
  'MSYSTEM_CHOST',
  'MINGW_PREFIX',
  'MINGW_CHOST',
  'MINGW_PACKAGE_PREFIX',
  'MSYS',
  'CHERE_INVOKING',
  'ORIGINAL_PATH',
];

/**
 * A PYTHONHOME or PYTHONPATH left by another Python install makes the IDF
 * venv's interpreter load the wrong standard library or site-packages.
 */
const PYTHON_POISON = ['PYTHONHOME', 'PYTHONPATH'];

/** Variables captured values replace, so a stale one from the host never leaks through. */
const IDF_OWNED = [
  'IDF_PATH',
  'IDF_TOOLS_PATH',
  'IDF_PYTHON_ENV_PATH',
  'IDF_COMPONENT_LOCAL_STORAGE_URL',
  'OPENOCD_SCRIPTS',
  'ESP_ROM_ELF_DIR',
  'IDF_VERSION',
  'ESP_IDF_VERSION',
  // A leftover IDF_TARGET makes cmake refuse any project set to another chip.
  'IDF_TARGET',
];

/**
 * esptool reads these as defaults, so a value left in the host environment would
 * change a write in a way the dry-run command does not show (`ESPTOOL_FS` alone
 * would rewrite the image header's flash size).
 */
const ESPTOOL_DEFAULTS = [
  'ESPTOOL_CHIP',
  'ESPTOOL_PORT',
  'ESPTOOL_BAUD',
  'ESPTOOL_BEFORE',
  'ESPTOOL_AFTER',
  'ESPTOOL_FF',
  'ESPTOOL_FM',
  'ESPTOOL_FS',
];

/** The shell's `${PATH}` placeholder, spelled so it is not mistaken for a template. */
const BRACED_PATH = ['$', '{PATH}'].join('');

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;

export interface ParsedEnv {
  vars: Record<string, string>;
  pathEntries: string[];
  warnings: string[];
}

/**
 * Reads EIM's PowerShell activation script.
 *
 * The variables live in an `$env_var_pairs = @{ "KEY" = "value" }` table and
 * PATH in a `$env:PATH = "<dirs>;$env:PATH"` assignment. A value containing `$`
 * or a backtick would be interpolated by PowerShell, so it is skipped and
 * reported rather than guessed at.
 */
export function parsePowerShellActivation(text: string): ParsedEnv {
  const vars: Record<string, string> = {};
  const warnings: string[] = [];
  let pathEntries: string[] = [];

  const table = /\$env_var_pairs\s*=\s*@\{([\s\S]*?)\n\s*\}/.exec(text)?.[1];
  if (table === undefined) warnings.push('No $env_var_pairs table found in the activation script.');
  for (const line of (table ?? '').split(/\r?\n/)) {
    const m = /^\s*"([^"]+)"\s*=\s*"([^"]*)"\s*$/.exec(line);
    if (!m) continue;
    const [, key = '', value = ''] = m;
    if (!ENV_NAME.test(key)) continue;
    if (/[$`]/.test(value)) {
      warnings.push(`Skipped ${key}: its value is not a plain literal.`);
      continue;
    }
    vars[key] = value;
  }

  const assignment =
    /^\s*\$env:PATH\s*=\s*"([^"]*)"\s*$/m.exec(text)?.[1] ??
    /^\s*"PATH=([^"]*)"\s*$/m.exec(text)?.[1];
  if (assignment === undefined) {
    warnings.push('No PATH assignment found in the activation script.');
  } else {
    pathEntries = splitPathList(assignment, ';', ['$env:PATH', '$env:Path']);
    const dynamic = pathEntries.filter((p) => /[$`]/.test(p));
    if (dynamic.length > 0) warnings.push(`Skipped ${dynamic.length} interpolated PATH entries.`);
    pathEntries = pathEntries.filter((p) => !/[$`]/.test(p));
  }
  return { vars, pathEntries, warnings };
}

/**
 * Reads a POSIX activation script.
 *
 * EIM's `activate_idf_<version>.sh` does not hold `export KEY=value` lines: its
 * template keeps the variables as `KEY:value` in the heredoc of a
 * `get_env_var_pairs` function and exports them in a loop, while `export
 * PATH="...:$PATH"` sits indented inside `add_to_path`. Plain `export` lines are
 * still read for hand-written scripts in the same role.
 *
 * [R] Written from `activate_idf_template.sh` and `format_bash_env_pairs` in
 * espressif/idf-im-ui; no script generated on macOS or Linux has been parsed.
 */
export function parseShellActivation(text: string): ParsedEnv {
  const vars: Record<string, string> = {};
  const warnings: string[] = [];
  let pathEntries: string[] = [];
  const heredoc =
    /get_env_var_pairs\(\)\s*\{\s*\n\s*cat\s*<<\s*'EOF'\r?\n([\s\S]*?)\r?\nEOF\b/.exec(text)?.[1];
  for (const line of (heredoc ?? '').split(/\r?\n/)) {
    // Split on the first colon only: values such as file:///... hold more.
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!ENV_NAME.test(key)) continue;
    // The script later evals these, so a $ here would be expanded by the shell.
    if (value.includes('$') || value.includes('`')) {
      warnings.push(`Skipped ${key}: its value is not a plain literal.`);
      continue;
    }
    vars[key] = value;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*export\s+([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|(\S*))\s*$/.exec(line);
    if (!m) continue;
    const key = m[1] ?? '';
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    if (key === 'PATH') {
      pathEntries = splitPathList(value, ':', ['$PATH', BRACED_PATH]).filter(
        (p) => !p.includes('$'),
      );
      continue;
    }
    if (value.includes('$') || value.includes('`')) {
      // EIM computes its version variables at run time; env-cache fills those in.
      if (key !== 'ESP_IDF_VERSION' && key !== 'IDF_VERSION') {
        warnings.push(`Skipped ${key}: its value is not a plain literal.`);
      }
      continue;
    }
    vars[key] = value;
  }
  return { vars, pathEntries, warnings };
}

/**
 * Parses `idf_tools.py export --format key-value`.
 *
 * PATH comes back as the new directories followed by a placeholder for the old
 * value: `%PATH%` on Windows, `$PATH` elsewhere (verified on 5.5.5, Windows).
 * `IDF_DEACTIVATE_FILE_PATH` names a temp file only the shell scripts use.
 */
export function parseExportKeyValue(stdout: string, delimiter: string): ParsedEnv {
  const vars: Record<string, string> = {};
  let pathEntries: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!ENV_NAME.test(key)) continue;
    if (key === 'PATH') {
      pathEntries = splitPathList(value, delimiter, ['%PATH%', '$PATH', BRACED_PATH]);
      continue;
    }
    if (key === 'IDF_DEACTIVATE_FILE_PATH') continue;
    vars[key] = value;
  }
  return { vars, pathEntries, warnings: [] };
}

function splitPathList(value: string, delimiter: string, placeholders: string[]): string[] {
  return value
    .split(delimiter)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !placeholders.includes(p));
}

/**
 * Builds the environment for an ESP-IDF child process.
 *
 * Starts from the host's own environment (Windows needs SYSTEMROOT, TEMP and
 * friends), removes the MSYS markers and stale IDF values, then lays the
 * captured values over it. On Windows the variable names are case-insensitive
 * and Node passes both `Path` and `PATH` through if both exist, so every
 * spelling of PATH is folded into one.
 */
export function buildChildEnv(
  os: OsInfo,
  host: NodeJS.ProcessEnv,
  captured: Pick<CapturedEnv, 'vars' | 'pathEntries'>,
): Record<string, string> {
  const drop = new Set([
    ...MSYS_VARIABLES,
    ...PYTHON_POISON,
    ...IDF_OWNED,
    ...ESPTOOL_DEFAULTS,
    'PATH',
  ]);
  const isWin = os.platform === 'win32';
  const norm = (k: string) => (isWin ? k.toUpperCase() : k);
  const dropNorm = new Set([...drop].map(norm));

  const env: Record<string, string> = {};
  let hostPath = '';
  for (const [key, value] of Object.entries(host)) {
    if (value === undefined) continue;
    if (norm(key) === 'PATH') {
      hostPath = hostPath || value;
      continue;
    }
    if (dropNorm.has(norm(key))) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(captured.vars)) {
    if (MSYS_VARIABLES.includes(key)) continue;
    env[key] = value;
  }
  const hostEntries = hostPath.split(os.delimiter).filter((p) => p.length > 0);
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const entry of [...captured.pathEntries, ...hostEntries]) {
    const k = isWin ? entry.toLowerCase() : entry;
    if (seen.has(k)) continue;
    seen.add(k);
    merged.push(entry);
  }
  env.PATH = merged.join(os.delimiter);
  return env;
}
