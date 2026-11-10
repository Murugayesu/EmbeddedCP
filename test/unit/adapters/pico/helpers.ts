/**
 * Wiring for the Pico adapter tests.
 *
 * Real boards sit on the machines these tests run on, so the harness makes touching
 * one impossible rather than merely unlikely. Every filesystem call the code under
 * test can make goes through a guard that throws on any path outside the test's own
 * temp directory, so the drive-letter sweep sees nothing on a real drive and a
 * misdirected write fails the test instead of reaching hardware. Subprocesses go to
 * `FakeProcessRunner`, which spawns nothing, and serial traffic to
 * `FakeSerialBackend`. The enumerator is a fake that never loads `serialport`.
 *
 * Inside the temp directory the filesystem is real, so a flash really is copied by
 * the shipped code path into a folder laid out like a bootloader's drive.
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CopyFs, CopyWriter } from '../../../../src/adapters/pico/copy.js';
import { realCopyFs } from '../../../../src/adapters/pico/copy.js';
import { registerPicoTools } from '../../../../src/adapters/pico/index.js';
import type { PicoPlatform } from '../../../../src/adapters/pico/runtime.js';
import type { VolumeFs } from '../../../../src/adapters/pico/volumes.js';
import { realVolumeFs } from '../../../../src/adapters/pico/volumes.js';
import type { AdapterContext } from '../../../../src/adapters/types.js';
import type { Config } from '../../../../src/core/config/schema.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import type { PlatformId } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortCoordinator } from '../../../../src/core/ports/coordinator.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import type { PortEntry } from '../../../../src/core/serial/enumerator.js';
import { SerialPortEnumerator } from '../../../../src/core/serial/enumerator.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { createRegistrar } from '../../../../src/mcp/registrar.js';
import type { CapturedTool } from '../../../helpers/fake-mcp-server.js';
import { createFakeServer } from '../../../helpers/fake-mcp-server.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';

export const HOST: PlatformId =
  process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';

const FIXTURES = new URL('../../../fixtures/', import.meta.url);

export function uf2Fixture(name: string): Buffer {
  return readFileSync(new URL(`uf2/real/${name}`, FIXTURES));
}

export function infoFixture(name: string): string {
  return readFileSync(new URL(`uf2/info/${name}`, FIXTURES), 'utf8');
}

export function picotoolFixture(name: string): string {
  return readFileSync(new URL(`picotool/source-2.3.x/any/${name}`, FIXTURES), 'utf8');
}

export function fixturePath(relative: string): string {
  return fileURLToPath(new URL(relative, FIXTURES));
}

export const FAM = {
  RP2040: 0xe48bff56,
  ABSOLUTE: 0xe48bff57,
  ARM_S: 0xe48bff59,
  RISCV: 0xe48bff5a,
  NRF52840: 0xada52840,
  SAMD21: 0x68ed2b88,
  SAMD51: 0x55114460,
};

export interface BlockSpec {
  family?: number;
  blockNo: number;
  total: number;
  address?: number;
  payload?: number;
  flags?: number;
  /** Writes the RP2350-E10 ignore tag straight after the payload. */
  ignore?: boolean;
  badMagic?: boolean;
}

const FLAG_FAMILY = 0x2000;
const FLAG_EXTENSION = 0x8000;

export function block(spec: BlockSpec): Buffer {
  const b = Buffer.alloc(512);
  const payload = spec.payload ?? 256;
  let flags = spec.flags ?? (spec.family === undefined ? 0 : FLAG_FAMILY);
  if (spec.ignore) flags |= FLAG_EXTENSION;
  b.writeUInt32LE(spec.badMagic ? 0xdeadbeef : 0x0a324655, 0);
  b.writeUInt32LE(0x9e5d5157, 4);
  b.writeUInt32LE(flags >>> 0, 8);
  b.writeUInt32LE(spec.address ?? 0x10000000 + spec.blockNo * 256, 12);
  b.writeUInt32LE(payload, 16);
  b.writeUInt32LE(spec.blockNo, 20);
  b.writeUInt32LE(spec.total, 24);
  b.writeUInt32LE((spec.family ?? 0) >>> 0, 28);
  if (spec.ignore) b.writeUInt32LE(0x9957e304, 32 + payload);
  b.writeUInt32LE(0x0ab16f30, 508);
  return b;
}

