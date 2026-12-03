/**
 * Deciding what an upload is allowed to write to.
 *
 * **PlatformIO must never choose the device.** Left without `--upload-port`,
 * `pio run -t upload` scans the serial ports and flashes the first one that looks
 * right. That is not a theoretical risk: during development of this adapter it
 * auto-detected a CH340 board on a machine believed to have none attached, and
 * replaced its firmware. A wildcard in `upload_port`, a `mbed` disk scan and a
 * Black Magic port search all reach the same code path, `AutodetectUploadPort`.
 *
 * So an upload needs one of two explicit statements:
 *
 *   - `port`, passed as `--upload-port`. Only the tool argument counts. The
 *     project's own `upload_port` does not: it may be a pattern, and a value
 *     committed months ago can name a different board today.
 *   - A probe protocol on the short list below, stated either by the project's
 *     `upload_protocol` or by the caller's `probe` argument. A board default from
 *     the manifest is not a statement anyone made about this desk.
 *
 * Everything else, including a protocol this file has never heard of, needs a
 * port. The list is what was read in the platform builders, not a list of every
 * debug probe: a missing entry costs a redundant `port`, and a wrong entry costs a
 * chip.
 */

import fs from 'node:fs/promises';
import { EmbeddedError } from '../../core/errors.js';
import type { OsInfo } from '../../core/os/platform.js';
import { assertBoardId, assertPort } from './argv.js';
import type { PioEnvironment, ProjectConfig } from './config.js';
import { coreDirs } from './specs.js';

/**
 * `[R]` Read in the ststm32, raspberrypi 1.20.0 and espressif32 8.0.0 builders:
 * these branches run `$UPLOADCMD` directly and never call `AutodetectUploadPort`.
 * `mbed`, `blackmagic`, `serial`, `hid` and parts of `dfu` do call it. None of this
 * has run: no upload has been executed through this adapter.
 */
export const PROBE_PROTOCOLS: ReadonlySet<string> = new Set([
  'stlink',
  'jlink',
  'jlink-jtag',
  'cmsis-dap',
]);

export interface ProtocolInfo {
  protocol?: string;
  source: 'project' | 'board-manifest' | 'unknown';
  /** Every protocol the board manifest lists; empty when it was not found. */
  available: string[];
}

interface BoardManifest {
  upload?: { protocol?: unknown; protocols?: unknown };
}

/** `platformio/espressif32@6.5.0` and `espressif32` install to the same folder; a URL does not. */
export function platformFolder(platform: string): string | undefined {
  if (platform.includes('://')) return undefined;
  const bare = platform.split('@')[0]?.split('/').pop();
  return bare && /^[\w.-]+$/.test(bare) ? bare : undefined;
}

async function readManifest(file: string): Promise<BoardManifest | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as BoardManifest;
  } catch {
    return undefined;
  }
}

/** A project's `boards/` folder wins over the platform's, as it does in PlatformIO. */
export async function readBoardManifest(
  os: OsInfo,
  options: { project?: string; coreDir?: string; platform?: string; board: string },
): Promise<BoardManifest | undefined> {
  const board = assertBoardId(options.board);
  const file = `${board}.json`;
  const places: string[] = [];
  if (options.project) places.push(os.path.join(options.project, 'boards', file));
  const folder = options.platform ? platformFolder(options.platform) : undefined;
  if (folder) {
    const cores = options.coreDir ? [options.coreDir, ...coreDirs(os)] : coreDirs(os);
    for (const core of cores) places.push(os.path.join(core, 'platforms', folder, 'boards', file));
  }
  for (const place of places) {
    const manifest = await readManifest(place);
    if (manifest) return manifest;
  }
  return undefined;
}

export function manifestProtocols(manifest: BoardManifest | undefined): {
  protocol?: string;
  available: string[];
} {
  const upload = manifest?.upload;
  const protocol = typeof upload?.protocol === 'string' ? upload.protocol : undefined;
  const available = Array.isArray(upload?.protocols) ? upload.protocols.map(String) : [];
  return { ...(protocol ? { protocol } : {}), available };
}

