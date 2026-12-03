/**
 * Capturing and caching the ESP-IDF environment for one installation.
 *
 * Chooses the strategy described in `env.ts` (activation script read as data
 * for EIM, `idf_tools.py export` otherwise) and keys the result on the source
 * file's mtime, in memory and on disk, because the export takes seconds and
 * every tool call needs the result.
 */

import { createHash } from 'node:crypto';
import type { Logger } from '../../core/logging.js';
import type { OsInfo } from '../../core/os/platform.js';
import type { ProcessRunner, ResolvedExecutable } from '../../core/process/runner.js';
import type { CapturedEnv, EnvSource, ParsedEnv } from './env.js';
import {
  buildChildEnv,
  parseExportKeyValue,
  parsePowerShellActivation,
  parseShellActivation,
} from './env.js';
import type { IdfFs } from './files.js';
import { readIfPresent } from './files.js';
import type { IdfInstall } from './install.js';

/** What the export strategy needs to run idf_tools.py. */
export interface ExportRunner {
  runner: ProcessRunner;
  python: ResolvedExecutable;
  logger: Logger;
}

export interface CaptureOptions {
  os: OsInfo;
  files: IdfFs;
  install: IdfInstall;
  /** Directory for the on-disk cache; empty disables it. */
  cacheDir: string;
  /** Needed only for the export strategy. */
  exporter?: ExportRunner;
  refresh?: boolean;
}

export class EnvCaptureError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'EnvCaptureError';
  }
}

const EXPORT_TIMEOUT_MS = 60_000;

interface Strategy {
  source: EnvSource;
  sourceFile: string;
  run: () => Promise<ParsedEnv>;
}

/**
 * Captures (or recalls) the environment for one installation.
 *
 * In-memory entries live on the cache object the caller owns, so two server
 * contexts in one process never share a captured environment.
 */
export class EnvCache {
  private readonly memory = new Map<string, CapturedEnv>();

  async capture(options: CaptureOptions): Promise<CapturedEnv> {
    try {
      return await this.captureWith(options, this.strategyFor(options));
    } catch (err) {
      // A script this parser cannot read (a future EIM template, a .bat) is not
      // a broken installation: idf_tools.py can still answer for most of them.
      if (!options.install.activationScript || !options.exporter) throw err;
      options.exporter.logger.debug('activation script unusable, trying idf_tools.py export', {
        error: err instanceof Error ? err.message : String(err),
      });
      return this.captureWith(options, this.exportStrategy(options));
    }
  }

  private async captureWith(options: CaptureOptions, strategy: Strategy): Promise<CapturedEnv> {
    const { os, files, install } = options;
    const stat = await files.stat(strategy.sourceFile);
    if (!stat) {
      throw new EnvCaptureError(`${strategy.sourceFile} does not exist.`);
    }
    const key = cacheKey(install, strategy.sourceFile);

    if (!options.refresh) {
      const hit = this.memory.get(key) ?? (await this.readDisk(options, key));
      if (hit && hit.sourceMtimeMs === stat.mtimeMs && hit.source === strategy.source) {
        this.memory.set(key, hit);
        return hit;
      }
    }

    const parsed = await strategy.run();
    const vars: Record<string, string> = { ...parsed.vars, IDF_PATH: install.idfPath };
    if (install.toolsPath) vars.IDF_TOOLS_PATH = install.toolsPath;
    const venv = venvOf(os, install.python);
    if (venv && !vars.IDF_PYTHON_ENV_PATH) vars.IDF_PYTHON_ENV_PATH = venv;
    if (install.version) {
      vars.IDF_VERSION ??= install.version;
      vars.ESP_IDF_VERSION ??= install.version.split('.').slice(0, 2).join('.');
    }

    const captured: CapturedEnv = {
      source: strategy.source,
      sourceFile: strategy.sourceFile,
      sourceMtimeMs: stat.mtimeMs,
      vars,
      pathEntries: parsed.pathEntries,
      warnings: parsed.warnings,
    };
    this.memory.set(key, captured);
    await this.writeDisk(options, key, captured);
    return captured;
  }

  private strategyFor(options: CaptureOptions): Strategy {
    const { files, install } = options;
    const script = install.activationScript;
    if (script) {
      return {
        source: 'activation-script',
        sourceFile: script,
        run: async () => {
          const text = await readIfPresent(files, script);
          if (text === undefined) throw new EnvCaptureError(`Cannot read ${script}.`);
          const parsed = /\.ps1$/i.test(script)
            ? parsePowerShellActivation(text)
            : parseShellActivation(text);
          if (parsed.pathEntries.length === 0) {
            throw new EnvCaptureError(
              `The activation script ${script} holds no PATH entries this server can read.`,
              parsed.warnings.join('\n'),
            );
          }
          return parsed;
        },
      };
    }
    return this.exportStrategy(options);
  }

