/**
 * Wiring for the ESP-IDF adapter tests.
 *
 * The code under test is the shipped code: a real registrar over a fake MCP
 * server, the real `ToolchainLocator` (pointed at stub executables through the
 * configuration overrides, exactly as a user would), the real `IdfRuntime` and
 * environment capture. Only the subprocess (`FakeProcessRunner`), the serial
 * enumerator and, where a test says so, the port coordinator are replaced.
 *
 * Installation files live in an in-memory `IdfFs`, so the Windows layout
 * (`C:\Espressif\tools\eim_idf.json`) can be exercised from any host. Anything
 * not in memory falls through to the real filesystem, which is where projects
 * and build directories live, because the path guard resolves them for real.
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FileStat, IdfFs } from '../../../../src/adapters/espidf/files.js';
import { realIdfFs } from '../../../../src/adapters/espidf/files.js';
import { registerEspTools } from '../../../../src/adapters/espidf/index.js';
import { IdfRuntime } from '../../../../src/adapters/espidf/runtime.js';
import type { EspToolDeps } from '../../../../src/adapters/espidf/tools/deps.js';
import type { AdapterContext } from '../../../../src/adapters/types.js';
import type { Config } from '../../../../src/core/config/schema.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import type { OsInfo, PlatformId } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type { PortCoordinator, PortPurpose } from '../../../../src/core/ports/types.js';
import type {
  PortEntry,
  SerialPortEnumerator,
  UnattachedDevice,
} from '../../../../src/core/serial/enumerator.js';
import type { SerialSessionManager } from '../../../../src/core/serial/types.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { createRegistrar } from '../../../../src/mcp/registrar.js';
import type { CapturedTool } from '../../../helpers/fake-mcp-server.js';
import { createFakeServer } from '../../../helpers/fake-mcp-server.js';
import type { FakeProcessRunner } from '../../../helpers/fake-runner.js';

const FIXTURES = new URL('../../../fixtures/', import.meta.url);

/** Recorded on Windows 11 with ESP-IDF 5.5.5 installed by EIM 2.0. */
export function idfFixture(name: string): string {
  return readFileSync(new URL(`esp-idf/5.5.5/win32/${name}`, FIXTURES), 'utf8');
}

/** Recorded from esptool 4.12.0 (IDF venv) and 5.0.0 (Arduino ESP32 core) on Windows 11. */
export function esptoolFixture(version: '4.12.0' | '5.0.0', name: string): string {
  return readFileSync(new URL(`esptool/${version}/win32/${name}`, FIXTURES), 'utf8');
}

/** An in-memory tree that falls back to the real filesystem for anything it does not hold. */
export class MemoryFs implements IdfFs {
  readonly files = new Map<string, { text: string; mtimeMs: number }>();
  readonly writes: string[] = [];
  readonly reads: string[] = [];

  /** `null` means memory only; omitted falls through to the real filesystem. */
  constructor(private readonly fallback: IdfFs | null = realIdfFs) {}

  set(file: string, text: string, mtimeMs = 1_000): this {
    this.files.set(file, { text, mtimeMs });
    return this;
  }

  touch(file: string, mtimeMs: number): void {
    const entry = this.files.get(file);
    if (entry) entry.mtimeMs = mtimeMs;
  }

  async readText(file: string): Promise<string> {
    this.reads.push(file);
    const entry = this.files.get(file);
    if (entry) return entry.text;
    if (this.fallback) return this.fallback.readText(file);
    throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  }

  async readBytes(file: string, limit?: number): Promise<Uint8Array> {
    const entry = this.files.get(file);
    if (entry) {
      const bytes = Buffer.from(entry.text, 'latin1');
      return limit === undefined ? bytes : bytes.subarray(0, limit);
    }
    if (this.fallback) return this.fallback.readBytes(file, limit);
    throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  }

  async stat(file: string): Promise<FileStat | undefined> {
    const entry = this.files.get(file);
    if (entry) {
      return { mtimeMs: entry.mtimeMs, size: entry.text.length, isFile: true, isDirectory: false };
    }
    return this.fallback?.stat(file);
  }

  async realpath(file: string): Promise<string | undefined> {
    if (this.files.has(file)) return file;
    return this.fallback?.realpath(file);
  }

  async list(dir: string): Promise<string[]> {
    return this.fallback ? this.fallback.list(dir) : [];
  }

  async writeText(file: string, text: string): Promise<void> {
    this.writes.push(file);
    this.set(file, text, Date.now());
  }
}

export interface InstallLayout {
  idfPath: string;
  toolsPath: string;
  activationScript: string;
  python: string;
  registry: string;
}

/**
 * The EIM layout recorded on the capture machine, with the registry and the
 * activation script taken verbatim from the fixtures.
 */
