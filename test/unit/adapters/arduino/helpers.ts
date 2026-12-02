/**
 * Wiring for the Arduino adapter tests.
 *
 * Builds a real registrar over a fake MCP server and a real `ToolchainLocator`
 * pointed at a stub executable, so the code under test is the shipped code: only
 * the subprocess and the transport are replaced. Tool output comes from
 * `test/fixtures/arduino-cli/1.5.1/darwin`, captured from arduino-cli 1.5.1 on macOS,
 * and for uploads from `test/fixtures/arduino-cli/1.5.1/win32`.
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { arduinoAdapter } from '../../../../src/adapters/arduino/index.js';
import type { AdapterContext } from '../../../../src/adapters/types.js';
import type { Config } from '../../../../src/core/config/schema.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortCoordinator } from '../../../../src/core/ports/coordinator.js';
import { SerialPortEnumerator } from '../../../../src/core/serial/enumerator.js';
import type { SerialSessionManager } from '../../../../src/core/serial/types.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { createRegistrar } from '../../../../src/mcp/registrar.js';
import type { CapturedTool } from '../../../helpers/fake-mcp-server.js';
import { createFakeServer } from '../../../helpers/fake-mcp-server.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';

const FIXTURE_DIR = new URL('../../../fixtures/arduino-cli/1.5.1/darwin/', import.meta.url);

export function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURE_DIR), 'utf8');
}

const WIN32_FIXTURE_DIR = new URL('../../../fixtures/arduino-cli/1.5.1/win32/', import.meta.url);

/** Output recorded on Windows 11 for the upload work; provenance is in that directory's README. */
export function win32Fixture(name: string): string {
  return readFileSync(new URL(name, WIN32_FIXTURE_DIR), 'utf8');
}

const CORE_FIXTURE_DIR = new URL('cores/', WIN32_FIXTURE_DIR);

/** A real failing build of a provoking sketch, named `<board>.<kind>`. */
export function coreFailure(name: string): string {
  return readFileSync(new URL(`failures/${name}.json`, CORE_FIXTURE_DIR), 'utf8');
}

/** A real successful Blink build for one board. */
export function coreOk(name: string): string {
  return readFileSync(new URL(`ok/${name}.json`, CORE_FIXTURE_DIR), 'utf8');
}

/** The upload properties a real core reported through `board details`. */
export function coreProps(name: string): string {
  return readFileSync(new URL(`upload-props/${name}.json`, CORE_FIXTURE_DIR), 'utf8');
}

export interface FakeBuildOptions {
  /** What `build.options.json` records; omit the file entirely with `null`. */
  fqbn?: string | null;
  /**
   * Defaults to a second ahead, so it is after any sketch a test copied in beforehand.
   * Plain "now" is not: a Date is whole milliseconds and APFS keeps nanoseconds, so a
   * sketch written in the same millisecond reads as newer than the binary.
   */
  hexTime?: Date;
  /** Defaults to one second before the binary, as a successful compile leaves it. */
  optionsTime?: Date;
  /** Leave the directory without a binary, as a sketch never built. */
  noBinary?: boolean;
}

/**
 * Lays out a build directory the way arduino-cli 1.5.1 leaves one, and returns
 * a successful compile envelope pointing at it. The envelope also answers
 * `compile --show-properties`, which reads the same `builder_result.build_path`.
 */
export async function fakeBuild(
  buildPath: string,
  sketch: string,
  options: FakeBuildOptions = {},
): Promise<string> {
  await fs.rm(buildPath, { recursive: true, force: true });
  await fs.mkdir(buildPath, { recursive: true });
  const name = path.basename(sketch);
  const hexTime = options.hexTime ?? new Date(Date.now() + 1_000);
  if (!options.noBinary) {
    const hex = path.join(buildPath, `${name}.ino.hex`);
    await fs.writeFile(hex, ':100000000C945C000C946E000C946E000C946E00CA\n:00000001FF\n');
    await fs.utimes(hex, hexTime, hexTime);
  }
  if (options.fqbn !== null) {
    const file = path.join(buildPath, 'build.options.json');
    await fs.writeFile(
      file,
      JSON.stringify({ fqbn: options.fqbn ?? 'arduino:avr:uno', sketchLocation: sketch }),
    );
    const optionsTime = options.optionsTime ?? new Date(hexTime.getTime() - 1_000);
    await fs.utimes(file, optionsTime, optionsTime);
  }
  const envelope = JSON.parse(fixture('compile-blink-ok.json')) as {
    builder_result: { build_path: string };
  };
  envelope.builder_result.build_path = buildPath;
  return JSON.stringify(envelope);
}

