/**
 * Wiring for the STM32 adapter tests.
 *
 * A real registrar over a fake MCP server and a real `ToolchainLocator` pointed
 * at stub executables through the override variables, so the code under test is
 * the shipped code: only the subprocess, the serial enumeration and (unless a
 * test swaps in the real one) the port coordinator are replaced. CLI output
 * comes from `test/fixtures/stm32cubeprogrammer/`.
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stm32Adapter } from '../../../../src/adapters/stm32/index.js';
import type { AdapterContext } from '../../../../src/adapters/types.js';
import type { Config } from '../../../../src/core/config/schema.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import type { PlatformId } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type {
  AcquireOptions,
  Lease,
  PortCoordinator,
  PortPurpose,
} from '../../../../src/core/ports/types.js';
import type { PortEntry, UnattachedDevice } from '../../../../src/core/serial/enumerator.js';
import { SerialPortEnumerator } from '../../../../src/core/serial/enumerator.js';
import type { SerialSessionManager } from '../../../../src/core/serial/types.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { createRegistrar } from '../../../../src/mcp/registrar.js';
import type { CapturedTool } from '../../../helpers/fake-mcp-server.js';
import { createFakeServer } from '../../../helpers/fake-mcp-server.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';

const CLI_FIXTURES = new URL(
  '../../../fixtures/stm32cubeprogrammer/2.22.0/win32/',
  import.meta.url,
);
const IDE_FIXTURES = new URL(
  '../../../fixtures/stm32cubeprogrammer/cubeide-headless-1.19.0/win32/',
  import.meta.url,
);

export function cliFixture(name: string): string {
  return readFileSync(new URL(name, CLI_FIXTURES), 'utf8');
}

export function ideFixture(name: string): string {
  return readFileSync(new URL(name, IDE_FIXTURES), 'utf8');
}

export const NUCLEO_SN = '0123456789ABCDEF01234567';
export const DONGLE_SN = '37FF71064E57343625581443';

export const HOST: PlatformId =
  process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';

export async function tempDir(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

/** A stub the locator accepts on this host: `.exe` on Windows, mode 755 elsewhere. */
export async function stubBinary(dir: string, name: string): Promise<string> {
  const file = path.join(dir, HOST === 'win32' ? `${name}.exe` : name);
  await fs.writeFile(file, '#!/bin/sh\nexit 0\n');
  await fs.chmod(file, 0o755);
  return file;
}

/** Answers discovery, and lists the probes given; tests script the rest. */
export function baseRunner(
  listing = cliFixture('list-stlink-nucleo.synthetic.txt'),
): FakeProcessRunner {
  return new FakeProcessRunner()
    .on('STM32_Programmer_CLI', ['--version'])
    .reply({ stdout: cliFixture('version.stdout.txt') })
    .on('STM32_Programmer_CLI', ['-l', 'st-link-only'])
    .reply({ stdout: listing })
    .on('stm32cubeidec', [
      '--launcher.suppressErrors',
      '-nosplash',
      '-application',
      'org.eclipse.cdt.managedbuilder.core.headlessbuild',
      '-data',
      '@none',
    ])
    .reply({ stdout: ideFixture('help-usage.stdout.txt') });
}

export interface AcquireCall {
  port: string;
  purpose: PortPurpose;
  options: AcquireOptions;
  released: boolean;
}

/** Records every lease so a test can assert what was held, and that it was let go. */
export class RecordingCoordinator implements PortCoordinator {
  readonly calls: AcquireCall[] = [];

  async acquire(port: string, purpose: PortPurpose, options: AcquireOptions = {}): Promise<Lease> {
    const call: AcquireCall = { port, purpose, options, released: false };
    this.calls.push(call);
    return {
      key: port,
      purpose,
      suspendedSessions: [],
      release: async () => {
        call.released = true;
      },
    };
  }

  async withPort<T>(port: string, purpose: PortPurpose, fn: () => Promise<T>): Promise<T> {
    const lease = await this.acquire(port, purpose);
    try {
      return await fn();
    } finally {
      await lease.release();
    }
  }

  status() {
    return [];
  }

  async releaseAll(): Promise<void> {}
}

/** Serial enumeration without the native binding or PowerShell. */
export class FakeEnumerator extends SerialPortEnumerator {
  constructor(
    private readonly ports: PortEntry[] = [],
    private readonly unattached: UnattachedDevice[] = [],
  ) {
    super(silentLogger(), { probe: null });
  }

