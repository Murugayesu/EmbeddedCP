/**
 * What a board's platform says about reading it: which avrdude and config,
 * which part, protocol and speed, and which stock bootloader it ships with.
 *
 * All of it comes from `arduino-cli board details --show-properties=expanded`,
 * which is the same property set an upload expands its avrdude pattern from,
 * so the read talks to the bootloader exactly the way an upload would. That is
 * what makes the tool board-aware: a Nano with the old bootloader gets 57600
 * baud and ATmegaBOOT, a Mega gets the `wiring` protocol and an 8 KiB boot
 * section, without a table here going stale.
 *
 * Verified on arduino-cli 1.5.1 (fixtures/avrdude/6.3.0-arduino17/win32): the
 * command needs no sketch and no board, exits 0 in about 1.4 s, and puts
 * `key=value` strings in `build_properties`. `compile --show-properties` was the
 * first candidate but refuses to run without a sketch. Two values are left
 * unexpanded even in "expanded" mode because they are tool-local:
 * `tools.avrdude.cmd.path={path}/bin/avrdude` and
 * `tools.avrdude.config.path={path}/etc/avrdude.conf`; `{path}` is
 * `tools.avrdude.path`.
 */

import { EmbeddedError } from '../../../core/errors.js';
import type { OsInfo } from '../../../core/os/platform.js';

export function boardPropertiesArgv(fqbn: string): string[] {
  return ['board', 'details', '--fqbn', fqbn, '--show-properties=expanded', '--json', '--no-color'];
}

/** packager:arch:board, then optional `key=value` options separated by commas. */
const FQBN = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.=,-]+)?$/;

export function assertFqbn(fqbn: string): string {
  const trimmed = fqbn.trim();
  if (FQBN.test(trimmed) && !trimmed.startsWith('-')) return trimmed;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${fqbn}\` is not a fully qualified board name.`, {
    remediation: [
      'Use the form packager:arch:board, e.g. arduino:avr:uno or arduino:avr:nano:cpu=atmega328old.',
    ],
    details: { fqbn },
  });
}

export function parseBuildProperties(json: string): {
  name?: string;
  properties: Map<string, string>;
} {
  let raw: { name?: unknown; build_properties?: unknown };
  try {
    raw = JSON.parse(json) as typeof raw;
  } catch {
    throw new EmbeddedError('TOOL_FAILED', 'arduino-cli did not return JSON for board details.', {
      remediation: ['Run arduino_doctor to check the arduino-cli installation.'],
    });
  }
  const properties = new Map<string, string>();
  if (Array.isArray(raw.build_properties)) {
    for (const entry of raw.build_properties) {
      if (typeof entry !== 'string') continue;
      const eq = entry.indexOf('=');
      if (eq <= 0) continue;
      properties.set(entry.slice(0, eq), entry.slice(eq + 1));
    }
  }
  return { ...(typeof raw.name === 'string' ? { name: raw.name } : {}), properties };
}

export interface AvrReadPlan {
  avrdudePath: string;
  configPath: string;
  mcu: string;
  protocol: string;
  speed: number;
  /** The platform directory, which holds `bootloaders/`. */
  platformPath?: string;
  /** As boards.txt gives it, relative to `<platform>/bootloaders`. */
  bootloaderFile?: string;
  fuses: { low?: string; high?: string; extended?: string; lock?: string };
}

const MCU = /^[a-z0-9]+$/;
const PROTOCOL = /^[a-z0-9_]+$/;

/**
 * Turns the property set into a plan, refusing boards this tool cannot read
 * safely or meaningfully.
 */
export function planFromProperties(
  fqbn: string,
  props: Map<string, string>,
  os: OsInfo,
): AvrReadPlan {
  const tool = props.get('upload.tool') ?? props.get('upload.tool.default');
  if (tool !== 'avrdude') {
    throw unsupported(
      fqbn,
      `it is not programmed with avrdude (upload.tool is ${tool ?? 'not set'})`,
    );
  }
  if (props.get('upload.use_1200bps_touch') === 'true') {
    // A Leonardo or Micro has to be kicked into its bootloader with a 1200-baud
    // touch, after which it re-enumerates on a different port for 8 seconds.
    throw unsupported(
      fqbn,
      'its bootloader is entered with a 1200-baud touch and comes back on another port',
    );
  }

  const mcu = props.get('build.mcu') ?? '';
  const protocol = props.get('upload.protocol') ?? '';
  const speed = Number(props.get('upload.speed'));
  const toolDir = props.get('tools.avrdude.path');
  if (!MCU.test(mcu) || !PROTOCOL.test(protocol) || !Number.isInteger(speed) || speed <= 0) {
    throw unsupported(
      fqbn,
      'its platform does not define build.mcu, upload.protocol and upload.speed',
    );
  }
  if (!toolDir) {
    throw new EmbeddedError(
      'TOOLCHAIN_NOT_FOUND',
      `The platform for ${fqbn} names avrdude but arduino-cli did not report where it is installed.`,
      {
        remediation: [
          'Reinstall the core with arduino_core_install; it installs avrdude alongside it.',
        ],
        details: { fqbn },
      },
    );
  }

  const expand = (key: string, fallback: string) =>
    os.path.normalize((props.get(key) ?? fallback).split('{path}').join(toolDir));
  let avrdudePath = expand('tools.avrdude.cmd.path', '{path}/bin/avrdude');
  if (os.platform === 'win32' && os.path.extname(avrdudePath) === '') avrdudePath += '.exe';

  const plan: AvrReadPlan = {
    avrdudePath,
    configPath: expand('tools.avrdude.config.path', '{path}/etc/avrdude.conf'),
    mcu,
    protocol,
    speed,
    fuses: {},
  };
  const platformPath = props.get('runtime.platform.path');
  if (platformPath) plan.platformPath = platformPath;
  const file = props.get('bootloader.file');
  if (file) plan.bootloaderFile = file;
  const fuse = (key: string) => props.get(key);
  const low = fuse('bootloader.low_fuses');
  const high = fuse('bootloader.high_fuses');
  const extended = fuse('bootloader.extended_fuses');
  const lock = fuse('bootloader.lock_bits');
  if (low) plan.fuses.low = low;
  if (high) plan.fuses.high = high;
  if (extended) plan.fuses.extended = extended;
  if (lock) plan.fuses.lock = lock;
  return plan;
}

function unsupported(fqbn: string, why: string): EmbeddedError {
  return new EmbeddedError(
    'UNSUPPORTED_PROJECT',
    `arduino_chip_info cannot read ${fqbn}: ${why}.`,
    {
      remediation: [
        'This tool reads AVR boards with a serial bootloader: UNO, Nano, Mega, Pro Mini and the like.',
      ],
      details: { fqbn },
    },
  );
}