/** Sets a file's modification time, for putting sources and binaries in a known order. */
export async function touch(file: string, when: Date): Promise<void> {
  await fs.utimes(file, when, when);
}

/** A stub binary the locator will accept, so no cast is needed to run it. */
export async function makeFakeCli(dir: string): Promise<string> {
  const binary = path.join(dir, 'arduino-cli');
  await fs.writeFile(binary, '#!/bin/sh\nexit 0\n');
  await fs.chmod(binary, 0o755);
  return binary;
}

export async function tempDir(prefix: string): Promise<string> {
  // Realpath because macOS resolves /var to /private/var, and the path guard
  // compares resolved paths on both sides.
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

export interface Harness {
  tools: Map<string, CapturedTool>;
  runner: FakeProcessRunner;
  ctx: AdapterContext;
  config: Config;
}

export interface HarnessOptions {
  cliPath: string;
  projectRoots?: string[];
  runner?: FakeProcessRunner;
  configOverrides?: Record<string, unknown>;
}

/** Answers every call discovery makes, so tests only script what they assert on. */
export function baseRunner(): FakeProcessRunner {
  return new FakeProcessRunner()
    .on('arduino-cli', ['version'])
    .reply({ stdout: fixture('version.json') })
    .on('arduino-cli', ['config', 'dump'])
    .reply({ stdout: fixture('config-dump.json') });
}

export function createHarness(options: HarnessOptions): Harness {
  const runner = options.runner ?? baseRunner();
  const config = ConfigSchema.parse({
    projectRoots: options.projectRoots ?? [],
    ...(options.configOverrides ?? {}),
  });
  const logger = silentLogger();
  const osInfo = buildOsInfo('darwin', { env: { ARDUINO_CLI_PATH: options.cliPath, PATH: '' } });

  const ctx: AdapterContext = {
    os: osInfo,
    config,
    logger,
    runner,
    locator: new ToolchainLocator({ os: osInfo, runner, logger }),
    enumerator: new SerialPortEnumerator(logger),
    serial: unusedSerialManager(),
    // Upload takes a real flash lease; with no sessions and no lock files it
    // only provides in-process mutual exclusion, which is all these tests need.
    ports: new PortCoordinator({ logger, os: osInfo }),
    cacheDir: path.join(os.tmpdir(), 'embedded-mcp-test-cache'),
  };

  const fake = createFakeServer();
  const reg = createRegistrar({
    server: fake.server,
    config,
    logger,
    allowedPrefixes: [...arduinoAdapter.toolPrefixes],
  });
  arduinoAdapter.registerTools(reg, ctx);

  return { tools: fake.tools, runner, ctx, config };
}

export function tool(harness: Harness, name: string): CapturedTool {
  const found = harness.tools.get(name);
  if (!found) throw new Error(`${name} was not registered`);
  return found;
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
  const result = await tool(harness, name).call(args);
  return {
    envelope: result.structuredContent as unknown as Envelope,
    summary: result.content[0]?.text ?? '',
  };
}

/** Argument vectors of every call, so a test can skip discovery's own calls. */
export function argsMatching(harness: Harness, ...prefix: string[]): string[][] {
  return harness.runner.calls
    .map((c) => c.args)
    .filter((args) => prefix.every((p, i) => args[i] === p));
}

const notUsed = (method: string) => (): never => {
  throw new Error(`the Arduino adapter must not call ${method}`);
};

/**
 * The adapter contract carries the serial layer, which no Arduino tool reads
 * unless an upload had to suspend a session. This stub makes that explicit
 * instead of silently returning undefined if one ever does.
 */
function unusedSerialManager(): SerialSessionManager {
  return {
    open: notUsed('serial.open'),
    read: notUsed('serial.read'),
    prepareWrite: notUsed('serial.prepareWrite'),
    write: notUsed('serial.write'),
    setSignals: notUsed('serial.setSignals'),
    close: notUsed('serial.close'),
    list: notUsed('serial.list'),
    findByPortKey: notUsed('serial.findByPortKey'),
    suspend: notUsed('serial.suspend'),
    resume: notUsed('serial.resume'),
    closeAll: notUsed('serial.closeAll'),
  };
}
