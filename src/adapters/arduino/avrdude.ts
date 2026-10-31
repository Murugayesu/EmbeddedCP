/**
 * Recognising why avrdude failed, from the text it printed.
 *
 * arduino-cli reports every uploader failure as the same `Failed uploading:
 * uploading error: exit status 1`; the reason is only in avrdude's own stderr,
 * which `--json` tucks into `output.stderr`. Left as it is, an unplugged board,
 * a port held by the Arduino IDE and a wrong FQBN all reach the model as one
 * generic failure, and each needs a different fix. This turns the handful of
 * failures people actually hit into a specific error code and a next step.
 *
 * avrdude has no machine-readable output, so these are text patterns. Two were
 * captured on Windows 11 with a real UNO R3 (test/fixtures/arduino-cli/1.5.1/win32):
 * "The system cannot find the file specified" with the board unplugged, and
 * "Access is denied" with the Arduino IDE Serial Monitor holding the port. The
 * other forms are marked [R] where they are matched.
 *
 * The wording depends on the avrdude a core ships, and a current `arduino:avr`
 * ships 8.0, which reads nothing like 6.3. Compared at tags v6.3, v7.3 and v8.0
 * of avrdudes/avrdude, and captured from 8.0.0-arduino1 for the missing port:
 *
 *   6.3   avrdude: ser_open(): can't open device "\\.\COM22": <reason>
 *   8.0   Error: cannot open port \\.\COM250: <reason>
 *
 * The reason on POSIX is `strerror(errno)` in every version (ser_posix.c), so
 * the English texts below come from the C library, not from avrdude.
 */

import type { ErrorCode } from '../../core/errors.js';

export type AvrdudeFailureKind =
  | 'port-not-found'
  | 'port-busy'
  | 'port-permission'
  | 'port-open-failed'
  | 'not-in-sync'
  | 'verify-mismatch';

export interface AvrdudeFailure {
  kind: AvrdudeFailureKind;
  code: ErrorCode;
  message: string;
  hint?: string;
  remediation: string[];
  retryable: boolean;
  /** The avrdude line the classification rests on, so the claim can be checked. */
  evidence: string;
}

