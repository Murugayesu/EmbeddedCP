/**
 * The one OpenOCD command this server issues: program a file, from a fixed
 * template.
 *
 * OpenOCD's `-c` runs Tcl, so it is the most dangerous argument in this adapter.
 * Everything that reaches a `-c` is therefore a fixed string, a strict allowlist
 * entry, or a validated bare name; a config is never a path. The firmware path is
 * the one value that cannot be a fixed string, and it is an injection surface in
 * a way plain quoting does not cover: OpenOCD's `program` proc does
 * `set filename \{$filename\}` and later `eval flash write_image erase ...`, so the
 * path is parsed as Tcl a second time. Verified against the real jim-tcl in OpenOCD
 * by replaying those two lines with `echo`: a path of `x} ; echo INJECTED ; echo {y`
 * printed INJECTED, and a lone `{` is a parse error. Braces are thus refused
 * outright, along with the other Tcl metacharacters, while spaces, parentheses,
 * `&`, `#`, `'` and non-ASCII letters were shown to pass through untouched.
 *
 * Verified by parsing config only, on OpenOCD v0.12.0-esp32-20260424 and ST's
 * 0.12.0+dev, with a `shutdown` and no `init`: the interface and target names, and
 * the `transport select`, `adapter serial` and `adapter speed` commands. The
 * `program` line's success path has never run against a chip. [R]
 */

import { EmbeddedError } from '../../core/errors.js';
import type { OsInfo } from '../../core/os/platform.js';
import { assertSerial, assertSpeed } from './argv.js';

/** Bare names under `interface/`, each confirmed to parse. Nothing else is accepted. */
export const OPENOCD_INTERFACES = ['stlink', 'stlink-dap', 'jlink', 'cmsis-dap'] as const;
export type OpenocdInterface = (typeof OPENOCD_INTERFACES)[number];

const TARGET_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
/** Moved under `target/nordic/` upstream; the old name still works, with a warning. */
const NORDIC_TARGETS: ReadonlySet<string> = new Set(['nrf51', 'nrf52', 'nrf53', 'nrf54l', 'nrf91']);
const UNSAFE_IN_TCL = /[{}"[\]$;\\\p{Cc}]/u;

export function assertTargetName(name: string): string {
  if (TARGET_NAME.test(name)) return name;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${name}\` is not an OpenOCD target name.`, {
    remediation: [
      'Use the bare name of a config in its target directory, e.g. stm32f4x or nrf52: no path and no .cfg.',
    ],
    details: { target: name },
  });
}

/**
 * Forms a path for OpenOCD's Tcl, or refuses it. Windows paths take forward
 * slashes, because a backslash is an escape to Tcl.
 */
export function tclPath(file: string, os: OsInfo): string {
  const path = os.platform === 'win32' ? file.replaceAll('\\', '/') : file;
  if (!UNSAFE_IN_TCL.test(path)) return path;
  throw new EmbeddedError(
    'ARG_UNSAFE_FOR_CMD',
    'This file path holds characters OpenOCD would run as Tcl, so it is refused.',
    {
      hint: 'OpenOCD evaluates the path twice, so quoting cannot make these safe.',
      remediation: [
        'Move or rename the file so its path has none of: { } [ ] $ ; " \\ (spaces are fine).',
        'Or use probe-rs, which takes the path as a plain argument.',
      ],
      details: { file },
    },
  );
}

/**
 * Config names per chip family, first match wins and the first that exists is
 * used. Upstream and ST name the L0, L1 and WBA configs differently (verified:
 * the ESP fork has stm32l0.cfg and stm32wba5x.cfg, ST's has stm32l0x.cfg and
 * stm32wbax.cfg), so a family can have several.
 */
