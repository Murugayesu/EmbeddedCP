/**
 * The one avrdude command this server runs directly, and what it prints.
 *
 * Free-form avrdude is never exposed: it can erase a chip, rewrite fuses and
 * brick a board with a single flag. This module builds exactly one shape of
 * command, a read of the signature and optionally of the flash through the
 * board's serial bootloader, and `assertReadOnlyArgv` re-checks every vector
 * before it is run, so a later edit that slips in a write fails loudly in tests
 * rather than quietly on someone's board.
 *
 * Flags, verified against `avrdude -?` from 6.3.0-arduino17 (usage.stderr.txt)
 * and the 6.3 sources (main.c, update.c):
 *
 *   -C<file>  configuration file, from the board's platform, as the IDE passes it
 *   -v        prints the bootloader's reported firmware version (stk500_display)
 *   -p<mcu>   the part the FQBN says the board carries
 *   -c<proto> `upload.protocol`, e.g. `arduino` (Optiboot) or `wiring` (Mega)
 *   -P<port>  -b<baud>  as for an upload
 *   -n        "Do not write anything to the device": a second guarantee that no
 *             operation, including a safemode fuse restore, writes
 *   -Uflash:r:flash.hex:i  read flash into a relative file name in the working
 *             directory. Relative, because update.c splits the spec on its last
 *             colon and a Windows drive letter is one more colon to get wrong.
 *
 * Never passed: `-e` (erase), `-F` (it would hide the wrong signature this tool
 * exists to show), `-s` (makes safemode restore fuses without asking), `-t`
 * (terminal mode accepts write commands), and any `-U` with `w` or `v`. `-u` is
 * also omitted: its meaning flips when the configuration sets
 * `default_safemode = no`, and with stdin not a terminal safemode is already off
 * (main.c: `if (isatty(STDIN_FILENO) == 0 && silentsafe == 0) safemode = 0`).
 */

import { EmbeddedError } from '../../../core/errors.js';
import type { ToolSpec } from '../../../core/toolchain/locator.js';
import { normaliseUploaderText } from '../avrdude.js';
import type { AvrPart } from './parts.js';
import { partBySignature } from './parts.js';

/** The file avrdude writes the flash image to, relative to its working directory. */
export const FLASH_FILE = 'flash.hex';

export interface AvrdudeReadRequest {
  configPath: string;
  mcu: string;
  protocol: string;
  port: string;
  speed: number;
  readFlash: boolean;
}

export function avrdudeReadArgv(req: AvrdudeReadRequest): string[] {
  const argv = [
    `-C${req.configPath}`,
    '-v',
    `-p${req.mcu}`,
    `-c${req.protocol}`,
    `-P${req.port}`,
    `-b${req.speed}`,
    '-n',
  ];
  if (req.readFlash) argv.push(`-Uflash:r:${FLASH_FILE}:i`);
  assertReadOnlyArgv(argv);
  return argv;
}

const ALLOWED_FLAG = /^-(?:C.+|v|p[a-z0-9]+|c[a-z0-9_]+|P.+|b\d+|n)$/;
const ALLOWED_OP = /^-U(?:flash|signature):r:[A-Za-z0-9_.-]+:[ir]$/;

/**
 * Throws unless every element is one of the read-only forms above.
 *
 * An allowlist rather than a denylist: anything not recognised, including a
 * flag avrdude gains in a later version, is refused.
 */
export function assertReadOnlyArgv(argv: readonly string[]): void {
  for (const arg of argv) {
    if (ALLOWED_FLAG.test(arg) || ALLOWED_OP.test(arg)) continue;
    throw new EmbeddedError(
      'INTERNAL',
      `Refusing to run avrdude with \`${arg}\`: only signature and flash reads are allowed.`,
      { details: { argv: [...argv] } },
    );
  }
}

export interface ParsedSignature {
  /** Lower-case hex as avrdude printed it, e.g. `1e950f`. */
  bytes: string;
  /** avrdude's own guess, the part id after "probably", e.g. `m328p`. */
  avrdudeGuess?: string;
  part?: AvrPart;
  /** All 0x00 or all 0xFF: avrdude's "Yikes! Invalid device signature". */
  invalid: boolean;
}

