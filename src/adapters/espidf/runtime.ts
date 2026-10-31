/**
 * The resolved ESP-IDF setup one adapter context works with.
 *
 * Ties the three discovery results together: which installation, which Python
 * runs its `idf.py`, and the environment that Python needs. Each is probed once
 * and shared by every tool; `refresh` re-probes all three. Held per context, not
 * in module state, so two servers in one process cannot see each other's setup.
 */

import { EmbeddedError } from '../../core/errors.js';
import { cacheDir as platformCacheDir } from '../../core/os/platform.js';
import type { RunResult } from '../../core/process/runner.js';
import { ESPTOOL } from '../../core/toolchain/candidates.js';
import type { LocatedTool } from '../../core/toolchain/locator.js';
import type { AdapterContext } from '../types.js';
import type { EsptoolDialect } from './argv.js';
import { dialectFor, idfListTargetsArgv } from './argv.js';
import { LINUX_TARGET, targetsWith } from './chips.js';
import type { CapturedEnv } from './env.js';
import { buildChildEnv } from './env.js';
import { EnvCache, EnvCaptureError } from './env-cache.js';
import type { IdfFs } from './files.js';
import { realIdfFs } from './files.js';
import type { IdfInstall, InstallSearch } from './install.js';
import { findIdfInstalls, idfPyPath } from './install.js';
import { idfPythonSpec } from './specs.js';

export interface IdfSetup {
  install: IdfInstall;
  python: LocatedTool;
  env: CapturedEnv;
  /** The complete environment for an ESP-IDF child process. */
  childEnv: Record<string, string>;
  idfPy: string;
}

/** Everything discovery learned, including how far it got when it failed. */
export interface IdfProbe {
  search: InstallSearch;
  install?: IdfInstall;
  python?: LocatedTool;
  env?: CapturedEnv;
  setup?: IdfSetup;
  /** Why the setup is incomplete, ready to throw. */
  problem?: EmbeddedError;
}

export interface Esptool {
  tool: LocatedTool;
  dialect: EsptoolDialect;
}

/** What one installation can build for, and how the answer was reached. */
export interface IdfTargets {
  stable: string[];
  preview: string[];
  /** `idf.py` when the installation answered; `table` when it could not be asked. */
  source: 'idf.py' | 'table';
}

const LIST_TARGETS_TIMEOUT_MS = 30_000;

export interface IdfRunOptions {
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
}

export class IdfRuntime {
  private probing?: Promise<IdfProbe>;
  private readonly envCache = new EnvCache();
  /** Keyed by checkout, because `refresh` can change which installation is in use. */
  private readonly targets = new Map<string, Promise<IdfTargets>>();

  constructor(
    private readonly ctx: AdapterContext,
    private readonly files: IdfFs = realIdfFs,
  ) {}

  probe(options: { refresh?: boolean } = {}): Promise<IdfProbe> {
    if (options.refresh || !this.probing) this.probing = this.doProbe(options.refresh ?? false);
    return this.probing;
  }

  async require(): Promise<IdfSetup> {
    const probe = await this.probe();
    if (probe.setup) return probe.setup;
    throw probe.problem ?? notInstalled(this.ctx);
  }

  async esptool(options: { refresh?: boolean } = {}): Promise<Esptool> {
    const tool = await this.ctx.locator.locate(ESPTOOL, { refresh: options.refresh ?? false });
    if (!tool) {
      throw new EmbeddedError('TOOLCHAIN_NOT_FOUND', 'esptool was not found on this machine.', {
        hint: 'Every esp_ device tool talks to the chip through esptool.',
        remediation: [
          'Installing ESP-IDF with the EIM installer provides it in the Python venv.',
          'Installing the ESP32 core in the Arduino IDE also provides a standalone esptool.',
          'Or install it with `pip install esptool` and set ESPTOOL_PATH to the executable, then restart the MCP host.',
          'Run esp_doctor to see every location that was tried.',
        ],
      });
    }
    return { tool, dialect: dialectFor(tool.version) };
  }

