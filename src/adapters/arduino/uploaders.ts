/**
 * Recognising why any uploader failed, from the text it printed.
 *
 * Every Arduino core brings its own uploader, and arduino-cli reports all of
 * them as `Failed uploading: uploading error: exit status N`. What the user has
 * to do next differs completely: an ESP32 wants BOOT held while RESET is tapped,
 * a Pico wants BOOTSEL held while it is plugged in, a SAMD board wants a
 * double-tap of reset. A table of text patterns turns those into a specific
 * error code and the physical step that fixes it.
 *
 * Provenance matters here, because almost none of this could be provoked:
 * boards are attached to the capture machine, and most of these tools either
 * ignore the port they are given or hop to whichever one appears, so running
 * them with no target could write to a real device. Only the esptool
 * missing-port text is a real capture (esptool 5.3.1). Every other pattern is
 * [R]: the esptool, bossac, adafruit-nrfutil, teensy_loader_cli and picotool
 * strings were read from their source on GitHub, and dfu-util, bossac, picotool
 * and teensy_post_compile strings were also found in the binaries a core
 * installs, by searching the file and without running it. uf2conv.py and the
 * STM32 scripts were read from the installed cores.
 */

import type { ErrorCode } from '../../core/errors.js';
import type { AvrdudeFailure } from './avrdude.js';
import { classifyAvrdude, normaliseUploaderText, portOpenFailure } from './avrdude.js';

export interface UploaderFailure extends Omit<AvrdudeFailure, 'kind'> {
  kind: string;
  /** Which tool's words the classification rests on. */
  uploader: string;
}

interface Rule {
  uploader: string;
  kind: string;
  code: ErrorCode;
  pattern: RegExp;
  message: (where: string, match: RegExpExecArray) => string;
  remediation: (where: string, match: RegExpExecArray) => string[];
  hint?: string;
  retryable?: boolean;
}

const NOTHING_WRITTEN = 'Nothing was written to the board.';
const POSSIBLY_PARTIAL = 'The board may now hold a partly written image.';

const CHECK_CABLE =
  'Check the USB cable carries data: charge-only cables are the commonest cause, and a hub can ' +
  'be the next.';

/** Used by more than one rule, so a change of wording cannot drift between them. */
const ESP_DOWNLOAD_MODE =
  'Put the chip in download mode by hand: hold BOOT (also labelled IO0 or FLASH), tap RESET ' +
  '(also labelled EN or RST), release BOOT, then call arduino_upload again.';

const SAM_BOOTLOADER =
  'Double-tap RESET quickly to force the bootloader, usually shown by a slowly pulsing LED. The ' +
  'board then appears on a different port, so run arduino_list_boards and upload to that one.';

const UF2_BOOTSEL =
  'Hold BOOTSEL while plugging the board in, or hold BOOTSEL and tap RESET, until it appears ' +
  'as a USB drive named RPI-RP2 or RP2350. A port named UF2_Board then shows in ' +
  'arduino_list_boards; pass it as `port`.';

