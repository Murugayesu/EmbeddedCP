/**
 * Deciding which device an upload writes to.
 *
 * The rule, and the reason it lives in one file: a real upload never chooses a
 * port for itself. An upload with no port once found exactly one matching board,
 * took it, and overwrote the firmware of a board the user had not meant to touch.
 * One candidate is not consent: a clone, a second project on the desk, or a board
 * in use all look like the one the caller meant. So:
 *
 * - A real upload needs an explicit `port`, or an explicit `noPort: true` for a
 *   board that has none. Without either it stops before compiling and lists what
 *   it can see, so the caller can choose.
 * - A dry run writes nothing, so it may name the one candidate, marked 'suggested'
 *   and repeated as a question rather than an answer.
 *
 * `board list` is safe to call for this: discovery enumerates ports without
 * opening them. arduino-cli itself decides nothing here, because `--port` is
 * always passed; its own fallbacks are not reachable from this path.
 */

import { isIPv6 } from 'node:net';
import type { Config } from '../../../core/config/schema.js';
import { EmbeddedError } from '../../../core/errors.js';
import { isValidPortName } from '../../../core/os/ports.js';
import type { ToolContext } from '../../../mcp/registrar.js';
import type { ArduinoCli } from '../cli.js';
import type { RecipeEffects, UploadProfile } from '../upload-profile.js';
import { UF2_PORT_ADDRESS, UF2_PORT_PROTOCOL, uploadProfile } from '../upload-profile.js';
import type { DetectedPort } from '../wire.js';
import { callOptions } from './deps.js';

/** `board details --show-properties` took 1.4 s on Windows; it loads every installed platform. */
const PROPERTIES_TIMEOUT_MS = 60_000;
/** The ids discovery reports: serial, network, dfu, teensy, uf2conv. */
const PROTOCOL = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** IPv4 addresses match this too. Labels start with a letter or digit, so never a flag. */
const HOSTNAME =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
/** Without a `%zone`, which `isIPv6` would accept with anything in it. */
const IPV6_CHARS = /^[0-9A-Fa-f:]+$/;
/** [R] `usb:` and a hex location, as teensy_ports reports one. */
const TEENSY_ADDRESS = /^usb:[0-9A-Fa-f]+(?:\/[0-9A-Fa-f]+)*$/;
/** [R] dfu-util's bus-port.port path, which dfu-discovery reports. */
const DFU_ADDRESS = /^\d+-\d+(?:\.\d+)*$/;

/** The non-serial protocols `arduino_upload` documents, other than the fixed UF2 address. */
const ADDRESS_FORMS: ReadonlyMap<string, (address: string) => boolean> = new Map([
  ['network', (a: string) => HOSTNAME.test(a) || (IPV6_CHARS.test(a) && isIPv6(a))],
  ['teensy', (a: string) => TEENSY_ADDRESS.test(a)],
  ['dfu', (a: string) => DFU_ADDRESS.test(a)],
]);

export type PortSource = 'argument' | 'suggested' | 'none';

export interface UploadTarget {
  port?: string;
  protocol?: string;
  source: PortSource;
}

export interface TargetArgs {
  port?: string | undefined;
  protocol?: string | undefined;
  noPort?: boolean | undefined;
}

/**
 * Undefined when the board's properties cannot be read, as for a core that is not
 * installed: the compile that follows reports that better, and with no profile
 * nothing is ever treated as portless.
 */
export async function readProfile(
  cli: ArduinoCli,
  fqbn: string,
  tool: ToolContext,
): Promise<UploadProfile | undefined> {
  try {
    return uploadProfile(await cli.boardProperties(fqbn, callOptions(tool, PROPERTIES_TIMEOUT_MS)));
  } catch (err) {
    if (err instanceof EmbeddedError && err.code !== 'TIMEOUT' && err.code !== 'CANCELLED') {
      return undefined;
    }
    throw err;
  }
}

export async function resolveTarget(
  args: TargetArgs,
  fqbn: string,
  profile: UploadProfile | undefined,
  options: { dryRun: boolean; listPorts: () => Promise<DetectedPort[]> },
): Promise<UploadTarget> {
  if (args.noPort) {
    if (args.port) {
      throw new EmbeddedError('INVALID_ARGUMENT', 'Pass either `port` or `noPort`, not both.', {
        remediation: ['Drop noPort when the board has a port, which is the safer choice.'],
      });
    }
    assertPortless(fqbn, profile);
    return { source: 'none' };
  }

  const protocol = args.protocol ? assertProtocol(args.protocol) : undefined;
  if (args.port) {
    const port = assertPort(args.port, protocol);
    const implied = port === UF2_PORT_ADDRESS ? UF2_PORT_PROTOCOL : undefined;
    const chosen = protocol ?? implied;
    return { port, source: 'argument', ...(chosen ? { protocol: chosen } : {}) };
  }

  const ports = await options.listPorts();
  const candidates = matchingPorts(ports, fqbn);
  const only = candidates[0];
  if (options.dryRun && candidates.length === 1 && only) {
    return {
      port: only.address,
      source: 'suggested',
      ...(serialOrNothing(only.protocol) ? {} : { protocol: only.protocol }),
    };
  }
  throw portRequired(ports, candidates, fqbn, profile);
}

