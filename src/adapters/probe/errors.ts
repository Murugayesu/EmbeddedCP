/**
 * Turning probe-rs and OpenOCD failures into errors a person can act on.
 *
 * The OpenOCD patterns are real output: each interface's "probe not found" line
 * was captured from the running binary. OpenOCD reports those as a generic
 * `Error:` followed by `** OpenOCD init failed **`, and for ST-Link just
 * `open failed`, which names neither the probe nor the cause. The probe-rs
 * patterns are matched loosely on purpose, because they come from its source
 * rather than from running it. [R]
 *
 * A locked chip gets a specific answer in both: it can be unlocked only by a
 * full erase, and that is a decision for the person, never this server.
 */

import { EmbeddedError } from '../../core/errors.js';
import { compactOutput } from './parse.js';

export type BackendName = 'probe-rs' | 'openocd';

export type ProbeFailure =
  | 'no-probe'
  | 'no-permission'
  | 'probe-busy'
  | 'no-target'
  | 'unknown-chip'
  | 'locked'
  | 'verify-failed'
  | 'write-failed'
  | 'missing-script'
  | 'st-recursion'
  | 'unsupported-flag'
  | 'unknown';

/** clap's wording, in every version probe-rs has shipped with it. */
const UNSUPPORTED_FLAG = /unexpected argument '(--?[\w-]+)'/;

/** The flag clap refused, e.g. `--method` on a probe-rs whose `reset` predates it. */
export function unsupportedFlag(output: string): string | undefined {
  return UNSUPPORTED_FLAG.exec(output)?.[1];
}

const RULES: ReadonlyArray<readonly [ProbeFailure, RegExp]> = [
  // First: clap's usage text goes on to mention probes, chips and "required".
  ['unsupported-flag', UNSUPPORTED_FLAG],
  ['st-recursion', /Infinite eval recursion/i],
  ['missing-script', /Can't find (?:interface|target)\//i],
  // Real: stlink, CMSIS-DAP and J-Link spellings of the same condition.
  [
    'no-probe',
    /\bopen failed\b|unable to find a matching CMSIS-DAP device|No J-Link device found|No connected probes|selected debug probe was not found|No debug probes? (?:were )?found|Probe was not found/i,
  ],
  ['no-permission', /permission|access denied|inaccessible|could not be created/i],
  ['probe-busy', /already in use|in use by|busy/i],
  ['locked', /allow-erase-all|APPROTECT|\blocked\b|read.?protect|security/i],
  ['unknown-chip', /chip.*(?:not found|unknown|could not be)|unknown chip|no chip/i],
  ['verify-failed', /Verify Failed|Verification failed|contents do not match/i],
  ['write-failed', /Programming Failed|Failed to (?:flash|write|erase)|flash.*error/i],
  [
    'no-target',
    /find or attach to the target|Unable to reset target|examination failed|init mode failed|DP initialisation failed|target not found|Could not attach/i,
  ],
];

export function classifyProbeFailure(output: string): ProbeFailure {
  return RULES.find(([, pattern]) => pattern.test(output))?.[0] ?? 'unknown';
}

export interface ProbeFailureContext {
  backend: BackendName;
  operation: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** Set when the process was killed rather than exiting; then there is no exit code. */
  signal?: string | null;
  args: string[];
  platform: string;
}

function driverSteps(platform: string): string[] {
  if (platform === 'linux') {
    return [
      'Linux: install the udev rules from https://probe.rs/docs/getting-started/probe-setup/, run udevadm control --reload and udevadm trigger, and add your user to the plugdev group. Arch and Fedora have no plugdev group: create it first with `sudo groupadd plugdev`.',
    ];
  }
  if (platform === 'win32') {
    return [
      "Windows: ST-Link needs ST's driver. J-Link needs WinUSB for probe-rs, set in J-Link Configurator; this stops vendor tools from using it. CMSIS-DAP needs no driver.",
    ];
  }
  return ['macOS: no driver is needed; try a different cable or USB port.'];
}

const exit = (ctx: ProbeFailureContext) =>
  ctx.exitCode !== null
    ? ` (exit code ${ctx.exitCode})`
    : ctx.signal
      ? ` (killed by ${ctx.signal})`
      : '';

/** The message is never length-capped downstream, and probe-rs output is not ours to trust. */
const MAX_TAIL_IN_MESSAGE = 400;
const ESC = String.fromCharCode(27);
const ANSI_SEQUENCE = new RegExp(`${ESC}\\[[0-9;]*[A-Za-z]`, 'g');

/** Keeps tab and newline; drops every other C0 control and DEL. */
function stripControls(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if ((code < 32 && code !== 9 && code !== 10) || code === 127) continue;
    out += ch;
  }
  return out;
}

function lastLines(tail: string): string {
  // Escape sequences are removed before the control characters they start with.
  const joined = stripControls(tail.replace(ANSI_SEQUENCE, ''))
    .split('\n')
    .slice(-4)
    .join(' | ')
    .trim();
  if (!joined) return ' and printed nothing.';
  return `: ${joined.length > MAX_TAIL_IN_MESSAGE ? `…${joined.slice(-MAX_TAIL_IN_MESSAGE)}` : joined}`;
}