/** 6.3 quotes the device; 7.x and 8.0 do not, and may prefix `Error:` or a function name. */
const OPEN_FAILED =
  /(?:ser_open\(\):\s*can't open device\s+"([^"]*)"|cannot open port\s+(.+?)):\s+(.*)$/;

/** Captured on Windows; the POSIX strerror text is [R]. */
const DEVICE_MISSING =
  /cannot find the file specified|cannot find the path specified|No such file or directory|FileNotFoundError/i;
/**
 * "Access is denied" was captured on Windows with the IDE monitor open. The
 * Linux and macOS EBUSY texts are [R], as are the last two, which are pyserial's
 * words for a port another process locked.
 */
const DEVICE_BUSY =
  /Access is denied|Device or resource busy|Resource busy|Resource temporarily unavailable|exclusively lock/i;
/** [R] EACCES on Linux, where the user is not in the dialout or uucp group. */
const DEVICE_FORBIDDEN = /Permission denied/i;

/**
 * [R] stk500v1, as used by the UNO, Nano and Mega bootloaders. From 7.0 the
 * function name left the message text, so the phrase is what is matched. stk500v2
 * is the Mega's protocol.
 */
const NOT_IN_SYNC =
  /not in sync: resp=|programmer is not responding|stk500v2_ReceiveMessage\(\)[^\n]*timeout/i;
/** [R] "verification error" in 6.3, "verification mismatch" from 7.0. */
const VERIFY_MISMATCH = /verification (?:error|mismatch)/i;

/**
 * Classifies avrdude's output, or returns undefined when nothing is recognised.
 *
 * `port` is the port as this server passed it to arduino-cli. It is what the
 * remediation names, rather than avrdude's `\\.\COM22` spelling, because it is
 * the spelling the model should use in its next call.
 */
export function classifyAvrdude(output: string, port: string): AvrdudeFailure | undefined {
  const lines = normaliseUploaderText(output).split('\n');

  for (const line of lines) {
    const open = OPEN_FAILED.exec(line);
    if (open) {
      return portOpenFailure(
        'avrdude',
        line.trim(),
        open[1] ?? open[2] ?? port,
        open[3] ?? '',
        port,
      );
    }
  }

  // A port that could not be opened is never also out of sync, so the order
  // only matters between these two, and a verify error implies sync worked.
  const mismatch = lines.find((l) => VERIFY_MISMATCH.test(l));
  if (mismatch) return verifyFailure(mismatch.trim(), port);

  const noSync = lines.find((l) => NOT_IN_SYNC.test(l));
  if (noSync) return noSyncFailure(noSync.trim(), port);

  return undefined;
}

/**
 * avrdude on Windows ends lines with `\r\r\n`, and arduino-cli adds its own
 * blank line. Normalised once so neither the patterns nor the text shown to the
 * model carry stray carriage returns.
 */
export function normaliseUploaderText(text: string): string {
  return text
    .replace(/\r+\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Why a serial port would not open. Shared with the other uploaders: the OS
 * error is the same whichever program asked.
 */
export function portOpenFailure(
  tool: string,
  evidence: string,
  device: string,
  reason: string,
  port: string,
): AvrdudeFailure {
  const windows = device.startsWith('\\\\.\\') || /^COM\d+$/i.test(port);

  if (DEVICE_MISSING.test(reason)) {
    return {
      kind: 'port-not-found',
      code: 'PORT_NOT_FOUND',
      message:
        `No device is connected on ${port}: ${tool} could not open it because the port does ` +
        'not exist. Nothing was written to the board.',
      remediation: [
        `The board is no longer connected on ${port} (or was never on that port). Check the USB ` +
          'cable and that the board is plugged in, then run port_list (or arduino_list_boards) ' +
          'to see where it is now.',
        'A board that re-enumerated can come back under a different port name; upload to the ' +
          'port it is listed on now, not the one used before.',
      ],
      retryable: false,
      evidence,
    };
  }

  if (DEVICE_BUSY.test(reason)) {
    return {
      kind: 'port-busy',
      code: 'PORT_BUSY_EXTERNAL',
      message:
        `${port} is held open by another program, so ${tool} could not open it. Nothing was ` +
        'written to the board.',
      hint: windows
        ? 'Windows does not say which program holds a COM port. Naming it would need a handle ' +
          'enumeration tool such as Sysinternals Handle or Process Explorer (search for the ' +
          'port name), which this server does not run.'
        : 'The operating system does not report which program holds the port. `lsof` on the ' +
          'device path names it.',
      remediation: [
        'Close whatever has the port open. The usual culprits are the Arduino IDE Serial ' +
          'Monitor or Serial Plotter, PuTTY or another terminal program, another MCP host or a ' +
          'second copy of this server, and scripts using pyserial.',
        'Serial sessions opened through this server are paused for an upload automatically, so ' +
          'the holder is a different program.',
        'Then call arduino_upload again.',
      ],
      retryable: true,
      evidence,
    };
  }

  if (DEVICE_FORBIDDEN.test(reason)) {
    return {
      kind: 'port-permission',
      code: 'PERMISSION_DENIED',
      message: `This user may not open ${port}. Nothing was written to the board.`,
      remediation: [
        'On Linux, add the user to the group that owns the device (usually dialout, or uucp on ' +
          'Arch): `sudo usermod -aG dialout $USER`, then log out and back in.',
        'Restart the MCP host afterwards so the server runs with the new group.',
      ],
      retryable: false,
      evidence,
    };
  }

  return {
    kind: 'port-open-failed',
    code: 'PORT_OPEN_FAILED',
    message: `${tool} could not open ${port}: ${reason.trim() || 'no reason given'}. Nothing was written to the board.`,
    remediation: [
      'Run port_list to check the port still exists, then try the upload again.',
      'Unplug the board and plug it back in if the port is listed but cannot be opened.',
    ],
    retryable: false,
    evidence,
  };
}

function noSyncFailure(evidence: string, port: string): AvrdudeFailure {
  return {
    kind: 'not-in-sync',
    code: 'FLASH_FAILED',
    message:
      `The port ${port} opened, but no bootloader answered avrdude on it (stk500 "not in ` +
      'sync"), so nothing was written to the board.',
    hint: 'The board on this port is not the board the FQBN describes, is not the board meant, or did not reset into its bootloader.',
    remediation: [
      'Check the FQBN matches the board. A Nano with the old bootloader needs ' +
        'arduino:avr:nano:cpu=atmega328old, and a clone sold as an UNO may need a different ' +
        'board entirely. arduino_list_boards shows what discovery identifies on each port.',
      `Check ${port} is really that board and not another USB-serial device.`,
      'A running sketch that floods the serial line, or anything wired to pins 0 and 1 (RX and ' +
        'TX), can keep the bootloader from hearing avrdude: disconnect those pins, or press ' +
        'reset just as the upload starts.',
    ],
    retryable: false,
    evidence,
  };
}

function verifyFailure(evidence: string, port: string): AvrdudeFailure {
  return {
    kind: 'verify-mismatch',
    code: 'VERIFY_FAILED',
    message:
      `The flash on the board at ${port} does not match the binary after writing. The board may ` +
      'now be running a partly written image.',
    remediation: [
      'Upload again. A one-off mismatch usually means a marginal USB cable or hub.',
      'If it fails at the same address every time, the chip or its bootloader is suspect; try ' +
        'another board.',
    ],
    retryable: true,
    evidence,
  };
}