export function windowsEimLayout(files: MemoryFs): InstallLayout {
  const layout: InstallLayout = {
    idfPath: 'C:\\esp\\v5.5.5\\esp-idf',
    toolsPath: 'C:\\Espressif\\tools',
    activationScript: 'C:\\Espressif\\tools\\Microsoft.v5.5.5.PowerShell_profile.ps1',
    python: 'C:\\Espressif\\tools\\python\\v5.5.5\\venv\\Scripts\\python.exe',
    registry: 'C:\\Espressif\\tools\\eim_idf.json',
  };
  files
    .set(layout.registry, idfFixture('eim_idf.json'))
    .set(layout.activationScript, idfFixture('Microsoft.v5.5.5.PowerShell_profile.ps1'), 5_000)
    .set(`${layout.idfPath}\\tools\\idf.py`, '# idf.py')
    .set(`${layout.idfPath}\\tools\\idf_tools.py`, '# idf_tools.py', 7_000)
    .set(
      `${layout.idfPath}\\tools\\cmake\\version.cmake`,
      'set(IDF_VERSION_MAJOR 5)\nset(IDF_VERSION_MINOR 5)\nset(IDF_VERSION_PATCH 5)\n',
    );
  return layout;
}

/**
 * The same shape of install under host-style paths, for tool tests whose
 * projects must exist on the real disk. The activation script keeps EIM's
 * PowerShell syntax; only its paths change.
 */
export function hostEimLayout(files: MemoryFs, osInfo: OsInfo, base: string): InstallLayout {
  const j = (...p: string[]) => osInfo.path.join(...p);
  const toolsPath = j(base, 'Espressif', 'tools');
  const layout: InstallLayout = {
    idfPath: j(base, 'esp', 'v5.5.5', 'esp-idf'),
    toolsPath,
    activationScript: j(toolsPath, 'Microsoft.v5.5.5.PowerShell_profile.ps1'),
    python: j(toolsPath, 'python', 'v5.5.5', 'venv', 'Scripts', 'python.exe'),
    registry: j(toolsPath, 'eim_idf.json'),
  };
  const cmakeBin = j(toolsPath, 'cmake', '3.30.2', 'bin');
  const ninjaDir = j(toolsPath, 'ninja', '1.12.1');
  const exe = osInfo.platform === 'win32' ? '.exe' : '';
  files
    .set(
      layout.registry,
      JSON.stringify({
        idfInstalled: [
          {
            activationScript: layout.activationScript,
            id: 'esp-idf-test',
            idfToolsPath: toolsPath,
            name: 'v5.5.5',
            path: layout.idfPath,
            python: layout.python,
          },
        ],
        idfSelectedId: 'esp-idf-test',
        version: '2.0',
      }),
    )
    .set(
      layout.activationScript,
      [
        '$env_var_pairs = @{',
        `    "IDF_TOOLS_PATH" = "${toolsPath}"`,
        `    "IDF_PATH" = "${layout.idfPath}"`,
        `    "IDF_PYTHON_ENV_PATH" = "${j(toolsPath, 'python', 'v5.5.5', 'venv')}"`,
        '}',
        `$env:PATH = "${cmakeBin};${ninjaDir};$env:PATH"`,
      ].join('\n'),
    )
    .set(j(layout.idfPath, 'tools', 'idf.py'), '# idf.py')
    .set(j(cmakeBin, `cmake${exe}`), '')
    .set(j(ninjaDir, `ninja${exe}`), '')
    .set(
      j(layout.idfPath, 'tools', 'cmake', 'version.cmake'),
      'set(IDF_VERSION_MAJOR 5)\nset(IDF_VERSION_MINOR 5)\nset(IDF_VERSION_PATCH 5)\n',
    );
  return layout;
}

export async function tempDir(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

/** A file the locator will accept as an executable override on any host. */
export async function makeStub(dir: string, name: string): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, '#!/bin/sh\nexit 0\n');
  await fs.chmod(file, 0o755);
  return file;
}

/** A minimal ESP-IDF project on the real disk, inside `root`. */
export async function makeProject(root: string, name = 'hello_world'): Promise<string> {
  const project = path.join(root, name);
  await fs.mkdir(path.join(project, 'main'), { recursive: true });
  await fs.writeFile(
    path.join(project, 'CMakeLists.txt'),
    'cmake_minimum_required(VERSION 3.16)\ninclude($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(hello_world)\n',
  );
  await fs.writeFile(path.join(project, 'main', 'hello_world_main.c'), 'void app_main(void) {}\n');
  return project;
}

/**
 * Lays down a finished build: the recorded flasher_args.json, stand-in images, and a
 * `config/sdkconfig.json`. That last one is written by hand in the shape ESP-IDF
 * documents (names without `CONFIG_`), with the security options off unless `config`
 * turns them on; no real one was recorded.
 */