/** A complete single-family image. */
export function image(family: number, count = 4): Buffer {
  return Buffer.concat(
    Array.from({ length: count }, (_, blockNo) => block({ family, blockNo, total: count })),
  );
}

/** The layout every real RP2350 download has: a skipped block, then the image. */
export function rp2350Image(family = FAM.ARM_S, count = 4): Buffer {
  return Buffer.concat([
    block({ family: FAM.ABSOLUTE, blockNo: 0, total: 2, address: 0x10ffff00, ignore: true }),
    image(family, count),
  ]);
}

/** The layout of the universal blink.uf2: RP2040's last block held back to the end. */
export function universalImage(): Buffer {
  const rp2040 = (n: number) => block({ family: FAM.RP2040, blockNo: n, total: 4 });
  return Buffer.concat([rp2040(0), rp2040(1), rp2040(2), image(FAM.ABSOLUTE, 3), rp2040(3)]);
}

export const RP2040_INFO = 'UF2 Bootloader v3.0\nModel: Raspberry Pi RP2\nBoard-ID: RPI-RP2\n';
export const RP2350_INFO = 'UF2 Bootloader v1.1\nModel: Raspberry Pi RP2350\nBoard-ID: RP2350\n';
export const NRF_INFO =
  'UF2 Bootloader 0.9.2\nModel: Adafruit Feather nRF52840 Express\nBoard-ID: nRF52840-Feather-revD\n';

export async function tempDir(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

/** A stub the locator accepts. FakeProcessRunner means it is never executed. */
export async function stubPicotool(dir: string): Promise<string> {
  const file = path.join(dir, HOST === 'win32' ? 'picotool.exe' : 'picotool');
  await fs.writeFile(file, '#!/bin/sh\nexit 0\n');
  await fs.chmod(file, 0o755);
  return file;
}

function assertInside(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw Object.assign(new Error(`test refused to touch ${target}`), { code: 'ENOENT' });
  }
}

/** Real inside `root`; everything else reads as absent, and a real drive is never asked. */
export function guardedVolumeFs(root: string): VolumeFs {
  return {
    access: async (p) => {
      assertInside(root, p);
      await realVolumeFs.access(p);
    },
    readText: async (p, max) => {
      assertInside(root, p);
      return realVolumeFs.readText(p, max);
    },
    readdir: async (p) => {
      assertInside(root, p);
      return realVolumeFs.readdir(p);
    },
  };
}

export interface CopyHooks {
  /** Runs when the writer is flushed, like a board acting on its last block. */
  onSync?: () => Promise<void>;
  syncError?: NodeJS.ErrnoException;
  closeError?: NodeJS.ErrnoException;
  /** Fails the write that would pass this many bytes. */
  failWriteAfter?: { bytes: number; error: NodeJS.ErrnoException };
}