const TARGETS_BY_CHIP: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^stm32c0/i, ['stm32c0x']],
  [/^stm32f0/i, ['stm32f0x']],
  [/^stm32f1/i, ['stm32f1x']],
  [/^stm32f2/i, ['stm32f2x']],
  [/^stm32f3/i, ['stm32f3x']],
  [/^stm32f4/i, ['stm32f4x']],
  [/^stm32f7/i, ['stm32f7x']],
  [/^stm32g0/i, ['stm32g0x']],
  [/^stm32g4/i, ['stm32g4x']],
  [/^stm32h5/i, ['stm32h5x']],
  [/^stm32h7[rs]/i, ['stm32h7rsx', 'stm32h7x']],
  [/^stm32h7/i, ['stm32h7x']],
  [/^stm32l0/i, ['stm32l0', 'stm32l0x']],
  [/^stm32l1/i, ['stm32l1', 'stm32l1x']],
  [/^stm32l4[pqrs]/i, ['stm32l4plusx', 'stm32l4x']],
  [/^stm32l4/i, ['stm32l4x']],
  [/^stm32l5/i, ['stm32l5x']],
  [/^stm32u0/i, ['stm32u0x']],
  [/^stm32u3/i, ['stm32u3x']],
  [/^stm32u5/i, ['stm32u5x']],
  [/^stm32wba5/i, ['stm32wba5x', 'stm32wbax']],
  [/^stm32wba6/i, ['stm32wba6x', 'stm32wbax']],
  [/^stm32wb/i, ['stm32wbx']],
  [/^stm32wl/i, ['stm32wlx']],
  [/^nrf51/i, ['nrf51']],
  [/^nrf52/i, ['nrf52']],
  [/^nrf53/i, ['nrf53']],
  [/^nrf54l/i, ['nrf54l']],
  [/^nrf91/i, ['nrf91']],
  [/^rp2040/i, ['rp2040']],
  [/^rp235/i, ['rp2350']],
  [/^at?samd[12]/i, ['at91samdXX']],
  [/^at?sam[de]5/i, ['atsame5x']],
  [/^at?saml[12]/i, ['atsaml1x']],
];

export function targetsForChip(chip: string): readonly string[] {
  return TARGETS_BY_CHIP.find(([pattern]) => pattern.test(chip))?.[1] ?? [];
}

/** The `target/` relative name for a bare one, given what the scripts directory holds. */
export function targetConfig(name: string, exists?: (relative: string) => boolean): string {
  if (NORDIC_TARGETS.has(name)) {
    // Unknown scripts directory: the old location resolves on every build seen so far.
    if (exists?.(`target/nordic/${name}.cfg`)) return `target/nordic/${name}.cfg`;
  }
  return `target/${name}.cfg`;
}

export interface ProgramRequest {
  interfaceName: OpenocdInterface;
  /** The name relative to the scripts directory, from `targetConfig`. */
  targetFile: string;
  file: string;
  address?: string;
  serial?: string;
  speedKHz?: number;
  verify: boolean;
  reset: boolean;
  /** Needed by ST's fork, and given to every build whose scripts could be found. */
  searchPath?: string;
}

/**
 * ST's `interface/stlink.cfg` is `hla`, and with ST's own target scripts it dies
 * in `swj_newdap` with "Infinite eval recursion" (verified on 0.12.0+dev-00623,
 * config parse only). `stlink-dap.cfg` parses cleanly, so that one is used there.
 */
export function effectiveInterface(name: OpenocdInterface, stFork: boolean): OpenocdInterface {
  return stFork && name === 'stlink' ? 'stlink-dap' : name;
}

/**
 * J-Link and CMSIS-DAP default to JTAG (verified: `auto-selecting transport
 * "jtag"`), which is the wrong guess for nearly every board wired for SWD.
 */
function selectsSwd(name: OpenocdInterface): boolean {
  return name === 'jlink' || name === 'cmsis-dap';
}

export function programArgv(request: ProgramRequest, os: OsInfo): string[] {
  const words = [`{${tclPath(request.file, os)}}`];
  if (request.address !== undefined) words.push(request.address);
  if (request.verify) words.push('verify');
  if (request.reset) words.push('reset');
  // Without `exit` OpenOCD stays up as a server and the call runs into its timeout.
  words.push('exit');

  const args: string[] = [];
  if (request.searchPath !== undefined) args.push('-s', request.searchPath);
  args.push('-f', `interface/${request.interfaceName}.cfg`);
  if (selectsSwd(request.interfaceName)) args.push('-c', 'transport select swd');
  if (request.serial !== undefined) {
    args.push('-c', `adapter serial ${assertSerial(request.serial)}`);
  }
  args.push('-f', request.targetFile);
  if (request.speedKHz !== undefined) {
    args.push('-c', `adapter speed ${assertSpeed(request.speedKHz)}`);
  }
  args.push('-c', `program ${words.join(' ')}`);
  return args;
}