export async function makeBuild(
  project: string,
  config: Record<string, unknown> = {},
): Promise<string> {
  const build = path.join(project, 'build');
  await fs.mkdir(path.join(build, 'bootloader'), { recursive: true });
  await fs.mkdir(path.join(build, 'partition_table'), { recursive: true });
  await fs.mkdir(path.join(build, 'config'), { recursive: true });
  await fs.writeFile(
    path.join(build, 'config', 'sdkconfig.json'),
    JSON.stringify({
      IDF_TARGET: 'esp32',
      SECURE_FLASH_ENC_ENABLED: false,
      SECURE_BOOT: false,
      ...config,
    }),
  );
  await fs.writeFile(path.join(build, 'flasher_args.json'), idfFixture('flasher_args.json'));
  await fs.writeFile(path.join(build, 'bootloader', 'bootloader.bin'), Buffer.alloc(0x6610));
  await fs.writeFile(
    path.join(build, 'partition_table', 'partition-table.bin'),
    Buffer.alloc(0xc00),
  );
  await fs.writeFile(path.join(build, 'hello_world.bin'), Buffer.alloc(0x21660));
  return build;
}

export interface LeaseCall {
  port: string;
  purpose: PortPurpose;
  suspendSessions?: boolean;
}

/** Records every lease; the device tests assert on purpose and on its absence. */
export function recordingPorts(): PortCoordinator & { leases: LeaseCall[] } {
  const leases: LeaseCall[] = [];
  return {
    leases,
    acquire: async () => {
      throw new Error('the espidf adapter must take leases through withPort');
    },
    withPort: async (port, purpose, fn, options) => {
      leases.push({
        port,
        purpose,
        ...(options?.suspendSessions !== undefined
          ? { suspendSessions: options.suspendSessions }
          : {}),
      });
      return fn();
    },
    status: () => [],
    releaseAll: async () => {},
  };
}

export function fakeEnumerator(
  ports: Array<Partial<PortEntry> & { path: string }>,
  stranded: UnattachedDevice[] = [],
): SerialPortEnumerator {
  const entries: PortEntry[] = ports.map((p) => ({
    key: p.path.toLowerCase(),
    friendlyName: 'Serial port',
    likelyBoard: true,
    driver: { status: 'ok' },
    source: ['test'],
    ...p,
  }));
  return {
    list: async () => entries,
    devicesWithoutPorts: async () => stranded,
  } as unknown as SerialPortEnumerator;
}

function noSessions(): SerialSessionManager {
  const fail = (method: string) => (): never => {
    throw new Error(`the espidf adapter must not call serial.${method}`);
  };
  return {
    open: fail('open'),
    read: fail('read'),
    prepareWrite: fail('prepareWrite'),
    write: fail('write'),
    setSignals: fail('setSignals'),
    close: fail('close'),
    list: () => [],
    findByPortKey: () => undefined,
    suspend: fail('suspend'),
    resume: fail('resume'),
    closeAll: async () => {},
  };
}

export interface HarnessOptions {
  platform?: PlatformId;
  env?: NodeJS.ProcessEnv;
  files: MemoryFs;
  projectRoots?: string[];
  runner: FakeProcessRunner;
  pythonPath: string;
  esptoolPath: string;
  ports?: PortCoordinator;
  enumerator?: SerialPortEnumerator;
  config?: Record<string, unknown>;
}

export interface Harness {
  tools: Map<string, CapturedTool>;
  runner: FakeProcessRunner;
  ctx: AdapterContext;
  config: Config;
  deps: EspToolDeps;
}

export function createHarness(options: HarnessOptions): Harness {
  const config = ConfigSchema.parse({
    projectRoots: options.projectRoots ?? [],
    toolPaths: { python: options.pythonPath, esptool: options.esptoolPath },
    ...(options.config ?? {}),
  });
  const logger = silentLogger();
  const platform =
    options.platform ??
    (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux');
  const osInfo = buildOsInfo(platform, { env: { PATH: '', ...(options.env ?? {}) } });
  const ctx: AdapterContext = {
    os: osInfo,
    config,
    logger,
    runner: options.runner,
    locator: new ToolchainLocator({
      os: osInfo,
      runner: options.runner,
      logger,
      overrides: config.toolPaths,
    }),
    enumerator: options.enumerator ?? fakeEnumerator([]),
    serial: noSessions(),
    ports: options.ports ?? recordingPorts(),
    cacheDir: '',
  };
  const deps: EspToolDeps = {
    ctx,
    runtime: new IdfRuntime(ctx, options.files),
    files: options.files,
  };
  const fake = createFakeServer();
  const reg = createRegistrar({ server: fake.server, config, logger, allowedPrefixes: ['esp_'] });
  registerEspTools(reg, deps);
  return { tools: fake.tools, runner: options.runner, ctx, config, deps };
}

export interface Envelope {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    remediation?: string[];
  };
}

export async function call(
  harness: Harness,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ envelope: Envelope; summary: string }> {
  const found = harness.tools.get(name);
  if (!found) throw new Error(`${name} was not registered`);
  const result = await found.call(args);
  return {
    envelope: result.structuredContent as unknown as Envelope,
    summary: result.content[0]?.text ?? '',
  };
}

/** Calls whose command is the given stub, so discovery's version probes can be skipped. */
export function callsTo(runner: FakeProcessRunner, stub: string, firstArg?: string) {
  return runner.calls.filter(
    (c) => c.command === stub && (firstArg === undefined || c.args[0] === firstArg),
  );
}
