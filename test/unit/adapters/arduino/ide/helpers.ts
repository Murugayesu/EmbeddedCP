/**
 * Shared wiring for the Arduino IDE companion tests.
 *
 * Fixtures come from test/fixtures/arduino-ide/2.3.10/win32, recorded from Arduino
 * IDE 2.3.10 on Windows 11. Tests that touch the disk use the host's path
 * flavour (a temp directory must be a real path); everything that only builds
 * or parses paths injects a win32 `OsInfo` and runs on any host.
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AdapterContext } from '../../../../../src/adapters/types.js';
import { ConfigSchema } from '../../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../../src/core/logging.js';
import type { OsInfo, PlatformId } from '../../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../../src/core/os/platform.js';
import { PortCoordinator } from '../../../../../src/core/ports/coordinator.js';
import type { SerialPortEnumerator } from '../../../../../src/core/serial/enumerator.js';
import type { SerialSessionManager } from '../../../../../src/core/serial/types.js';
import { ToolchainLocator } from '../../../../../src/core/toolchain/locator.js';
import { FakeProcessRunner } from '../../../../helpers/fake-runner.js';

const FIXTURES = new URL('../../../../fixtures/arduino-ide/2.3.10/win32/', import.meta.url);

export function ideFixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES), 'utf8');
}

export async function tempDir(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

export const hostPlatform: PlatformId =
  process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';

export const isWindowsHost = process.platform === 'win32';

/** An OsInfo for this host whose home directory is a sandbox, never the real one. */
export function sandboxOs(home: string, env: NodeJS.ProcessEnv = {}): OsInfo {
  return buildOsInfo(hostPlatform, {
    homeDir: home,
    tmpDir: os.tmpdir(),
    // Every install root points into the sandbox, so an IDE installed on the
    // machine running the tests can never be found or launched by them.
    env: {
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      PATH: '',
      ProgramFiles: path.join(home, 'Program Files'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      SystemRoot: path.join(home, 'NoWindows'),
      ...env,
    },
  });
}

/**
 * Builds a fake IDE where the host's `idePackageJsonPath` looks for it: the
 * executable with `resources/app/package.json` beside it, as the Windows installer
 * lays it out, or one folder up in `Resources/app`, as a macOS bundle does.
 */
export async function makeFakeIdeInstall(
  root: string,
  pkg: Record<string, unknown> = { name: 'arduino-ide', version: '2.3.10' },
): Promise<string> {
  const exe = path.join(root, 'Arduino IDE', isWindowsHost ? 'Arduino IDE.exe' : 'Arduino IDE');
  const appDir =
    process.platform === 'darwin'
      ? path.join(path.dirname(path.dirname(exe)), 'Resources', 'app')
      : path.join(path.dirname(exe), 'resources', 'app');
  await fs.mkdir(path.dirname(exe), { recursive: true });
  await fs.mkdir(appDir, { recursive: true });
  await fs.writeFile(exe, '#!/bin/sh\nexit 0\n');
  await fs.chmod(exe, 0o755);
  await fs.writeFile(path.join(appDir, 'package.json'), JSON.stringify(pkg));
  return exe;
}

/** `<root>/System32/tasklist.exe`, so `SystemRoot=<root>` makes the locator find a stub. */
export async function makeFakeSystemRoot(root: string): Promise<string> {
  const dir = path.join(root, 'System32');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'tasklist.exe'), '');
  return root;
}

export function ideRunner(
  options: { ide?: string; all?: string; code?: number } = {},
): FakeProcessRunner {
  return new FakeProcessRunner()
    .on('tasklist.exe', ['/V'])
    .reply({
      code: options.code ?? 0,
      stdout: options.ide ?? ideFixture('tasklist-v-no-match.stdout.txt'),
    })
    .on('tasklist.exe', ['/FO'])
    .reply({ code: options.code ?? 0, stdout: options.all ?? '' });
}

export interface ContextOptions {
  os: OsInfo;
  runner?: FakeProcessRunner;
  projectRoots: string[];
  cacheDir: string;
  enumerator?: Pick<SerialPortEnumerator, 'list'>;
}

export function makeContext(options: ContextOptions): AdapterContext {
  const runner = options.runner ?? ideRunner();
  const logger = silentLogger();
  return {
    os: options.os,
    config: ConfigSchema.parse({ projectRoots: options.projectRoots }),
    logger,
    runner,
    locator: new ToolchainLocator({ os: options.os, runner, logger }),
    enumerator: (options.enumerator ?? {
      list: async () => [],
    }) as SerialPortEnumerator,
    serial: {} as SerialSessionManager,
    ports: new PortCoordinator({ logger, os: options.os }),
    cacheDir: options.cacheDir,
  };
}
