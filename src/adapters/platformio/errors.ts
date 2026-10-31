/**
 * Turning a failed PlatformIO run into something a person can act on.
 *
 * `pio run -t upload` wraps a dozen uploaders, each with its own wording, so an
 * upload failure is sorted by what the output says rather than by which tool ran.
 *
 * Only two messages here have been seen for real, both on 6.2.0:
 * `could not open port 'COM250': FileNotFoundError(...)` and the Windows path
 * length warning. Every other pattern is `[R]`, taken from the uploader's source
 * or from the same strings in this repository's Arduino and ESP-IDF adapters.
 * Uploads are deliberately not exercised against real tools; see `target.ts`.
 */

import type { EmbeddedErrorOptions, ErrorCode } from '../../core/errors.js';
import { EmbeddedError } from '../../core/errors.js';
import type { OsInfo } from '../../core/os/platform.js';
import { tailLines } from './parse.js';

export interface UploadFailureContext {
  env: string;
  port?: string;
  protocol?: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  os: OsInfo;
}

interface Failure {
  code: ErrorCode;
  message: string;
  remediation: string[];
  retryable?: boolean;
}

export const UDEV_RULES_URL =
  'https://raw.githubusercontent.com/platformio/platformio-core/develop/platformio/assets/system/99-platformio-udev.rules';

export function udevSteps(): string[] {
  return [
    `Install PlatformIO's udev rules: curl -fsSL ${UDEV_RULES_URL} | sudo tee /etc/udev/rules.d/99-platformio-udev.rules`,
    'Reload them: sudo udevadm control --reload-rules && sudo udevadm trigger',
    'Add yourself to the serial group (dialout on Debian and Ubuntu, uucp on Arch), then log out and back in.',
  ];
}

function classify(output: string, context: UploadFailureContext): Failure {
  const port = context.port ?? 'the port';
  const has = (re: RegExp) => re.test(output);

  if (has(/could not open port[^\n]*(?:PermissionError|Access is denied)/i)) {
    return {
      code: 'PORT_BUSY_EXTERNAL',
      message: `${port} is held open by another program, so nothing was written to the board.`,
      remediation: [
        `Close whatever has ${port} open: a serial monitor, the Arduino IDE, or another terminal.`,
        'Then call pio_upload again.',
      ],
      retryable: true,
    };
  }
  if (
    has(
      /could not open port[^\n]*FileNotFoundError|could not open \S+, the port (?:doesn't|does not) exist/i,
    )
  ) {
    return {
      code: 'PORT_NOT_FOUND',
      message: `${port} does not exist on this computer, so nothing was written to the board.`,
      remediation: [
        'Call port_list to see what is attached; the number can change when a board is re-plugged.',
        'Check the USB cable carries data, and that the board driver is installed.',
      ],
      retryable: true,
    };
  }
  if (has(/Please specify `upload_port`/)) {
    return {
      code: 'PORT_NOT_FOUND',
      message: 'PlatformIO found no board on the upload port, so nothing was written.',
      remediation: ['Call port_list, then pass the right `port`.'],
      retryable: true,
    };
  }
  if (has(/LIBUSB_ERROR_ACCESS|Permission denied|insufficient permissions/i)) {
    return {
      code: 'PERMISSION_DENIED',
      message: 'The operating system refused access to the device, so nothing was written.',
      remediation:
        context.os.platform === 'linux'
          ? udevSteps()
          : ['Check that no other program has the device open, then try again.'],
    };
  }
  if (
    has(
      /stk500_getsync\(\)[^\n]*not in sync|stk500_recv\(\):\s*programmer is not responding|stk500v2_ReceiveMessage\(\):\s*timeout/i,
    )
  ) {
    return {
      code: 'FLASH_FAILED',
      message: `${port} opened, but no bootloader answered on it. The board was not written.`,
      remediation: [
        `Check that ${port} really is this board, and that the environment's \`board\` matches the hardware.`,
        'Press reset just as the upload starts if the board does not auto-reset.',
        'Old Nano clones use the older bootloader: try board = nanoatmega328 in platformio.ini.',
      ],
      retryable: true,
    };
  }
  if (has(/Failed to connect to|No serial data received|Wrong boot mode detected/i)) {
    return {
      code: 'BOOT_MODE',
      message: 'esptool could not reach the chip, which is not in its download mode.',
      remediation: [
        'Hold BOOT, tap RESET, release BOOT, then call pio_upload again.',
        'Try a shorter USB cable, or set a lower upload_speed in platformio.ini.',
      ],
      retryable: true,
    };
  }
  if (has(/No accessible RP2\d+ devices? in BOOTSEL mode|No DFU capable USB device/i)) {
    return {
      code: 'BOOT_MODE',
      message: 'The board is not in its USB bootloader mode, so nothing was written.',
      remediation: [
        'RP2040 or RP2350: hold BOOTSEL while plugging in. STM32 DFU: hold BOOT0 and tap reset.',
        'Then call pio_upload again.',
      ],
      retryable: true,
    };
  }
  if (
    has(
      /init mode failed|unable to connect to the target|Cannot connect to target|Could not connect to target|Error connecting to DP/i,
    )
  ) {
    return {
      code: 'TARGET_NOT_FOUND',
      message: 'The probe is attached, but the chip did not answer it.',
      remediation: [
        'Check the board has power and that SWDIO, SWCLK and GND are connected.',
        'Firmware that disables the debug pins needs a connection under reset.',
      ],
      retryable: true,
    };
  }
  if (
    has(
      /open failed|libusb_open\(\) failed|No ST-?LINK|Could not find J-?Link|Cannot connect to J-?Link|No CMSIS-DAP device/i,
    )
  ) {
    return {
      code: 'PROBE_NOT_FOUND',
      message: `No ${context.protocol ?? 'debug'} probe was found, so nothing was written.`,
      remediation: [
        'Connect the probe with a data-capable cable. On a Nucleo, use the USB port marked ST-LINK.',
        'On Windows, check the probe driver in Device Manager.',
      ],
      retryable: true,
    };
  }
  return {
    code: 'FLASH_FAILED',
    message: `The upload for ${context.env} failed (exit ${context.exitCode}). The board may be partly written.`,
    remediation: ['Read stderrTail for the uploader output, then fix what it names and try again.'],
  };
}

export function uploadFailure(context: UploadFailureContext): EmbeddedError {
  const output = `${context.stdout}\n${context.stderr}`;
  const failure = classify(output, context);
  const options: EmbeddedErrorOptions = {
    remediation: failure.remediation,
    stderrTail: tailLines(`${context.stdout}\n${context.stderr}`, 20),
    details: {
      env: context.env,
      ...(context.port ? { port: context.port } : {}),
      ...(context.protocol ? { protocol: context.protocol } : {}),
      exitCode: context.exitCode,
    },
  };
  if (failure.retryable) options.retryable = true;
  return new EmbeddedError(failure.code, failure.message, options);
}

/** Remediation for a package that would not unpack: seen for real on Windows. */
export function longPathSteps(): string[] {
  return [
    'Point PLATFORMIO_CORE_DIR at a short folder such as C:\\pio and restart the MCP host. Packages hold paths of up to 173 characters, so it should be under 50.',
    'Or enable Windows long paths: set LongPathsEnabled to 1 under HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem (needs an administrator) and restart.',
    'Moving the project does not help: packages unpack under the Core directory, not the project.',
  ];
}