  /** Runs `idf.py` with the captured environment. Never throws on a non-zero exit. */
  async runIdf(setup: IdfSetup, args: string[], options: IdfRunOptions): Promise<RunResult> {
    return this.ctx.runner.run(setup.python.path, [setup.idfPy, ...args], {
      env: setup.childEnv,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: 8 * 1024 * 1024,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onLine ? { onLine: (line: string) => options.onLine?.(line) } : {}),
    });
  }

  /**
   * Which chips this installation supports. Asked of `idf.py` rather than taken
   * from a table: a chip moves from preview to stable between releases, and an
   * older ESP-IDF has not heard of the newest ones. `linux` is the host rather
   * than a chip, and 5.5.5 lists it only with `--preview`.
   */
  listTargets(setup: IdfSetup): Promise<IdfTargets> {
    const key = setup.install.idfPath;
    const known = this.targets.get(key);
    if (known) return known;
    const pending = this.askTargets(setup);
    this.targets.set(key, pending);
    return pending;
  }

  private async askTargets(setup: IdfSetup): Promise<IdfTargets> {
    const ask = async (preview: boolean): Promise<string[] | undefined> => {
      const run = await this.runIdf(setup, idfListTargetsArgv(preview), {
        timeoutMs: LIST_TARGETS_TIMEOUT_MS,
      }).catch(() => undefined);
      if (run?.code !== 0) return undefined;
      const names = run.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l === LINUX_TARGET || /^esp[a-z0-9]+$/.test(l));
      return names.length > 0 ? names : undefined;
    };
    const stable = await ask(false);
    const all = stable ? await ask(true) : undefined;
    if (!stable || !all) {
      return {
        stable: targetsWith('stable'),
        preview: [...targetsWith('preview'), LINUX_TARGET],
        source: 'table',
      };
    }
    return { stable, preview: all.filter((t) => !stable.includes(t)), source: 'idf.py' };
  }

  private async doProbe(refresh: boolean): Promise<IdfProbe> {
    const { os, locator, config, logger } = this.ctx;
    if (refresh) this.targets.clear();
    const search = await findIdfInstalls(os, this.files, config.toolPaths['idf.py']);
    const install = search.installs.find((i) => i.selected) ?? search.installs[0];
    if (!install) return { search, problem: notInstalled(this.ctx, search) };

    const spec = idfPythonSpec(install.python);
    // Always re-located when the chosen installation might differ from the
    // cached one: the spec id is shared, its pinned candidate is not.
    const python = await locator.locate(spec, { refresh: true });
    if (!python) {
      return {
        search,
        install,
        problem: new EmbeddedError(
          'ENV_NOT_READY',
          `ESP-IDF ${install.name} was found at ${install.idfPath}, but not its Python environment.`,
          {
            remediation: [
              install.python
                ? `The installer registered ${install.python}, which is missing or does not run. Repair the installation with EIM.`
                : `Run the ESP-IDF installer (EIM) again, or ${os.platform === 'win32' ? 'install.bat' : './install.sh'} in the ESP-IDF directory.`,
              'If the interpreter lives somewhere unusual, set toolPaths.python in this server configuration.',
              'Run esp_doctor for the full list of locations tried.',
            ],
          },
        ),
      };
    }

    let env: CapturedEnv;
    try {
      env = await this.envCache.capture({
        os,
        files: this.files,
        install,
        cacheDir: this.ctx.cacheDir || platformCacheDir(os),
        exporter: { runner: this.ctx.runner, python: python.path, logger },
        refresh,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const detail = err instanceof EnvCaptureError ? err.detail : undefined;
      return {
        search,
        install,
        python,
        problem: new EmbeddedError(
          'ENV_NOT_READY',
          `Could not capture the ESP-IDF environment for ${install.name}: ${message}`,
          {
            remediation: [
              os.platform === 'win32'
                ? 'Open an ESP-IDF terminal (the installer adds one to the Start menu) and run `idf.py --version` to check the installation works there.'
                : `In a terminal, source ${install.activationScript ?? 'export.sh in the ESP-IDF directory'} and run idf.py --version to check the installation works there.`,
              'Repair or reinstall ESP-IDF with the EIM installer, then call esp_doctor with refresh: true.',
            ],
            ...(detail ? { stderrTail: detail } : {}),
          },
        ),
      };
    }

    const childEnv = buildChildEnv(os, os.env, env);
    const setup: IdfSetup = { install, python, env, childEnv, idfPy: idfPyPath(os, install) };
    logger.debug('ESP-IDF environment ready', {
      install: install.idfPath,
      source: env.source,
      pathEntries: env.pathEntries.length,
    });
    return { search, install, python, env, setup };
  }
}

const EIM_DOCS = 'https://docs.espressif.com/projects/idf-im-ui/en/latest/';

/** [R] From the EIM and ESP-IDF getting-started guides; only the Windows install was run. */
function installStep(platform: AdapterContext['os']['platform']): string {
  if (platform === 'win32') return `Install ESP-IDF with Espressif's EIM installer: ${EIM_DOCS}`;
  if (platform === 'darwin') {
    return `Install ESP-IDF with EIM: brew tap espressif/eim && brew install eim, then eim install. See ${EIM_DOCS}`;
  }
  return `Install ESP-IDF with EIM (${EIM_DOCS}), or clone it to ~/esp/esp-idf and run ./install.sh all as https://docs.espressif.com/projects/esp-idf/en/stable/esp32/get-started/ describes.`;
}

export function notInstalled(ctx: AdapterContext, search?: InstallSearch): EmbeddedError {
  return new EmbeddedError(
    'TOOLCHAIN_NOT_FOUND',
    'No ESP-IDF installation was found on this machine.',
    {
      hint: 'esp_build and esp_set_target run ESP-IDF; the device tools only need esptool.',
      remediation: [
        installStep(ctx.os.platform),
        'If it is installed somewhere unusual, set toolPaths["idf.py"] in this server configuration to its tools/idf.py, then restart the MCP host.',
        'Run esp_doctor to see every location that was tried.',
      ],
      ...(search
        ? { details: { looked: search.steps.map((s) => `${s.where}: ${s.outcome}`) } }
        : {}),
    },
  );
}