export async function resolveProtocol(
  os: OsInfo,
  env: PioEnvironment,
  config: ProjectConfig,
  project: string,
): Promise<ProtocolInfo> {
  const manifest = env.board
    ? await readBoardManifest(os, {
        project,
        board: env.board,
        ...(config.coreDir ? { coreDir: config.coreDir } : {}),
        ...(env.platform ? { platform: env.platform } : {}),
      })
    : undefined;
  const { protocol, available } = manifestProtocols(manifest);
  if (env.uploadProtocol) {
    return { protocol: env.uploadProtocol, source: 'project', available };
  }
  if (protocol) return { protocol, source: 'board-manifest', available };
  return { source: 'unknown', available };
}

export type UploadTarget =
  | { kind: 'port'; port: string }
  /** `monitorPort` is only suspended; it is not what gets written through. */
  | { kind: 'probe'; protocol: string; monitorPort?: string };

export interface TargetRequest {
  env: PioEnvironment;
  info: ProtocolInfo;
  port?: string | undefined;
  probe?: string | undefined;
}

/** Returns undefined when the request does not yet say what to write to. */
export function decideTarget(request: TargetRequest): UploadTarget | undefined {
  const { info } = request;
  const port = request.port === undefined ? undefined : assertPort(request.port);

  if (request.probe !== undefined) {
    if (!PROBE_PROTOCOLS.has(request.probe)) {
      throw new EmbeddedError(
        'INVALID_ARGUMENT',
        `\`${request.probe}\` is not a probe protocol this server can use without a port.`,
        {
          remediation: [
            `Use one of ${[...PROBE_PROTOCOLS].join(', ')}, or pass \`port\` for a board on a serial port.`,
          ],
          details: { probe: request.probe },
        },
      );
    }
    // There is no CLI flag for this: `upload_protocol` can only come from the
    // project, so a different statement cannot be honoured, only refused.
    if (info.protocol !== undefined && info.protocol !== request.probe) {
      throw new EmbeddedError(
        'INVALID_ARGUMENT',
        `The caller said ${request.probe}, but environment ${request.env.name} uploads with ${info.protocol}.`,
        {
          remediation: [
            `Set \`upload_protocol = ${request.probe}\` in [env:${request.env.name}] if that is the wiring, or pass probe: "${info.protocol}".`,
          ],
          details: { probe: request.probe, protocol: info.protocol, source: info.source },
        },
      );
    }
  }

  if (info.protocol !== undefined && PROBE_PROTOCOLS.has(info.protocol)) {
    const stated = info.source === 'project' || request.probe === info.protocol;
    if (!stated) return undefined;
    return { kind: 'probe', protocol: info.protocol, ...(port ? { monitorPort: port } : {}) };
  }
  return port === undefined ? undefined : { kind: 'port', port };
}

export function targetRequired(
  env: PioEnvironment,
  info: ProtocolInfo,
  ports: string[],
): EmbeddedError {
  const probe = info.protocol !== undefined && PROBE_PROTOCOLS.has(info.protocol);
  const remediation = probe
    ? [
        `Pass probe: "${info.protocol}" to confirm the board is wired to that probe, or set upload_protocol = ${info.protocol} in [env:${env.name}].`,
      ]
    : [
        ports.length > 0
          ? `Pass \`port\` with the one connected to this board. Attached now: ${ports.join(', ')}.`
          : 'Pass `port` with the one connected to this board; port_list shows what is attached.',
        'For a board flashed through a debug probe, set upload_protocol in platformio.ini or pass `probe`.',
      ];
  if (env.uploadPort) {
    remediation.push(
      `The project names ${env.uploadPort} as upload_port. That is not used on its own, because it may be out of date; pass it as \`port\` if it is right.`,
    );
  }
  return new EmbeddedError(
    'PORT_NOT_FOUND',
    `Nothing was uploaded: environment ${env.name} needs an explicit target. This server never lets PlatformIO pick a board by itself.`,
    {
      hint: 'PlatformIO would flash the first board it finds, which may not be the one meant.',
      remediation,
      details: {
        env: env.name,
        ...(info.protocol ? { protocol: info.protocol } : {}),
        protocolSource: info.source,
        attachedPorts: ports,
      },
    },
  );
}