export const errno = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: i/o failure`), { code });

/** The real copy, with failures injected where real hardware produces them. */
export function hookedCopyFs(root: string, hooks: CopyHooks = {}): CopyFs {
  return {
    openRead: realCopyFs.openRead,
    async openWrite(p) {
      assertInside(root, p);
      const inner = await realCopyFs.openWrite(p);
      let written = 0;
      const writer: CopyWriter = {
        async write(buffer, offset, length) {
          const limit = hooks.failWriteAfter;
          if (limit && written + length > limit.bytes) {
            const room = limit.bytes - written;
            if (room <= 0) throw limit.error;
            const result = await inner.write(buffer, offset, room);
            written += result.bytesWritten;
            return result;
          }
          const result = await inner.write(buffer, offset, length);
          written += result.bytesWritten;
          return result;
        },
        async sync() {
          await inner.sync();
          await hooks.onSync?.();
          if (hooks.syncError) throw hooks.syncError;
        },
        async close() {
          await inner.close().catch(() => undefined);
          if (hooks.closeError) throw hooks.closeError;
        },
      };
      return writer;
    },
  };
}

/** Serial enumeration without the native binding or PowerShell. */
export class FakeEnumerator extends SerialPortEnumerator {
  constructor(public ports: PortEntry[] = []) {
    super(silentLogger(), { probe: null });
  }

  override async list(): Promise<PortEntry[]> {
    return this.ports;
  }

  override async devicesWithoutPorts() {
    return [];
  }
}

export function rpPort(
  port: string,
  productId = '000a',
  serialNumber = 'E660C0D1C7A1B22A',
): PortEntry {
  return {
    path: port,
    key: port.toLowerCase(),
    friendlyName: 'RP2040 USB serial by Raspberry Pi',
    vendorId: '2e8a',
    productId,
    serialNumber,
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
  platform: PicoPlatform;
  enumerator: FakeEnumerator;
  sessions: SerialSessionManager;
  backend: FakeSerialBackend;
  coordinator: PortCoordinator;
  /** Everything the sleep seam was asked to wait through. */
  clock: { now: number; slept: number };
}

export interface HarnessOptions {
  /** The temp directory the guard allows. */
  root: string;
  /** Folders to present as mounted drives. */
  mounts?: string[];
  projectRoots?: string[];
  picotoolPath?: string;
  runner?: FakeProcessRunner;
  copy?: CopyHooks;
  ports?: PortEntry[];
  /** Runs on each simulated wait, which is how a board changes state over time. */
  onSleep?: () => Promise<void>;
}

export function createHarness(options: HarnessOptions): Harness {
  const runner = options.runner ?? new FakeProcessRunner();
  const config = ConfigSchema.parse({ projectRoots: options.projectRoots ?? [options.root] });
  const logger = silentLogger();
  const env: Record<string, string> = {
    PATH: '',
    // An override that is set but missing stops the search, which keeps a test
    // from finding a real picotool installed on the machine.
    PICOTOOL_PATH: options.picotoolPath ?? path.join(options.root, 'no-such-picotool.exe'),
  };
  const osInfo = buildOsInfo(HOST, { env });
  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({
    config,
    logger,
    backends: [backend],
    sleep: async () => {},
  });
  const coordinator = new PortCoordinator({ logger, os: osInfo, sessions });
  const enumerator = new FakeEnumerator(options.ports ?? []);

  const ctx: AdapterContext = {
    os: osInfo,
    config,
    logger,
    runner,
    locator: new ToolchainLocator({ os: osInfo, runner, logger }),
    enumerator,
    serial: sessions,
    ports: coordinator,
    cacheDir: path.join(options.root, 'cache'),
  };

  const clock = { now: 1_000_000, slept: 0 };
  const platform: PicoPlatform = {
    volumeFs: guardedVolumeFs(options.root),
    copyFs: hookedCopyFs(options.root, options.copy ?? {}),
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
      clock.slept += ms;
      await options.onSleep?.();
    },
    extraRoots: options.mounts ?? [],
    // The mounts are temporary folders on the host's own disk. On a Windows host that disk
    // is NTFS, and the scanner accepts only FAT, so this stands in for a board's drive.
    volumeFileSystem: async () => 'FAT',
  };

  const fake = createFakeServer();
  const reg = createRegistrar({ server: fake.server, config, logger, allowedPrefixes: ['pico_'] });
  registerPicoTools(reg, ctx, platform);
  return {
    tools: fake.tools,
    runner,
    ctx,
    config,
    platform,
    enumerator,
    sessions,
    backend,
    coordinator,
    clock,
  };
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

/** A folder laid out like a bootloader's drive. */
export async function fakeVolume(root: string, name: string, info: string): Promise<string> {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'INFO_UF2.TXT'), info);
  return dir;
}

/** What a reboot does to a drive: it goes away. */
export async function pullVolume(dir: string): Promise<void> {
  await fs.rm(path.join(dir, 'INFO_UF2.TXT'), { force: true });
}

export async function writeFirmware(root: string, name: string, data: Buffer): Promise<string> {
  const file = path.join(root, name);
  await fs.writeFile(file, data);
  return file;
}

export function picotoolCalls(harness: Harness, command: string): string[][] {
  return harness.runner.calls
    .filter((c) => c.command.includes('picotool') && c.args[0] === command)
    .map((c) => c.args);
}