  private exportStrategy(options: CaptureOptions): Strategy {
    const { os, install } = options;
    const idfTools = os.path.join(install.idfPath, 'tools', 'idf_tools.py');
    return {
      source: 'idf-tools-export',
      sourceFile: idfTools,
      run: async () => {
        const exporter = options.exporter;
        if (!exporter) {
          throw new EnvCaptureError('No Python interpreter was found to run idf_tools.py export.');
        }
        const env = buildChildEnv(os, os.env, { vars: exportVars(os, install), pathEntries: [] });
        const result = await exporter.runner.run(
          exporter.python,
          [idfTools, 'export', '--format', 'key-value'],
          { env, timeoutMs: EXPORT_TIMEOUT_MS, maxOutputBytes: 256 * 1024 },
        );
        if (result.code !== 0) {
          throw new EnvCaptureError(
            `idf_tools.py export exited with code ${result.code}.`,
            `${result.stderr}\n${result.stdout}`.trim().slice(-2000),
          );
        }
        const parsed = parseExportKeyValue(result.stdout, os.delimiter);
        if (parsed.pathEntries.length === 0) {
          throw new EnvCaptureError(
            'idf_tools.py export printed no PATH.',
            result.stdout.slice(0, 2000),
          );
        }
        exporter.logger.debug('captured ESP-IDF environment via idf_tools.py export', {
          entries: parsed.pathEntries.length,
        });
        return parsed;
      },
    };
  }

  private diskFile(options: CaptureOptions, key: string): string | undefined {
    if (!options.cacheDir) return undefined;
    return options.os.path.join(options.cacheDir, `espidf-env-${key}.json`);
  }

  private async readDisk(options: CaptureOptions, key: string): Promise<CapturedEnv | undefined> {
    const file = this.diskFile(options, key);
    if (!file) return undefined;
    const text = await readIfPresent(options.files, file);
    if (text === undefined) return undefined;
    try {
      const parsed = JSON.parse(text) as Partial<CapturedEnv> | null;
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof parsed.sourceMtimeMs !== 'number' ||
        !Array.isArray(parsed.pathEntries) ||
        !parsed.pathEntries.every((entry) => typeof entry === 'string') ||
        typeof parsed.vars !== 'object' ||
        parsed.vars === null ||
        Array.isArray(parsed.vars) ||
        !Object.values(parsed.vars).every((value) => typeof value === 'string')
      ) {
        return undefined;
      }
      return parsed as CapturedEnv;
    } catch {
      return undefined;
    }
  }

  private async writeDisk(options: CaptureOptions, key: string, env: CapturedEnv): Promise<void> {
    const file = this.diskFile(options, key);
    if (!file) return;
    try {
      await options.files.writeText(file, JSON.stringify(env));
    } catch {
      // A read-only cache directory costs a recapture next start, nothing more.
    }
  }
}

/**
 * The variables idf_tools.py export needs. EIM's `IDF_TOOLS_PATH` is the tools
 * directory itself; idf_tools.py expects its parent (see the module comment).
 */
export function exportVars(os: OsInfo, install: IdfInstall): Record<string, string> {
  const vars: Record<string, string> = { IDF_PATH: install.idfPath };
  if (install.toolsPath) {
    const base = os.path.basename(install.toolsPath.replace(/[\\/]+$/, ''));
    vars.IDF_TOOLS_PATH =
      base.toLowerCase() === 'tools' ? os.path.dirname(install.toolsPath) : install.toolsPath;
  }
  const venv = venvOf(os, install.python);
  if (venv) vars.IDF_PYTHON_ENV_PATH = venv;
  return vars;
}

/** `<venv>/Scripts/python.exe` or `<venv>/bin/python` -> `<venv>`. */
function venvOf(os: OsInfo, python: string | undefined): string | undefined {
  if (!python) return undefined;
  const dir = os.path.dirname(python);
  const leaf = os.path.basename(dir).toLowerCase();
  return leaf === 'scripts' || leaf === 'bin' ? os.path.dirname(dir) : undefined;
}

function cacheKey(install: IdfInstall, sourceFile: string): string {
  return createHash('sha1').update(`${install.idfPath}\n${sourceFile}`).digest('hex').slice(0, 16);
}
