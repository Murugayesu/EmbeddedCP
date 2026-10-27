/**
 * Wiring for the `arduino_chip_info` tests.
 *
 * The shipped code runs end to end: a real registrar over a fake MCP server,
 * the real `ToolchainLocator` accepting stub executables on disk, the real
 * `ArduinoRuntime`, and real temp directories for the avrdude working
 * directory. Only the subprocess is replaced, plus a port coordinator that
 * records leases. The fake runner writes the flash image into avrdude's
 * working directory, as avrdude would.
 *
 * The OS is the host's, so on Windows the stubs carry `.exe` and the paths are
 * win32 paths with a space in them, as on the capture machine.
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BuildLedger } from '../../../../src/adapters/arduino/build-guard.js';
import { ArduinoRuntime } from '../../../../src/adapters/arduino/locate.js';
import { registerChipInfoTool } from '../../../../src/adapters/arduino/tools/chip-info.js';
import type { ArduinoToolDeps } from '../../../../src/adapters/arduino/tools/deps.js';
import type { AdapterContext } from '../../../../src/adapters/types.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import type { PlatformId } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type { Lease, PortCoordinator, PortPurpose } from '../../../../src/core/ports/types.js';
import type { SerialSessionManager } from '../../../../src/core/serial/types.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { createRegistrar } from '../../../../src/mcp/registrar.js';
import type { CapturedTool } from '../../../helpers/fake-mcp-server.js';
import { createFakeServer } from '../../../helpers/fake-mcp-server.js';
import type { FakeReply } from '../../../helpers/fake-runner.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { fixture, tempDir } from './helpers.js';

const AVRDUDE_FIXTURES = new URL(
  '../../../../fixtures/avrdude/6.3.0-arduino17/win32/',
  import.meta.url,
);

export function avrdudeFixture(name: string): string {
  return readFileSync(new URL(name, AVRDUDE_FIXTURES), 'utf8');
}

export const hostPlatform: PlatformId =
  process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
const exe = hostPlatform === 'win32' ? '.exe' : '';

export interface ChipWorld {
  root: string;
  cli: string;
  avrdudeDir: string;
  avrdude: string;
  config: string;
  platform: string;
}

/** Lays out stubs where a board-details reply will point: `<root>/Arduino 15/...`. */
export async function createChipWorld(): Promise<ChipWorld> {
  const root = await tempDir('embedded-mcp-chip-');
  const base = path.join(root, 'Arduino 15');
  const avrdudeDir = path.join(base, 'tools', 'avrdude', '6.3.0-arduino17');
  const platform = path.join(base, 'hardware', 'avr', '1.8.6');
  const world: ChipWorld = {
    root,
    cli: path.join(root, `arduino-cli${exe}`),
    avrdudeDir,
    avrdude: path.join(avrdudeDir, 'bin', `avrdude${exe}`),
    config: path.join(avrdudeDir, 'etc', 'avrdude.conf'),
    platform,
  };
  await fs.mkdir(path.dirname(world.avrdude), { recursive: true });
  await fs.mkdir(path.dirname(world.config), { recursive: true });
  await fs.mkdir(path.join(platform, 'bootloaders', 'optiboot'), { recursive: true });
  for (const stub of [world.cli, world.avrdude]) {
    await fs.writeFile(stub, '#!/bin/sh\nexit 0\n');
    await fs.chmod(stub, 0o755);
  }
  await fs.writeFile(world.config, '# avrdude.conf stand-in\n');
  await fs.writeFile(
    path.join(platform, 'bootloaders', 'optiboot', 'optiboot_atmega328.hex'),
    avrdudeFixture('optiboot_atmega328.hex'),
  );
  return world;
}

/**
 * A recorded `board details --show-properties` reply with the install paths
 * moved into the world, exactly the two keys the tool reads paths from.
 */
export function boardDetailsFor(world: ChipWorld, name: string): string {
  const raw = JSON.parse(avrdudeFixture(name)) as { build_properties: string[] };
  raw.build_properties = raw.build_properties.map((entry) => {
    if (entry.startsWith('tools.avrdude.path=')) return `tools.avrdude.path=${world.avrdudeDir}`;
    if (entry.startsWith('runtime.platform.path=')) {
      return `runtime.platform.path=${world.platform}`;
    }
    return entry;
  });
  return JSON.stringify(raw);
}

export interface LeaseRecord {
  port: string;
  purpose: PortPurpose;
  suspendSessions?: boolean;
  released: boolean;
}

export function recordingCoordinator(
  suspended: string[] = [],
): PortCoordinator & { leases: LeaseRecord[]; events: string[] } {
  const leases: LeaseRecord[] = [];
  const events: string[] = [];
  return {
    leases,
    events,
    acquire: async (port, purpose, options): Promise<Lease> => {
      const record: LeaseRecord = {
        port,
        purpose,
        released: false,
        ...(options?.suspendSessions !== undefined
          ? { suspendSessions: options.suspendSessions }
          : {}),
      };
      leases.push(record);
      events.push(`acquire:${purpose}`);
      return {
        key: port.toLowerCase(),
        purpose,
        suspendedSessions: suspended,
        release: async () => {
          record.released = true;
          events.push('release');
        },
      };
    },
    withPort: async () => {
      throw new Error('arduino_chip_info must take its lease through acquire');
    },
    status: () => [],
    releaseAll: async () => {},
  };
}