const RULES: readonly Rule[] = [
  // esptool: strings from esptool/loader.py at v5.0.0 [R].
  {
    uploader: 'esptool',
    kind: 'wrong-boot-mode',
    code: 'BOOT_MODE',
    pattern: /Wrong boot mode detected \((0x[0-9a-f]+)\)/i,
    message: (where, m) =>
      `The ESP chip on ${where} answered but is not in download mode (boot mode ${m[1]}). ${NOTHING_WRITTEN}`,
    remediation: () => [
      ESP_DOWNLOAD_MODE,
      'If it does this every time, something is pulling GPIO0 high at reset; disconnect whatever ' +
        'is wired to it.',
    ],
  },
  {
    uploader: 'esptool',
    kind: 'wrong-chip',
    code: 'BOARD_MISMATCH',
    pattern: /This chip is ([\w-]+(?: [\w-]+)?), not ([\w-]+(?: [\w-]+)?)\./,
    message: (where, m) =>
      `The chip on ${where} is ${m[1]}, but this FQBN builds for ${m[2]}. ${NOTHING_WRITTEN}`,
    remediation: (_where, m) => [
      `Use the FQBN for ${m[1]}, e.g. find it with arduino_search_boards, then upload again.`,
    ],
  },
  {
    uploader: 'esptool',
    kind: 'no-connection',
    code: 'BOOT_MODE',
    pattern:
      /Failed to connect to ([\w-]+(?: [\w-]+)?):\s*(.*)$|Could not connect to an Espressif device/m,
    message: (where, m) =>
      `esptool could not reach ${m[1] ?? 'the ESP chip'} on ${where}${m[2] ? `: ${m[2]}` : ''}. ${NOTHING_WRITTEN}`,
    hint: 'Boards with an auto-reset circuit enter download mode by themselves. Many bare modules and some clones do not.',
    remediation: () => [
      ESP_DOWNLOAD_MODE,
      CHECK_CABLE,
      'Disconnect anything wired to the boot strapping pins (GPIO0, GPIO2, GPIO12, GPIO15).',
    ],
    retryable: true,
  },
  {
    uploader: 'esptool',
    kind: 'flash-chip',
    code: 'FLASH_FAILED',
    pattern: /Unable to verify flash chip connection|Failed to communicate with the flash chip/,
    message: (where) =>
      `esptool reached the chip on ${where} but could not talk to its flash. ${NOTHING_WRITTEN}`,
    remediation: () => [
      'Check the power supply: a flash chip browning out on USB power fails this way.',
      'On a bare module, check the flash pins are not wired to anything else.',
    ],
  },
  {
    uploader: 'esptool',
    kind: 'link-lost',
    code: 'FLASH_FAILED',
    pattern:
      /Packet content transfer stopped|Invalid head of packet|Lost connection|chip stopped responding/,
    message: (where) => `The serial link to ${where} failed during the upload. ${POSSIBLY_PARTIAL}`,
    remediation: () => [
      CHECK_CABLE,
      'Try a lower upload speed by adding UploadSpeed=115200 to the FQBN options, e.g. ' +
        'esp32:esp32:esp32:UploadSpeed=115200.',
    ],
    retryable: true,
  },

  // bossac: strings from BOSSA src/bossac.cpp and the installed bossac.exe [R].
  {
    uploader: 'bossac',
    kind: 'no-bootloader',
    code: 'BOOT_MODE',
    pattern: /No device found on (\S+)/,
    message: (where) =>
      `bossac found no SAM-BA bootloader on ${where}. The board did not enter its bootloader, or ` +
      `came back on another port. ${NOTHING_WRITTEN}`,
    remediation: () => [SAM_BOOTLOADER, CHECK_CABLE],
    retryable: true,
  },
  {
    uploader: 'bossac',
    kind: 'no-ports',
    code: 'PORT_NOT_FOUND',
    pattern: /No serial ports available/,
    message: () => `bossac found no serial ports at all. ${NOTHING_WRITTEN}`,
    remediation: () => [SAM_BOOTLOADER, CHECK_CABLE],
  },
  {
    uploader: 'bossac',
    kind: 'verify-mismatch',
    code: 'VERIFY_FAILED',
    pattern: /Verify failed/,
    message: (where) =>
      `The flash on ${where} does not match the binary after writing. ${POSSIBLY_PARTIAL}`,
    remediation: () => [
      'Upload again. A one-off mismatch usually means a marginal USB cable or hub.',
    ],
    retryable: true,
  },
  {
    uploader: 'bossac',
    kind: 'unsupported-device',
    code: 'BOARD_MISMATCH',
    pattern: /Device unsupported/,
    message: (where) =>
      `bossac reached a bootloader on ${where} but does not recognise the chip. ${NOTHING_WRITTEN}`,
    remediation: () => ['Check the FQBN matches the board, and that the core is up to date.'],
  },
  {
    uploader: 'bossac',
    kind: 'flash-error',
    code: 'FLASH_FAILED',
    pattern:
      /SAM-BA operation failed|Flash command (?:failed|timeout)|Flash erase failed|Flash page is locked/,
    message: (where, m) => `bossac failed writing to ${where}: ${m[0]}. ${POSSIBLY_PARTIAL}`,
    remediation: () => [SAM_BOOTLOADER, CHECK_CABLE],
    retryable: true,
  },

  // dfu-util: strings from the dfu-util.exe `arduino:renesas_uno` installs [R].
  {
    uploader: 'dfu-util',
    kind: 'no-dfu-device',
    code: 'BOOT_MODE',
    pattern: /No DFU capable USB device available/,
    message: () => `dfu-util found no board in DFU mode. ${NOTHING_WRITTEN}`,
    remediation: () => [
      'Double-tap the RESET button so the board enters its bootloader, then call arduino_upload ' +
        'again. On an STM32 board, hold BOOT0 and tap RESET instead.',
      CHECK_CABLE,
      'On Windows the DFU interface needs its driver; on Linux it needs the udev rules the core ' +
        'provides.',
    ],
    retryable: true,
  },
  {
    uploader: 'dfu-util',
    kind: 'several-dfu-devices',
    code: 'PORT_AMBIGUOUS',
    pattern: /More than one DFU capable USB device found/,
    message: () =>
      `dfu-util found more than one board in DFU mode and will not choose. ${NOTHING_WRITTEN}`,
    remediation: () => ['Leave only the intended board in DFU mode, then upload again.'],
  },
  {
    uploader: 'dfu-util',
    kind: 'dfu-access',
    code: 'DRIVER_MISSING',
    pattern: /Cannot open DFU device/,
    message: () => `dfu-util found the board but may not open it. ${NOTHING_WRITTEN}`,
    remediation: () => [
      'On Windows, the DFU interface of the board needs the WinUSB driver, which the Arduino IDE ' +
        'installs with the core.',
      'On Linux, install the udev rules the core provides, or add a rule granting your user the ' +
        'device.',
    ],
  },

  // UF2: uf2conv.py as installed by rp2040:rp2040 [R].
  {
    uploader: 'uf2conv',
    kind: 'no-uf2-drive',
    code: 'BOOT_MODE',
    pattern: /No drive to deploy/,
    message: () => `No board is mounted as a UF2 drive to copy to. ${NOTHING_WRITTEN}`,
    remediation: () => [UF2_BOOTSEL, CHECK_CABLE],
    retryable: true,
  },

  // picotool: source (main.cpp) and the installed picotool.exe [R].
  {
    uploader: 'picotool',
    kind: 'no-bootsel-device',
    code: 'BOOT_MODE',
    pattern: /No accessible (?:[\w-]+ )?devices? in BOOTSEL mode/,
    message: () => `picotool found no board in BOOTSEL mode. ${NOTHING_WRITTEN}`,
    remediation: () => [UF2_BOOTSEL, CHECK_CABLE],
    retryable: true,
  },
  {
    uploader: 'picotool',
    kind: 'bootsel-access',
    code: 'DRIVER_MISSING',
    pattern: /in BOOTSEL mode, but picotool was unable to connect/,
    message: () => `picotool sees a board in BOOTSEL mode but may not open it. ${NOTHING_WRITTEN}`,
    remediation: () => [
      'On Windows, give the RP2 Boot interface the WinUSB driver with Zadig.',
      'On Linux, install the udev rules from the picotool repository.',
    ],
  },

  // STM32: the scripts in STMicroelectronics:stm32's STM32Tools [R].
  {
    uploader: 'stm32CubeProg',
    kind: 'programmer-missing',
    code: 'TOOLCHAIN_NOT_FOUND',
    pattern: /STM32CubeProgrammer not found/,
    message: () =>
      `This board uploads through STM32CubeProgrammer, which is not installed. ${NOTHING_WRITTEN}`,
    remediation: () => [
      'Install STM32CubeProgrammer from st.com, then call arduino_upload again.',
      'Or pick another method in the FQBN, e.g. upload_method=MassStorage on a Nucleo.',
    ],
  },
  {
    uploader: 'massStorageCopy',
    kind: 'no-stm32-drive',
    code: 'BOOT_MODE',
    pattern: /(\S+) not found\. Please ensure the device is correctly connected/,
    message: (_where, m) => `No USB drive named ${m[1]} is mounted to copy to. ${NOTHING_WRITTEN}`,
    remediation: () => [
      'A Nucleo mounts as a drive through its ST-Link. Check the USB cable is in the ST-Link ' +
        'socket, not a user USB socket.',
      'If its ST-Link was reflashed, the drive may be disabled; use upload_method=swdMethod.',
    ],
    retryable: true,
  },
  {
    uploader: 'stm32CubeProg',
    kind: 'no-target',
    code: 'TARGET_NOT_FOUND',
    pattern: /No STM32 target found/,
    message: () => `STM32CubeProgrammer could not find the chip. ${NOTHING_WRITTEN}`,
    remediation: () => [
      'Check the wiring and power. For DFU, hold BOOT0 high and tap RESET; for serial, also ' +
        'check BOOT0 and which UART the board uses.',
      'Use stm32_info to inspect the target through the ST-Link.',
    ],
    retryable: true,
  },

  // Teensy: teensy_loader_cli.c and the installed teensy_post_compile.exe [R].
  {
    uploader: 'teensy',
    kind: 'loader-not-running',
    code: 'TOOL_FAILED',
    pattern:
      /Could not start Teensy Loader application|Is the Teensy Loader application running|Error reading Teensy Loader status/,
    message: () =>
      `The Teensy Loader application did not start or does not answer. ${NOTHING_WRITTEN}`,
    hint: 'On Teensy, the upload is done by a separate desktop application.',
    remediation: () => [
      'Open the Teensy Loader, or check a desktop session is available to this server: it cannot ' +
        'start on a machine with no display.',
    ],
    retryable: true,
  },
  {
    uploader: 'teensy',
    kind: 'no-halfkay',
    code: 'BOOT_MODE',
    pattern: /Unable to open device \(hint: try -w option\)|Teensy did not respond/,
    message: () => `The Teensy did not enter its bootloader. ${NOTHING_WRITTEN}`,
    remediation: () => [
      'Press the button on the Teensy, then call arduino_upload again. The button only ever ' +
        'enters the bootloader; it cannot harm the board.',
      CHECK_CABLE,
    ],
    retryable: true,
  },
  {
    uploader: 'teensy',
    kind: 'write-failed',
    code: 'FLASH_FAILED',
    pattern: /error writing to Teensy/,
    message: () => `Writing to the Teensy failed. ${POSSIBLY_PARTIAL}`,
    remediation: () => [CHECK_CABLE, 'Press the button on the Teensy and upload again.'],
    retryable: true,
  },

  // adafruit-nrfutil: nordicsemi/dfu/dfu_transport_serial.py and __main__.py [R].
  {
    uploader: 'nrfutil',
    kind: 'no-nrf-bootloader',
    code: 'BOOT_MODE',
    pattern: /No data received on serial port/,
    message: (where) => `No nRF52 bootloader answered on ${where}. ${NOTHING_WRITTEN}`,
    remediation: () => [
      'Double-tap RESET to enter the bootloader, then call arduino_upload again.',
      'A board with no bootloader yet needs one burned through a J-Link first.',
      CHECK_CABLE,
    ],
    retryable: true,
  },
  {
    uploader: 'nrfutil',
    kind: 'upgrade-failed',
    code: 'FLASH_FAILED',
    pattern: /Failed to upgrade target\. Error is: (.*)$/m,
    message: (where, m) => `The firmware update on ${where} failed: ${m[1]}. ${POSSIBLY_PARTIAL}`,
    remediation: () => [
      'Double-tap RESET to enter the bootloader, then call arduino_upload again.',
      CHECK_CABLE,
    ],
    retryable: true,
  },

  // arduino-cli itself. The port case was captured on 1.5.1, with --protocol given.
  {
    uploader: 'arduino-cli',
    kind: 'port-not-found',
    code: 'PORT_NOT_FOUND',
    pattern: /Error getting port metadata: port not found: (\S+)/,
    message: (where) =>
      `${where} is not a port arduino-cli can see, so no uploader was started. ${NOTHING_WRITTEN}`,
    remediation: () => [
      'Run arduino_list_boards to see the ports that exist now, then pass one of those.',
    ],
  },
];