export function probeFailureError(kind: ProbeFailure, ctx: ProbeFailureContext): EmbeddedError {
  const tail = compactOutput(`${ctx.stdout}\n${ctx.stderr}`);
  const base = {
    stderrTail: tail,
    details: { command: ctx.backend, args: ctx.args, exitCode: ctx.exitCode, failure: kind },
  };
  const tool = ctx.backend === 'openocd' ? 'OpenOCD' : 'probe-rs';

  switch (kind) {
    case 'no-probe':
      return new EmbeddedError('PROBE_NOT_FOUND', `${tool} found no matching debug probe.`, {
        ...base,
        remediation: [
          'Connect the probe with a data-capable cable. On a dev board, use the USB port for its on-board debugger.',
          ...driverSteps(ctx.platform),
          'Run probe_list to see what can be found.',
        ],
        retryable: true,
      });
    case 'no-permission': {
      const remediation = driverSteps(ctx.platform);
      if (
        ctx.platform === 'win32' &&
        /303a:1001/i.test(ctx.args.join(' ')) &&
        /DeviceInterfaceGUIDs/i.test(tail)
      ) {
        remediation.unshift(
          'ESP32 USB-JTAG: Windows is missing DeviceInterfaceGUIDs for the JTAG interface (MI_02). Install the Espressif WinUSB JTAG driver with `idf-env.exe driver install --espressif` in an Administrator terminal, or bind WinUSB to MI_02 only with Zadig. Keep the serial interface (MI_00) and the composite parent unchanged so the COM port remains available.',
        );
      }
      return new EmbeddedError(
        'DRIVER_MISSING',
        'The probe is there, but it could not be opened.',
        {
          ...base,
          remediation,
          retryable: true,
        },
      );
    }
    case 'probe-busy':
      return new EmbeddedError('PORT_BUSY_EXTERNAL', 'Another program is using the debug probe.', {
        ...base,
        remediation: [
          'Stop any debug session, GDB server or vendor tool using this probe, then call this tool again.',
        ],
        retryable: true,
      });
    case 'locked':
      return new EmbeddedError(
        'READ_PROTECTED',
        'The chip is locked against debug access, so it cannot be flashed.',
        {
          ...base,
          hint: 'Unlocking means erasing all of its memory, which this server will never do for you.',
          remediation: [
            'If losing everything on the chip is acceptable, unlock it yourself with the vendor tool, then flash again.',
          ],
        },
      );
    case 'unknown-chip':
      return new EmbeddedError('INVALID_ARGUMENT', `${tool} does not know this chip name.`, {
        ...base,
        remediation: [
          'Run probe_info with no chip to see what it detects, or `probe-rs chip list` in a terminal for every known name.',
        ],
      });
    case 'verify-failed':
      return new EmbeddedError(
        'VERIFY_FAILED',
        'The flash was written but did not read back the same.',
        {
          ...base,
          remediation: [
            'Try again at a lower speed, e.g. speedKHz: 1000; long wires are the usual cause.',
          ],
          retryable: true,
        },
      );
    case 'write-failed':
      return new EmbeddedError('FLASH_FAILED', `${tool} could not write the firmware.`, {
        ...base,
        remediation: [
          'Make sure the image fits the chip and was built for it.',
          'Check for write protection with the vendor tool.',
        ],
      });
    case 'no-target':
      return new EmbeddedError(
        'TARGET_NOT_FOUND',
        'The probe works, but it cannot reach the chip.',
        {
          ...base,
          remediation: [
            'Check the board is powered, and that the probe and board share GND.',
            'Check SWDIO and SWCLK are not swapped, and try speedKHz: 1000.',
            'If the firmware disables the debug pins or sleeps, retry with connectUnderReset: true (needs the reset line wired).',
          ],
          retryable: true,
        },
      );
    case 'missing-script':
      return new EmbeddedError('INVALID_ARGUMENT', 'This OpenOCD has no such config.', {
        ...base,
        remediation: [
          'Pass openocdTarget with a bare name from its target directory, e.g. stm32f4x.',
          'Builds differ: ESP-IDF OpenOCD and ST OpenOCD name some configs differently.',
        ],
      });
    case 'unsupported-flag': {
      const flag = unsupportedFlag(`${ctx.stdout}\n${ctx.stderr}`) ?? 'a flag';
      return new EmbeddedError(
        'VERSION_MISMATCH',
        `This ${tool} does not accept ${flag} for the ${ctx.operation}.`,
        {
          ...base,
          remediation: [
            `Omit the input that adds ${flag}, or update probe-rs; flags have moved between releases.`,
          ],
        },
      );
    }
    case 'st-recursion':
      return new EmbeddedError('TOOL_FAILED', "ST's OpenOCD cannot use interface/stlink.cfg.", {
        ...base,
        remediation: ['Pass openocdInterface: "stlink-dap".'],
      });
    default:
      // The tail goes in the message too: a client that shows only the message must
      // never be left with a failure that says nothing.
      return new EmbeddedError(
        'TOOL_FAILED',
        `${tool} failed during the ${ctx.operation}${exit(ctx)}${lastLines(tail)}`,
        {
          ...base,
          remediation: [
            'Run probe_list to check the probe is still visible, then retry once.',
            'If it fails the same way, run the command from details.args in a terminal.',
          ],
        },
      );
  }
}
