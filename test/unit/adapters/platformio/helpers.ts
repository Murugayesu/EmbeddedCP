/**
 * Wiring for the PlatformIO adapter tests.
 *
 * A real registrar over a fake MCP server and a real `ToolchainLocator` pointed at
 * a stub through `PIO_PATH`, so the code under test is the shipped code. Only the
 * subprocess, the serial enumeration and (unless a test swaps in the real one) the
 * port coordinator are replaced.
 *
 * `FakeProcessRunner` is the only runner used here, deliberately: an upload test
 * must not be able to reach a real `pio`, because `pio run -t upload` writes to
 * whatever board it finds.
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { platformioAdapter } from '../../../../src/adapters/platformio/index.js';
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
import type { PortEntry } from '../../../../src/core/serial/enumerator.js';
import { SerialPortEnumerator } from '../../../../src/core/serial/enumerator.js';
import type { SerialSessionManager } from '../../../../src/core/serial/types.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { createRegistrar } from '../../../../src/mcp/registrar.js';
import type { CapturedTool } from '../../../helpers/fake-mcp-server.js';
import { createFakeServer } from '../../../helpers/fake-mcp-server.js';
import type { FakeReply } from '../../../helpers/fake-runner.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';

const FIXTURES = new URL('../../../fixtures/platformio/6.2.0/win32/', import.meta.url);

export function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES), 'utf8');
}

export const HOST: PlatformId =
  process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';

export async function tempDir(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

export async function stubPio(dir: string, platform: PlatformId = HOST): Promise<string> {
  const file = path.join(dir, platform === 'win32' ? 'pio.exe' : 'pio');
  await fs.writeFile(file, '#!/bin/sh\nexit 0\n');
  await fs.chmod(file, 0o755);
  return file;
}

/** A section as `pio project config --json-output` prints it. */
export function envSection(name: string, options: Record<string, unknown>): [string, unknown[]] {
  return [`env:${name}`, Object.entries(options)];
}

export function configJson(...sections: Array<[string, unknown[]]>): string {
  return JSON.stringify(sections);
}

export const UNO_CONFIG = configJson(
  envSection('uno', { platform: 'atmelavr', board: 'uno', framework: ['arduino'] }),
);

export function isUpload(args: string[]): boolean {
  return args[0] === 'run' && args.includes('upload');
}

/** Answers version and config; a test scripts the rest. Later rules lose to earlier ones. */
export function baseRunner(config = UNO_CONFIG): FakeProcessRunner {
  return new FakeProcessRunner()
    .on('pio', ['--version'])
    .reply({ stdout: 'PlatformIO Core, version 6.2.0\n' })
    .on('pio', ['project', 'config'])
    .reply({ stdout: config });
}

/** Scripts build and upload separately, which a leading-argument rule cannot do. */
export function scriptedRunner(
  config: string,
  build: FakeReply,
  upload: FakeReply = { stdout: '' },
) {
  const runner = new FakeProcessRunner();
  const base = baseRunner(config).on('pio', ['project', 'init']).reply({ stdout: '' });
  runner.run = async (cmd, args, options) => {
    if (args[0] !== 'run')
      return base.run(cmd, args, options).then((r) => {
        runner.calls.push({ command: cmd, args: [...args], options: options ?? {} });
        return r;
      });
    runner.calls.push({ command: cmd, args: [...args], options: options ?? {} });
    const reply = isUpload([...args]) ? upload : build;
    if (reply.throws) throw reply.throws;
    return {
      code: reply.code ?? 0,
      signal: null,
      stdout: reply.stdout ?? '',
      stderr: reply.stderr ?? '',
      truncated: false,
      durationMs: 1,
      timedOut: false,
      cancelled: false,
      command: cmd,
      args: [...args],
      display: [cmd, ...args].join(' '),
    };
  };
  return runner;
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

export class FakeEnumerator extends SerialPortEnumerator {
  constructor(private readonly ports: PortEntry[] = []) {
    super(silentLogger(), { probe: null });
  }

  override async list(): Promise<PortEntry[]> {
    return this.ports;
  }
}

export interface Harness {
  tools: Map<string, CapturedTool>;
  runner: FakeProcessRunner;
  ctx: AdapterContext;
  config: Config;
  ports: RecordingCoordinator;
}

export interface HarnessOptions {
  pioPath?: string;
  projectRoots?: string[];
  runner?: FakeProcessRunner;
  configOverrides?: Record<string, unknown>;
  enumerator?: SerialPortEnumerator;
  env?: Record<string, string>;
  /** Exercises another platform's behaviour from any host. */
  platform?: PlatformId;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const runner = options.runner ?? baseRunner();
  const config = ConfigSchema.parse({
    projectRoots: options.projectRoots ?? [],
    ...(options.configOverrides ?? {}),
  });
  const logger = silentLogger();
  // An override that is set but missing stops the search, which keeps a test
  // from finding a real PlatformIO installed on the machine.
  const env: Record<string, string> = {
    PATH: '',
    PIO_PATH: options.pioPath ?? path.join(os.tmpdir(), 'no-such-pio.exe'),
    ...(options.env ?? {}),
  };
  const osInfo = buildOsInfo(options.platform ?? HOST, { env });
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
    cacheDir: path.join(os.tmpdir(), 'embedded-mcp-pio-test-cache'),
  };

  const fake = createFakeServer();
  const reg = createRegistrar({
    server: fake.server,
    config,
    logger,
    allowedPrefixes: [...platformioAdapter.toolPrefixes],
  });
  platformioAdapter.registerTools(reg, ctx);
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
    stderrTail?: string;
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

/** Every `pio run` argument vector the harness saw. */
export function runCalls(harness: Harness): string[][] {
  return harness.runner.calls.map((c) => c.args).filter((a) => a[0] === 'run');
}

export function uploadCalls(harness: Harness): string[][] {
  return runCalls(harness).filter(isUpload);
}

const notUsed = (method: string) => (): never => {
  throw new Error(`this test did not expect serial.${method}`);
};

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