export interface ChipHarness {
  tools: Map<string, CapturedTool>;
  runner: FakeProcessRunner;
  ports: ReturnType<typeof recordingCoordinator>;
  ctx: AdapterContext;
  /** Working directories avrdude was started in, to check they are cleaned up. */
  workDirs: string[];
  /** Calls to the avrdude stub other than its version probe. */
  avrdudeCalls(): string[][];
}

export interface ChipHarnessOptions {
  boardDetails?: FakeReply;
  avrdude?: FakeReply;
  /** Written to `flash.hex` in avrdude's working directory before it "exits". */
  flashHex?: string;
  boardList?: string;
  suspended?: string[];
  sessions?: Array<{ sessionId: string; state: string }>;
}

export function createChipHarness(world: ChipWorld, options: ChipHarnessOptions = {}): ChipHarness {
  const runner = new FakeProcessRunner()
    .on(world.cli, ['version'])
    .reply({ stdout: fixture('version.json') })
    .on(world.cli, ['config', 'dump'])
    .reply({ stdout: fixture('config-dump.json') })
    .on(world.cli, ['board', 'details'])
    .reply(
      options.boardDetails ?? {
        stdout: boardDetailsFor(world, 'arduino-cli-board-details-uno.json'),
      },
    )
    .on(world.cli, ['board', 'list'])
    .reply({ stdout: options.boardList ?? fixture('board-list-no-board.json') })
    .on(world.avrdude, ['-?'])
    .reply({ stderr: avrdudeFixture('usage.stderr.txt') })
    .on(world.avrdude)
    .reply(options.avrdude ?? { stderr: avrdudeFixture('read-flash-uno.synthetic.stderr.txt') });

  const workDirs: string[] = [];
  const run = runner.run.bind(runner);
  runner.run = async (cmd, args, runOptions) => {
    if (cmd === world.avrdude && args[0] !== '-?' && runOptions?.cwd) {
      workDirs.push(runOptions.cwd);
      if (options.flashHex !== undefined && args.some((a) => a.startsWith('-Uflash:r:'))) {
        await fs.writeFile(path.join(runOptions.cwd, 'flash.hex'), options.flashHex);
      }
    }
    return run(cmd, args, runOptions);
  };

  const config = ConfigSchema.parse({});
  const logger = silentLogger();
  const osInfo = buildOsInfo(hostPlatform, { env: { ARDUINO_CLI_PATH: world.cli, PATH: '' } });
  const ports = recordingCoordinator(options.suspended ?? []);
  const sessions = options.sessions ?? [];
  const ctx: AdapterContext = {
    os: osInfo,
    config,
    logger,
    runner,
    locator: new ToolchainLocator({ os: osInfo, runner, logger }),
    enumerator: {} as AdapterContext['enumerator'],
    serial: { list: () => sessions } as unknown as SerialSessionManager,
    ports,
    cacheDir: path.join(world.root, 'cache'),
  };
  const deps: ArduinoToolDeps = {
    ctx,
    runtime: new ArduinoRuntime(ctx),
    builds: new BuildLedger(hostPlatform !== 'linux'),
  };
  const fake = createFakeServer();
  const reg = createRegistrar({
    server: fake.server,
    config,
    logger,
    allowedPrefixes: ['arduino_'],
  });
  registerChipInfoTool(reg, deps);

  return {
    tools: fake.tools,
    runner,
    ports,
    ctx,
    workDirs,
    avrdudeCalls: () =>
      runner.calls
        .filter((c) => c.command === world.avrdude && c.args[0] !== '-?')
        .map((c) => c.args),
  };
}

export interface ChipEnvelope {
  ok: boolean;
  data?: Record<string, unknown> & {
    signature?: Record<string, unknown>;
    flash?: {
      bootloader: Record<string, unknown>;
      application: Record<string, unknown>;
      optibootWord: Record<string, unknown>;
    };
  };
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    remediation?: string[];
  };
}

export async function callChipInfo(
  h: ChipHarness,
  args: Record<string, unknown>,
): Promise<{ envelope: ChipEnvelope; summary: string }> {
  const found = h.tools.get('arduino_chip_info');
  if (!found) throw new Error('arduino_chip_info was not registered');
  const result = await found.call(args);
  return {
    envelope: result.structuredContent as unknown as ChipEnvelope,
    summary: result.content[0]?.text ?? '',
  };
}

/**
 * Writes `bytes` as avrdude does for `-Uflash:r:file:i`: only up to the last
 * non-0xFF byte (avr_mem_hiaddr, rounded to a word), 32-byte records, and an
 * extended linear address record at each 64 KiB boundary.
 */
export function toIntelHex(bytes: Uint8Array): string {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0xff) end--;
  if (end % 2 === 1) end++;
  const lines: string[] = [];
  let upper = -1;
  for (let address = 0; address < end; address += 32) {
    const hi = address >> 16;
    if (hi !== upper) {
      upper = hi;
      lines.push(record(0, 0x04, [(hi >> 8) & 0xff, hi & 0xff]));
    }
    const chunk = [...bytes.subarray(address, Math.min(address + 32, end))];
    lines.push(record(address & 0xffff, 0x00, chunk));
  }
  lines.push(':00000001FF');
  return `${lines.join('\n')}\n`;
}

export function record(offset: number, type: number, data: number[]): string {
  const body = [data.length, (offset >> 8) & 0xff, offset & 0xff, type, ...data];
  const sum = (0x100 - (body.reduce((a, b) => a + b, 0) & 0xff)) & 0xff;
  return `:${[...body, sum].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('')}`;
}