export interface ParsedRead {
  signature?: ParsedSignature;
  /** avrdude refused to go on because the signature is not the part's. */
  mismatch?: { expectedFor: string; expected: string };
  /** What the bootloader reported to `-v` as its firmware version, e.g. `4.4`. */
  firmwareVersion?: string;
  hardwareVersion?: number;
  /** "Flash is empty, resulting file has no contents." */
  flashEmpty: boolean;
}

/**
 * Formats from avrdude 6.3 main.c and update.c:
 *   `%s: Device signature = 0x%02x%02x%02x[ (probably %s)]`, repeated with
 *     ` (retrying)` up to three times while the bytes read as all 0x00 or 0xFF
 *   `%s: Expected signature for %s is %02X %02X %02X`
 *   `%s: Yikes!  Invalid device signature.`
 * where `%s` is the program name, which on Windows is `avrdude.exe` when run
 * directly (recorded in read-flash-nonexistent-port.stderr.txt).
 * [R] The success lines are read from the sources; this machine has not yet
 * captured them from a board.
 */
const SIGNATURE = /Device signature = 0x([0-9a-fA-F]+)(?: \(probably ([^)]+)\))?/g;
const EXPECTED =
  /Expected signature for (.+?) is ([0-9A-Fa-f]{2}) ([0-9A-Fa-f]{2}) ([0-9A-Fa-f]{2})/;
const INVALID = /Yikes!\s+Invalid device signature/;
/** [R] stk500.c `%sFirmware Version: %d.%d`; stk500v2.c `Firmware Version Master : %d.%02d`. */
const FIRMWARE = /Firmware Version(?: Master)?\s*:\s*(\d+)\.(\d+)/;
const HARDWARE = /Hardware Version:\s*(\d+)/;
const FLASH_EMPTY = /Flash is empty, resulting file has no contents/;

export function parseAvrdudeRead(output: string): ParsedRead {
  const text = normaliseUploaderText(output);
  const parsed: ParsedRead = { flashEmpty: FLASH_EMPTY.test(text) };

  // The last reading is the one avrdude acted on; earlier ones were retries.
  const readings = [...text.matchAll(SIGNATURE)];
  const last = readings[readings.length - 1];
  if (last?.[1]) {
    const bytes = last[1].toLowerCase();
    const part = partBySignature(bytes);
    parsed.signature = {
      bytes,
      invalid: /^(?:00)+$/.test(bytes) || /^(?:ff)+$/.test(bytes) || INVALID.test(text),
      ...(last[2] ? { avrdudeGuess: last[2] } : {}),
      ...(part ? { part } : {}),
    };
  }

  const expected = EXPECTED.exec(text);
  if (expected) {
    parsed.mismatch = {
      expectedFor: expected[1] ?? '',
      expected: `${expected[2]}${expected[3]}${expected[4]}`.toLowerCase(),
    };
  }

  const firmware = FIRMWARE.exec(text);
  if (firmware) parsed.firmwareVersion = `${Number(firmware[1])}.${Number(firmware[2])}`;
  const hardware = HARDWARE.exec(text);
  if (hardware) parsed.hardwareVersion = Number(hardware[1]);
  return parsed;
}

/** The `avrdude version 6.3-20190619,` line `-?` ends with (usage.stderr.txt). */
export function parseAvrdudeVersion(stdout: string, stderr: string): string | undefined {
  return /avrdude version\s+([^\s,]+)/.exec(`${stderr}\n${stdout}`)?.[1];
}

/**
 * The avrdude a board's platform names, as a locator spec.
 *
 * The one candidate is the path arduino-cli reported, so the binary still goes
 * through the locator's existence and version checks and the executable stays
 * a `ResolvedExecutable` minted there. Not searched on PATH: a system avrdude
 * may be a different major version with a different `avrdude.conf` grammar, and
 * the config passed with `-C` is the platform's. The id is shared between
 * boards, so callers locate with `refresh: true`.
 *
 * `-?` prints usage to stderr and exits 0 on 6.3.0-arduino17 (usage.stderr.txt).
 */
export function avrdudeSpec(candidate: string): ToolSpec {
  return {
    id: 'avrdude',
    binaryNames: [],
    candidates: () => [candidate],
    versionArgs: ['-?'],
    parseVersion: parseAvrdudeVersion,
  };
}
