/**
 * Wiring for the MicroPython adapter tests.
 *
 * A real registrar and real locator around a fake process runner, so the shipped
 * code runs and nothing can start a real mpremote: real boards may be attached to
 * the machine running these tests, and bare mpremote auto-connects to them. Drives
 * are faked for the same reason, so a test never reads the host's real volumes.
 */

import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DriveIo, DriveOptions } from '../../../../src/adapters/micropython/drive.js';
import { registerMicropythonTools } from '../../../../src/adapters/micropython/index.js';
import type { AdapterContext } from '../../../../src/adapters/types.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type { PortEntry, SerialPortEnumerator } from '../../../../src/core/serial/enumerator.js';
import type { SerialSessionManager } from '../../../../src/core/serial/types.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { createRegistrar } from '../../../../src/mcp/registrar.js';
import type { CapturedTool } from '../../../helpers/fake-mcp-server.js';
import { createFakeServer } from '../../../helpers/fake-mcp-server.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { FakeEnumerator, HOST, RecordingCoordinator } from '../stm32/helpers.js';

export { HOST, stubBinary, tempDir } from '../stm32/helpers.js';

const FIXTURES = new URL('../../../fixtures/mpremote/1.29.0/win32/', import.meta.url);

export function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES), 'utf8');
}

export function boardPort(port: string): PortEntry {
  return {
    path: port,
    key: port.toLowerCase(),
    friendlyName: 'USB Serial Device',
    vendorId: '2e8a',
    productId: '0005',
    likelyBoard: true,
    driver: { status: 'ok' },
    source: ['serialport'],
  };
}

const refuse = () => Promise.reject(new Error('no such file'));

/** A machine with no CircuitPython drive, answering at once. */
export const NO_DRIVES: DriveOptions = {
  io: {
    readFile: refuse,
    stat: refuse,
    readdir: refuse,
    mkdir: refuse,
    copyFile: refuse,
    flush: refuse,
    isSymlink: async () => false,
  },
  probeTimeoutMs: 50,
  copyTimeoutMs: 50,
};

export function driveOptions(io: Partial<DriveIo>, timeoutMs = 50): DriveOptions {
  return { io: { ...NO_DRIVES.io, ...io }, probeTimeoutMs: timeoutMs, copyTimeoutMs: timeoutMs };
}

export function baseRunner(): FakeProcessRunner {
  return new FakeProcessRunner()
    .on('mpremote', ['version'])
    .reply({ stdout: fixture('version.stdout.txt') })
    .on('mpremote', ['connect', 'list'])
    .reply({ stdout: '' });
}

export interface Harness {
  tools: Map<string, CapturedTool>;
  runner: FakeProcessRunner;
  ctx: AdapterContext;
  ports: RecordingCoordinator;
}

export interface HarnessOptions {
  cliPath?: string;
  projectRoots?: string[];
  runner?: FakeProcessRunner;
  enumerator?: SerialPortEnumerator;
  drive?: DriveOptions;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const runner = options.runner ?? baseRunner();
  const config = ConfigSchema.parse({ projectRoots: options.projectRoots ?? [] });
  const logger = silentLogger();
  // A set but missing override stops the search, so no test finds a real install.
  const env: Record<string, string> = {
    PATH: '',
    MPREMOTE_PATH: options.cliPath ?? path.join(os.tmpdir(), 'no-such-mpremote.exe'),
  };
  const osInfo = buildOsInfo(HOST, { env });
  const ports = new RecordingCoordinator();
  const ctx: AdapterContext = {
    os: osInfo,
    config,
    logger,
    runner,
    locator: new ToolchainLocator({ os: osInfo, runner, logger }),
    enumerator: options.enumerator ?? new FakeEnumerator(),
    serial: { list: () => [] } as unknown as SerialSessionManager,
    ports,
    cacheDir: path.join(os.tmpdir(), 'emcp-mpy-test-cache'),
  };
  const fake = createFakeServer();
  const reg = createRegistrar({ server: fake.server, config, logger, allowedPrefixes: ['mpy_'] });
  registerMicropythonTools(reg, ctx, options.drive ?? NO_DRIVES);
  return { tools: fake.tools, runner, ctx, ports };
}

export interface Envelope {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    hint?: string;
    remediation?: string[];
    details?: Record<string, unknown>;
  };
}

export async function call(
  harness: Pick<Harness, 'tools'>,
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

/** Every mpremote argv that reached the runner, the version probe excluded. */
export function deviceCalls(harness: Harness): string[][] {
  return harness.runner.calls
    .filter((c) => c.command.includes('mpremote') && c.args[0] !== 'version')
    .map((c) => c.args);
}