  override async list(): Promise<PortEntry[]> {
    return this.ports;
  }

  override async devicesWithoutPorts(): Promise<UnattachedDevice[]> {
    return this.unattached;
  }
}

export function stVcp(port: string, serialNumber?: string, productId = '374b'): PortEntry {
  return {
    path: port,
    key: port.toLowerCase(),
    friendlyName: 'ST-Link/V2-1 by STMicroelectronics',
    vendorId: '0483',
    productId,
    ...(serialNumber ? { serialNumber } : {}),
    likelyBoard: true,
    driver: { status: 'ok' },
    source: ['serialport'],
  };
}

export interface Harness {
  tools: Map<string, CapturedTool>;
  runner: FakeProcessRunner;
  ctx: AdapterContext;
  config: Config;
  ports: RecordingCoordinator;
}

export interface HarnessOptions {
  cliPath?: string;
  idePath?: string;
  projectRoots?: string[];
  runner?: FakeProcessRunner;
  configOverrides?: Record<string, unknown>;
  enumerator?: SerialPortEnumerator;
  cacheDir?: string;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const runner = options.runner ?? baseRunner();
  const config = ConfigSchema.parse({
    projectRoots: options.projectRoots ?? [],
    ...(options.configOverrides ?? {}),
  });
  const logger = silentLogger();
  const env: Record<string, string> = { PATH: '' };
  // An override that is set but missing stops the search, which keeps a test
  // from finding the real STM32CubeProgrammer installed on the machine.
  env.STM32_PROGRAMMER_CLI_PATH = options.cliPath ?? path.join(os.tmpdir(), 'no-such-cli.exe');
  env.STM32CUBEIDE_PATH = options.idePath ?? path.join(os.tmpdir(), 'no-such-ide.exe');
  const osInfo = buildOsInfo(HOST, { env });
  const ports = new RecordingCoordinator();

  const ctx: AdapterContext = {
    os: osInfo,
    config,
    logger,
    runner,
    locator: new ToolchainLocator({ os: osInfo, runner, logger }),
    enumerator: options.enumerator ?? new FakeEnumerator(),
    serial: unusedSerialManager(),
    ports,
    cacheDir: options.cacheDir ?? path.join(os.tmpdir(), 'embedded-mcp-stm32-test-cache'),
  };

  const fake = createFakeServer();
  const reg = createRegistrar({
    server: fake.server,
    config,
    logger,
    allowedPrefixes: [...stm32Adapter.toolPrefixes],
  });
  stm32Adapter.registerTools(reg, ctx);
  return { tools: fake.tools, runner, ctx, config, ports };
}

export interface Envelope {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    hint?: string;
    details?: Record<string, unknown>;
    remediation?: string[];
  };
}

/**
 * Real runs need a probe named, so most tests name the fixture's one here. A test
 * about choosing the probe passes `probe: undefined`, which stays as it is.
 */
function withNamedProbe(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === 'stm32_list_probes' || name === 'stm32_build') return args;
  if ('probe' in args || 'port' in args || args.dryRun === true) return args;
  return { ...args, probe: NUCLEO_SN };
}

export async function call(
  harness: Harness,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ envelope: Envelope; summary: string }> {
  const found = harness.tools.get(name);
  if (!found) throw new Error(`${name} was not registered`);
  const result = await found.call(withNamedProbe(name, args));
  return {
    envelope: result.structuredContent as unknown as Envelope,
    summary: result.content[0]?.text ?? '',
  };
}

/** Argument vectors of the CLI calls that start with `prefix`, discovery excluded. */
export function cliCalls(harness: Harness, ...prefix: string[]): string[][] {
  return harness.runner.calls
    .filter((c) => c.command.includes('STM32_Programmer_CLI'))
    .map((c) => c.args)
    .filter((args) => prefix.every((p, i) => args[i] === p));
}

const notUsed = (method: string) => (): never => {
  throw new Error(`this test did not expect serial.${method}`);
};

/** `serial.list` answers empty: only the suspended-session report reads it. */
function unusedSerialManager(): SerialSessionManager {
  return {
    open: notUsed('open'),
    read: notUsed('read'),
    prepareWrite: notUsed('prepareWrite'),
    write: notUsed('write'),
    setSignals: notUsed('setSignals'),
    close: notUsed('close'),
    list: () => [],
    findByPortKey: notUsed('findByPortKey'),
    suspend: notUsed('suspend'),
    resume: notUsed('resume'),
    closeAll: notUsed('closeAll'),
  };
}