/** `Could not open COM250, the port is busy or doesn't exist.`, then the reason in brackets. */
const ESPTOOL_OPEN = /Could not open (\S+), the port is busy or doesn't exist\.\s*\n?\s*(.*)$/m;
/** adafruit-nrfutil [R]. */
const NRFUTIL_OPEN = /Serial port could not be opened on (\S+)\. Reason: (.*)$/m;

/**
 * Classifies an uploader's output, or returns undefined when nothing is
 * recognised. `port` is undefined for an upload that took none.
 */
export function classifyUploader(
  output: string,
  port: string | undefined,
): UploaderFailure | undefined {
  const text = normaliseUploaderText(output);

  const avrdude = classifyAvrdude(text, port ?? 'the board');
  if (avrdude) return { ...avrdude, uploader: 'avrdude' };

  for (const [uploader, pattern] of [
    ['esptool', ESPTOOL_OPEN],
    ['nrfutil', NRFUTIL_OPEN],
  ] as const) {
    const open = pattern.exec(text);
    if (open) {
      const failure = portOpenFailure(
        uploader,
        open[0].trim(),
        open[1] ?? '',
        open[2] ?? '',
        port ?? open[1] ?? 'the board',
      );
      return { ...failure, uploader };
    }
  }

  const where = port ?? 'the board';
  for (const rule of RULES) {
    const match = rule.pattern.exec(text);
    if (!match) continue;
    return {
      kind: rule.kind,
      uploader: rule.uploader,
      code: rule.code,
      message: rule.message(where, match),
      remediation: rule.remediation(where, match),
      retryable: rule.retryable ?? false,
      evidence: match[0].trim(),
      ...(rule.hint ? { hint: rule.hint } : {}),
    };
  }
  return undefined;
}
