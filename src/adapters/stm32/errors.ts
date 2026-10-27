/**
 * Turning STM32_Programmer_CLI failures into errors a person can act on.
 *
 * The CLI's own messages are terse and assume an engineer at the bench: "No
 * STM32 target found!" covers an unpowered board, swapped SWDIO/SWCLK, firmware
 * that turned the debug pins into GPIO, and a chip asleep in low-power mode.
 * Each classification below carries the checks that actually distinguish
 * those, in the order a person at a desk can do them, for both an on-board
 * ST-Link (Nucleo, Discovery) and a separate dongle wired to a Blue Pill.
 *
 * Only "No debug probe detected" is a verified string (2.22.0, no probe
 * attached). The rest match ST's documented wording loosely on purpose.
 */

import { EmbeddedError } from '../../core/errors.js';
import { errorLines } from './parse.js';

export type FailureKind =
  | 'no-probe'
  | 'probe-busy'
  | 'old-firmware'
  | 'read-protected'
  | 'no-target'
  | 'verify-failed'
  | 'download-failed'
  | 'address'
  | 'file'
  | 'unknown';

export interface Failure {
  kind: FailureKind;
  /** The CLI's own error line, when it printed one. */
  line?: string;
}

const RULES: Array<[FailureKind, RegExp]> = [
  ['old-firmware', /old ST-?LINK firmware|ST-?LINK firmware.*(?:upgrade|update)/i],
  [
    'probe-busy',
    /DEV_USB_COMM_ERR|USB communication error|ST-?LINK.*(?:already in use|used by another|busy)/i,
  ],
  ['no-probe', /No debug probe detected|No ST-?LINK (?:detected|available)/i],
  ['read-protected', /read ?out protection|readout protect|RDP level\s*1|protected device/i],
  [
    'no-target',
    /No STM32 target found|Unable to get core ID|DEV_CONNECT_ERR|DEV_TARGET|target not halted|Cannot connect to (?:the )?target/i,
  ],
  ['verify-failed', /verif\w*\s+fail|Data mismatch|verify.*error/i],
  ['address', /Wrong address|address.*(?:out of range|not valid|invalid)/i],
  [
    'file',
    /file.*(?:does not exist|not found|cannot be opened|could not be opened)|Error opening file/i,
  ],
  ['download-failed', /failed to download|Download failed|Error: .*(?:write|program)/i],
];

export function classifyFailure(output: string): Failure {
  const errors = errorLines(output);
  for (const [kind, pattern] of RULES) {
    const line = errors.find((l) => pattern.test(l));
    if (line) return { kind, line };
    // Some conditions arrive as a Warning or a bare line rather than `Error:`.
    if (pattern.test(output)) return { kind };
  }
  const first = errors[0];
  return first ? { kind: 'unknown', line: first } : { kind: 'unknown' };
}

export interface FailureContext {
  /** What was attempted, for the message: 'connect', 'flash', 'erase', 'reset'. */
  operation: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  args: string[];
  /** Target voltage the probe measured before failing, if it got that far. */
  voltage?: number;
  /** Programs that are known to hold an ST-Link and are running now. */
  holders?: string[];
  /** Where ST's firmware upgrade tool sits beside the located CLI, if it does. */
  upgradeTool?: string;
  connectMode?: string;
}

const UNPOWERED_VOLTS = 1.6;