function serialOrNothing(protocol: string | undefined): boolean {
  return protocol === undefined || protocol === 'serial';
}

/**
 * The FQBN a board is detected as never carries board options, while the one a
 * caller passes often does (`arduino:avr:uno:cpu=atmega328`). Comparing only
 * packager:arch:board is what makes those match.
 */
function baseFqbn(fqbn: string): string {
  return fqbn.split(':').slice(0, 3).join(':');
}

function matchingPorts(ports: DetectedPort[], fqbn: string): DetectedPort[] {
  const wanted = baseFqbn(fqbn);
  return ports.filter((p) =>
    p.matchingBoards.some((b) => b.fqbn !== undefined && baseFqbn(b.fqbn) === wanted),
  );
}

/** Spelled as an argument list, because a non-serial port needs both values passed back. */
function asArguments(port: DetectedPort): string {
  return serialOrNothing(port.protocol)
    ? `port: "${port.address}"`
    : `port: "${port.address}", protocol: "${port.protocol}"`;
}

function portRequired(
  ports: DetectedPort[],
  candidates: DetectedPort[],
  fqbn: string,
  profile: UploadProfile | undefined,
): EmbeddedError {
  if (candidates.length === 0) {
    return new EmbeddedError(
      'PORT_NOT_FOUND',
      `No connected board is detected as ${fqbn}, and no port was given. Nothing was written.`,
      {
        remediation: [
          'Run arduino_list_boards to see what is connected.',
          'Pass the port explicitly if the board is a clone that discovery does not identify.',
          'Check the USB cable carries data, and that the board driver is installed.',
          ...(profile?.portless
            ? [
                `${profile.tool} needs no port: if the board is in its bootloader, call again ` +
                  'with noPort: true.',
              ]
            : []),
          ...(ports.some((p) => p.protocol === UF2_PORT_PROTOCOL)
            ? [
                `A board is mounted as a UF2 drive. If it is this one, pass port: "${UF2_PORT_ADDRESS}".`,
              ]
            : []),
        ],
        details: { fqbn, detectedPorts: ports.map((p) => p.address) },
      },
    );
  }

  const details = {
    fqbn,
    candidates: candidates.map((c) => ({
      port: c.address,
      ...(serialOrNothing(c.protocol) ? {} : { protocol: c.protocol }),
      board: c.matchingBoards[0]?.name,
      serialNumber: c.properties?.serialNumber,
    })),
  };
  const choices = candidates.map(asArguments).join('; ');

  if (candidates.length > 1) {
    return new EmbeddedError(
      'PORT_AMBIGUOUS',
      `${candidates.length} connected boards match ${fqbn}, so the target is ambiguous. Nothing ` +
        'was written.',
      {
        hint: 'Uploading to the wrong one would overwrite firmware the user did not mean to replace.',
        remediation: [
          `Pass one of these: ${choices}.`,
          'Unplug the boards you are not targeting if you cannot tell them apart.',
        ],
        details,
      },
    );
  }

  // One candidate only reaches here on a real upload: a dry run suggested it above.
  return new EmbeddedError(
    'INVALID_ARGUMENT',
    'arduino_upload needs an explicit port and will not choose one, even though one connected ' +
      `board matches ${fqbn}. Nothing was compiled or written.`,
    {
      hint: 'A matching board is not proof it is the board meant: the upload replaces its firmware.',
      remediation: [
        `Confirm with the user that this is the board to overwrite, then pass ${choices}.`,
        'Call with dryRun: true to see the exact command first; it needs no port to be given.',
      ],
      details,
    },
  );
}

function assertPortless(fqbn: string, profile: UploadProfile | undefined): void {
  if (profile?.portless) return;
  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    profile
      ? `${fqbn} uploads with ${profile.tool ?? 'an unknown tool'}, which takes a port, so noPort ` +
          'was refused. Nothing was written to the board.'
      : `The upload method of ${fqbn} could not be read, so noPort was refused. Nothing was ` +
          'written to the board.',
    {
      hint: 'An uploader that expects a port can auto-detect one instead, and write to the wrong board.',
      remediation: [
        'Pass the port explicitly. Run arduino_list_boards to see what is connected.',
        ...(profile?.tool === 'uf2conv'
          ? [
              `A board in BOOTSEL mode shows as the port ${UF2_PORT_ADDRESS}; pass that as \`port\`.`,
            ]
          : []),
      ],
      details: { fqbn, uploader: profile?.tool },
    },
  );
}

/**
 * An erase here would be the board option's doing, and `normal` tier is no place for
 * one. `assertFqbn` refuses the name it knows; this refuses the effect, for a core
 * whose option went by another name.
 */
export function assertNoErase(fqbn: string, profile: UploadProfile | undefined): void {
  if (!profile?.erases) return;
  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    `The board options in ${fqbn} make the upload erase the chip first, so it was refused. ` +
      'Nothing was built or written.',
    {
      hint: 'An upload here replaces the sketch; it does not take the data stored on the board with it.',
      remediation: [
        'Choose the board option that does not erase. arduino_board_details lists them.',
        'If the whole flash really has to go, confirm with the user and call esp_erase_flash.',
      ],
      details: { fqbn, uploader: profile.tool },
    },
  );
}

