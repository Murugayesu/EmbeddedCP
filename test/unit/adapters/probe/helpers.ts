/**
 * Wiring for the probe adapter tests: the shipped registrar and locator over a
 * fake runner, with stub executables named through the override variables.
 * Nothing here can reach hardware; no real probe-rs or OpenOCD is ever started.
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { probeAdapter } from '../../../../src/adapters/probe/index.js';
import type { AdapterContext } from '../../../../src/adapters/types.js';
import type { Config } from '../../../../src/core/config/schema.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type { SerialPortEnumerator } from '../../../../src/core/serial/enumerator.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { createRegistrar } from '../../../../src/mcp/registrar.js';
import type { CapturedTool } from '../../../helpers/fake-mcp-server.js';
import { createFakeServer } from '../../../helpers/fake-mcp-server.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import type { Envelope } from '../stm32/helpers.js';
import { FakeEnumerator, HOST, RecordingCoordinator } from '../stm32/helpers.js';

export {
  FakeEnumerator,
  HOST,
  RecordingCoordinator,
  stubBinary,
  tempDir,
} from '../stm32/helpers.js';

const FIXTURES = new URL('../../../fixtures/', import.meta.url);

export function probeRsFixture(name: string): string {
  return readFileSync(new URL(`probe-rs/source-2026-10/any/${name}`, FIXTURES), 'utf8');
}

export function espOpenocdFixture(name: string): string {
  return readFileSync(new URL(`openocd/v0.12.0-esp32-20260424/win32/${name}`, FIXTURES), 'utf8');
}

export function stOpenocdFixture(name: string): string {
  return readFileSync(new URL(`openocd/st-0.12.0-dev-00623/win32/${name}`, FIXTURES), 'utf8');
}

/** An obviously synthetic 24-hex serial, not any real ST-Link's; the probe-rs fixtures use it too. */
export const STLINK_SN = '0123456789ABCDEF01234567';
export const STLINK_SELECTOR = `0483:374b:${STLINK_SN}`;

/** Answers discovery and the listing; tests script the rest. */
export function baseRunner(listing = probeRsFixture('list-one-stlink.synthetic.txt')) {
  return new FakeProcessRunner()
    .on('probe-rs', ['--version'])
    .reply({ stdout: probeRsFixture('version.synthetic.txt') })
    .on('probe-rs', ['list'])
    .reply({ stdout: listing })
    .on('openocd', ['--version'])
    .reply({ code: 0, stderr: espOpenocdFixture('version.stderr.txt') });
}

export interface Harness {
  tools: Map<string, CapturedTool>;
  runner: FakeProcessRunner;
  ctx: AdapterContext;
  config: Config;
  ports: RecordingCoordinator;
}

export interface HarnessOptions {
  probeRsPath?: string;
  openocdPath?: string;
  projectRoots?: string[];
  runner?: FakeProcessRunner;
  enumerator?: SerialPortEnumerator;
  env?: Record<string, string>;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const runner = options.runner ?? baseRunner();
  const config = ConfigSchema.parse({ projectRoots: options.projectRoots ?? [] });
  const logger = silentLogger();
  // An override that is set but missing stops the search, which keeps a test from
  // finding a real toolchain installed on the machine.
  const env: Record<string, string> = {
    PATH: '',
    PROBE_RS_PATH: options.probeRsPath ?? path.join(os.tmpdir(), 'no-such-probe-rs.exe'),
    OPENOCD_PATH: options.openocdPath ?? path.join(os.tmpdir(), 'no-such-openocd.exe'),
    ...(options.env ?? {}),
  };
  const osInfo = buildOsInfo(HOST, { env, tmpDir: os.tmpdir() });
  const ports = new RecordingCoordinator();
  const ctx: AdapterContext = {
    os: osInfo,
    config,
    logger,
    runner,
    locator: new ToolchainLocator({ os: osInfo, runner, logger }),
    enumerator: options.enumerator ?? new FakeEnumerator(),
    serial: { list: () => [] } as unknown as AdapterContext['serial'],
    ports,
    cacheDir: path.join(os.tmpdir(), 'embedded-mcp-probe-test-cache'),
  };
  const fake = createFakeServer();
  const reg = createRegistrar({
    server: fake.server,
    config,
    logger,
    allowedPrefixes: [...probeAdapter.toolPrefixes],
  });
  probeAdapter.registerTools(reg, ctx);
  return { tools: fake.tools, runner, ctx, config, ports };
}

/**
 * Real runs need a probe named, so most tests name the fixture's one here. A test
 * about choosing the probe passes `probe: undefined`, which stays as it is.
 */
function withNamedProbe(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === 'probe_list') return args;
  if ('probe' in args || args.dryRun === true) return args;
  return { ...args, probe: STLINK_SELECTOR };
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

/** Calls of one tool, without the version probe discovery makes. */
export function toolCalls(harness: Harness, tool: string): string[][] {
  return harness.runner.calls
    .filter((c) => c.command.includes(tool) && !c.args.includes('--version'))
    .map((c) => c.args);
}

/** A stub OpenOCD laid out as a real install: `bin/` beside `share/openocd/scripts`. */
export async function openocdInstall(root: string, targets: string[]): Promise<string> {
  const scripts = path.join(root, 'share', 'openocd', 'scripts');
  for (const relative of targets) {
    await fs.mkdir(path.dirname(path.join(scripts, relative)), { recursive: true });
    await fs.writeFile(path.join(scripts, relative), '');
  }
  await fs.mkdir(path.join(root, 'bin'), { recursive: true });
  const file = path.join(root, 'bin', HOST === 'win32' ? 'openocd.exe' : 'openocd');
  await fs.writeFile(file, '#!/bin/sh\nexit 0\n');
  await fs.chmod(file, 0o755);
  return file;
}