export function failureError(failure: Failure, ctx: FailureContext): EmbeddedError {
  const said = failure.line ? ` The programmer said: "${failure.line}"` : '';
  const base = {
    stderrTail: `${ctx.stdout}\n${ctx.stderr}`.trim(),
    details: {
      command: 'STM32_Programmer_CLI',
      args: ctx.args,
      exitCode: ctx.exitCode,
      failure: failure.kind,
      ...(ctx.voltage === undefined ? {} : { targetVoltage: ctx.voltage }),
      ...(ctx.holders && ctx.holders.length > 0 ? { holders: ctx.holders } : {}),
    },
  };

  switch (failure.kind) {
    case 'no-probe':
      return new EmbeddedError(
        'PROBE_NOT_FOUND',
        'No ST-Link probe is connected to this computer.',
        {
          ...base,
          remediation: [
            'Nucleo or Discovery: plug the board into USB through the connector marked ST-LINK (or USB PWR), with a data-capable cable.',
            'Blue Pill: the board has no probe of its own. Plug in the separate ST-Link dongle and wire SWDIO, SWCLK, GND and 3.3V to the matching pins.',
            'If Windows shows the ST-Link with a warning in Device Manager, install the ST-LINK USB driver (STSW-LINK009).',
            'Run stm32_list_probes to see what the programmer can find.',
          ],
          retryable: true,
        },
      );

    case 'probe-busy':
      return new EmbeddedError(
        'PORT_BUSY_EXTERNAL',
        `The ST-Link is in use by another program, so the ${ctx.operation} could not start.${said}`,
        {
          ...base,
          hint:
            ctx.holders && ctx.holders.length > 0
              ? `Running now: ${ctx.holders.join('; ')}.`
              : 'A debug session in STM32CubeIDE, OpenOCD or the STM32CubeProgrammer window usually holds it.',
          remediation: [
            'Stop any debug session (the red Terminate button in STM32CubeIDE) and disconnect STM32CubeProgrammer if its window is connected.',
            'Then call this tool again. If the error persists, unplug and re-plug the ST-Link.',
          ],
          retryable: true,
        },
      );

    case 'old-firmware':
      return new EmbeddedError(
        'VERSION_MISMATCH',
        `The ST-Link firmware is too old for this STM32CubeProgrammer.${said}`,
        {
          ...base,
          remediation: [
            ctx.upgradeTool
              ? `Run ST's upgrade tool, ${ctx.upgradeTool}, click "Open in update mode", then "Upgrade".`
              : 'Run ST-LINK Upgrade (STSW-LINK007), or in STM32CubeIDE use Help > ST-LINK Upgrade.',
            'Close every other program that uses the probe first, and do not unplug it during the upgrade.',
            'Clone ST-Links (common with Blue Pill kits) may refuse or be damaged by the official upgrade.',
          ],
        },
      );

    case 'read-protected':
      return new EmbeddedError(
        'READ_PROTECTED',
        'The chip has readout protection enabled (RDP level 1), so its flash cannot be read or programmed over SWD.',
        {
          ...base,
          hint: 'Removing level 1 protection triggers a mass erase: every byte of flash, firmware and stored data, is lost. This server will not do that for you.',
          remediation: [
            'If losing the current contents is acceptable, open the STM32CubeProgrammer window, connect, and under Option bytes set Read Out Protection to AA (level 0), then Apply.',
            'Afterwards, flash again with stm32_flash.',
            'Level 2 protection is permanent; no tool can remove it.',
          ],
        },
      );

    case 'no-target':
      return new EmbeddedError(
        'TARGET_NOT_FOUND',
        `The ST-Link is connected but cannot reach the STM32 chip.${said}`,
        {
          ...base,
          hint:
            ctx.voltage !== undefined && ctx.voltage < UNPOWERED_VOLTS
              ? `The probe measures ${ctx.voltage} V on the target: the board is not powered.`
              : undefined,
          remediation: noTargetSteps(ctx.connectMode),
          retryable: true,
        },
      );

    case 'verify-failed':
      return new EmbeddedError(
        'VERIFY_FAILED',
        `The flash was written but did not read back the same.${said}`,
        {
          ...base,
          remediation: [
            'Try again at a lower SWD frequency, e.g. frequencyKHz: 1000; long jumper wires are the usual cause.',
            'Check for write protection (nWRP bits) with stm32_info.',
          ],
          retryable: true,
        },
      );

    case 'download-failed':
      return new EmbeddedError('FLASH_FAILED', `Writing the firmware failed.${said}`, {
        ...base,
        remediation: [
          'Check stm32_info for write protection or readout protection.',
          'Make sure the image fits: compare its size with the flash size stm32_info reports.',
          'Retry with connectMode: "underReset" if the running firmware interferes.',
        ],
      });

    case 'address':
      return new EmbeddedError('ADDRESS_INVALID', `The programmer rejected the address.${said}`, {
        ...base,
        remediation: [
          'Internal flash starts at 0x08000000 on most STM32 parts; check the address.',
        ],
      });

    case 'file':
      return new EmbeddedError(
        'ARTIFACT_INVALID',
        `The programmer could not read the file.${said}`,
        {
          ...base,
          remediation: ['Rebuild the project, then flash the .elf it produced.'],
        },
      );

    default:
      return new EmbeddedError(
        'TOOL_FAILED',
        `STM32_Programmer_CLI failed during the ${ctx.operation}${failure.line ? `: ${failure.line}` : ` (exit code ${ctx.exitCode}).`}`,
        {
          ...base,
          remediation: [
            'Run stm32_list_probes to check that the probe is still visible.',
            'Retry once; if it fails the same way, run the command shown in details.args in a terminal to see the full output.',
          ],
        },
      );
  }
}

function noTargetSteps(connectMode: string | undefined): string[] {
  const steps = [
    "Check the board is powered. A Nucleo powers from its ST-LINK USB port (the power LED should be lit); a Blue Pill needs power from its own USB port or from the dongle's 3.3V pin.",
    'Blue Pill wiring: dongle SWDIO to the DIO pin, SWCLK to DCLK (or CLK), GND to GND. Swapped SWDIO/SWCLK is the most common mistake.',
    'Nucleo: check both CN2 jumpers are fitted, which connects the on-board ST-LINK to the target.',
  ];
  if (connectMode !== 'underReset') {
    steps.push(
      'If the running firmware disables the debug pins or sleeps, retry with connectMode: "underReset". That needs NRST wired to the probe; on a Blue Pill without it, hold the RESET button, start the call, and release it after a second.',
    );
  }
  steps.push(
    'As a last resort set BOOT0 high (Blue Pill: move the BOOT0 jumper to 1) and reset, so the user firmware does not run; set it back afterwards.',
    'Long or loose jumper wires: retry with frequencyKHz: 1000.',
  );
  return steps;
}