/** What an upload does besides writing the sketch, and how that was learnt. */
export interface UploadEffects extends RecipeEffects {
  viaProgrammer: boolean;
  /** The recipe could not be read, so avrdude's default, an erase, is assumed. */
  assumed?: boolean;
}

/**
 * A programmer upload runs a different recipe from a USB one: on an UNO it has no `-D`,
 * so avrdude erases the chip, bootloader and all. That is always reported, and assumed
 * when the recipe cannot be read. A USB upload is reported only when its recipe does
 * more than write flash.
 */
export function uploadEffects(
  profile: UploadProfile | undefined,
  programmer: string | undefined,
): UploadEffects | undefined {
  if (programmer) {
    const known = profile?.programEffects;
    return known
      ? { ...known, viaProgrammer: true }
      : { erasesChip: true, writes: [], viaProgrammer: true, assumed: true };
  }
  const known = profile?.uploadEffects;
  if (!known || (!known.erasesChip && known.writes.length === 0)) return undefined;
  return { ...known, viaProgrammer: false };
}

/** One sentence a person can be shown before they confirm. */
export function describeEffects(fqbn: string, effects: UploadEffects): string | undefined {
  const parts: string[] = [];
  if (effects.erasesChip) {
    parts.push(
      effects.viaProgrammer
        ? 'erases the whole chip first, bootloader included, so USB uploads stop working until a bootloader is burned again'
        : 'erases the whole chip first, EEPROM included unless a fuse keeps it',
    );
  }
  if (effects.writes.length > 0) {
    parts.push(`writes ${effects.writes.join(', ')}, with values the board package sets`);
  }
  if (parts.length === 0) return undefined;
  const who = effects.viaProgrammer ? 'Uploading through a programmer' : `Uploading to ${fqbn}`;
  const assumed = effects.assumed ? ' (its recipe could not be read, so this is assumed)' : '';
  return `${who} ${parts.join(' and ')}${assumed}.`;
}

/**
 * The upload's recipe writes more than the sketch, so it is treated as `high` for this
 * call. Asked, not refused: the values come from the board package rather than the
 * caller, and an official board, the Nano Every, writes three fuses on every upload.
 */
export function assertEffectsConfirmed(
  fqbn: string,
  effects: UploadEffects | undefined,
  options: { confirmed: boolean; dryRun: boolean; policy: Config['safety']['confirm'] },
): void {
  const sentence = effects ? describeEffects(fqbn, effects) : undefined;
  if (!sentence) return;
  if (options.dryRun || options.confirmed || options.policy === 'never') return;
  throw new EmbeddedError('CONFIRMATION_REQUIRED', sentence, {
    hint: 'arduino_upload is a normal-tier tool, and this one goes beyond replacing the sketch.',
    remediation: [
      'Show the user this, then call again with confirm: true.',
      'Call with dryRun: true first to see the exact command.',
    ],
    details: { tool: 'arduino_upload', tier: 'high', fqbn, ...effects },
  });
}

/**
 * Every shape of a port the caller named, checked before arduino-cli is asked
 * anything, so a refused port never reaches a subprocess at all.
 */
export function assertTargetArgs(args: TargetArgs): void {
  const protocol = args.protocol ? assertProtocol(args.protocol) : undefined;
  if (args.port) assertPort(args.port, protocol);
}

/**
 * arduino-cli substitutes the port into the upload recipe and splits the result
 * into words again, so `COM5" "-Ulfuse:w:0xFF:m` gave avrdude a `-U` of its own,
 * with fuse writes and any-path flash reads and writes behind it. A port is
 * therefore a serial name or one of the forms below, never whatever is left after
 * refusing some characters.
 */
function assertPort(port: string, protocol: string | undefined): string {
  if (isValidPortName(port) || isDiscoveredAddress(port, protocol)) return port;

  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    `\`${port}\` is not a port an uploader can be given.`,
    {
      remediation: [
        'Use the port exactly as arduino_list_boards reports it, e.g. /dev/cu.usbmodem1101 or COM5.',
        'A network, DFU or Teensy port also needs its `protocol`, as arduino_list_boards reports it.',
      ],
      details: { port, ...(protocol ? { protocol } : {}) },
    },
  );
}

/** A form only counts under the protocol discovery reports it with. */
function isDiscoveredAddress(port: string, protocol: string | undefined): boolean {
  if (port === UF2_PORT_ADDRESS) return protocol === undefined || protocol === UF2_PORT_PROTOCOL;
  return protocol !== undefined && ADDRESS_FORMS.get(protocol)?.(port) === true;
}

function assertProtocol(protocol: string): string {
  if (PROTOCOL.test(protocol)) return protocol;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${protocol}\` is not a port protocol.`, {
    remediation: ['Use the protocol arduino_list_boards reports, e.g. serial, dfu or uf2conv.'],
    details: { protocol },
  });
}
