/**
 * Reading esptool's output, for both major versions.
 *
 * Failures are verified against real output (test/fixtures/esptool): esptool 4
 * prints everything, errors included, on stdout; esptool 5 moves the fatal
 * error to stderr. Both are always read together.
 *
 * The success-path strings come from each version's own source, because no
 * board was attached when the fixtures were recorded:
 *   v4.12.0 `Chip is ESP32-D0WD-V3 (revision v3.1)`, `Crystal is 40MHz`
 *   v5.0.0  `Chip type:          ESP32-D0WD-V3 (revision v3.1)`, `Crystal frequency:  40MHz`
 * and in both `Features: ...`, `MAC: aa:bb:...`, `Manufacturer: c8`,
 * `Device: 4016`, `Detected flash size: 4MB`, `Hash of data verified.`
 * [R] The success parsers have not yet seen a real board's output.
 */

import { EmbeddedError } from '../../core/errors.js';

export interface ChipInfo {
  /** e.g. `ESP32-D0WD-V3`. */
  chip?: string;
  /** e.g. `v3.1`. */
  revision?: string;
  /** The chip family esptool connected to, e.g. `ESP32-S3`. */
  family?: string;
  features: string[];
  crystalMHz?: number;
  mac?: string;
  usbMode?: string;
  flashManufacturer?: string;
  flashDevice?: string;
  /** As esptool prints it, e.g. `4MB`. */
  flashSize?: string;
  secureDownloadMode: boolean;
}

export function parseChipInfo(output: string): ChipInfo {
  const info: ChipInfo = { features: [], secureDownloadMode: false };
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    const description = /^Chip is (.+)$/.exec(line)?.[1] ?? /^Chip type:\s+(.+)$/.exec(line)?.[1];
    if (description) {
      if (/in Secure Download Mode$/.test(description)) {
        info.secureDownloadMode = true;
        info.chip = description.replace(/\s+in Secure Download Mode$/, '');
        continue;
      }
      const m = /^(.+?)\s*\(revision (v?[\d.]+)\)$/.exec(description);
      info.chip = m?.[1] ?? description;
      if (m?.[2]) info.revision = m[2];
      continue;
    }
    const family =
      /^Connected to (\S+) on /.exec(line)?.[1] ??
      /^Detecting chip type\.*\s*(\S+)$/.exec(line)?.[1];
    if (family) {
      info.family = family.replace(/:$/, '');
      continue;
    }
    const features = /^Features:\s+(.+)$/.exec(line)?.[1];
    if (features) {
      info.features = features
        .split(',')
        .map((f) => f.trim())
        .filter(Boolean);
      continue;
    }
    const crystal = /^Crystal (?:is|frequency:)\s*(\d+)\s*MHz$/.exec(line)?.[1];
    if (crystal) {
      info.crystalMHz = Number(crystal);
      continue;
    }
    const mac = /^MAC:\s+([0-9a-f]{2}(?::[0-9a-f]{2}){5,7})$/i.exec(line)?.[1];
    if (mac && !info.mac) {
      info.mac = mac.toLowerCase();
      continue;
    }
    const usb = /^USB mode:\s+(.+)$/.exec(line)?.[1];
    if (usb) {
      info.usbMode = usb;
      continue;
    }
    const manufacturer = /^Manufacturer:\s+([0-9a-f]+)$/i.exec(line)?.[1];
    if (manufacturer) {
      info.flashManufacturer = manufacturer;
      continue;
    }
    const device = /^Device:\s+([0-9a-f]+)$/i.exec(line)?.[1];
    if (device) {
      info.flashDevice = device;
      continue;
    }
    const size = /^Detected flash size:\s+(\S+)$/.exec(line)?.[1];
    if (size && size !== 'Unknown') info.flashSize = size;
  }
  return info;
}

export interface WriteSummary {
  /** One per image, in the order written. */
  written: Array<{ offset: string; bytes: number; seconds?: number }>;
  verified: number;
  hardReset: boolean;
}

/** `Wrote 132768 bytes (75038 compressed) at 0x00010000 in 1.9 seconds ...` in both versions. */
export function parseWriteSummary(output: string): WriteSummary {
  const written: WriteSummary['written'] = [];
  const re = /Wrote (\d+) bytes(?: \(\d+ compressed\))? at (0x[0-9a-fA-F]+) in ([\d.]+) seconds/g;
  for (const m of output.matchAll(re)) {
    written.push({ offset: m[2] ?? '', bytes: Number(m[1]), seconds: Number(m[3]) });
  }
  return {
    written,
    verified: (output.match(/Hash of data verified\./g) ?? []).length,
    // `with a watchdog` is how S2, S3 and P4 reset themselves over USB-OTG.
    hardReset: /Hard resetting (?:via RTS pin|with a watchdog)/.test(output),
  };
}

/**
 * The single most useful line esptool printed: the fatal error if there was
 * one, else the last line.
 */
export function fatalLine(output: string): string | undefined {
  const m = /A fatal error occurred:\s*(.+)/.exec(output);
  if (m?.[1]) return m[1].trim();
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1];
}

export interface FailureContext {
  port: string;
  operation: 'flash' | 'erase' | 'chip-info';
  /** For the "lower the baud rate" advice. */
  baud?: number;
  exitCode: number | null;
  display: string;
  /** The port is the chip's own USB (Espressif vendor id), not a bridge. */
  nativeUsb?: boolean;
  /** The ROM-loader retry (`--no-stub --before usb-reset`) was already made and failed too. */
  romLoaderTried?: boolean;
}

/**
 * The two lines esptool prints when the stub (or the sync after it) gets no
 * answer. On an ESP32-C3 over its own USB-Serial-JTAG the stub's USB device
 * restarts under esptool and the port goes quiet; talking only to the ROM
 * loader does not have that problem. Recorded in test/fixtures/esptool/native-usb.
 */
export function isStubSilence(output: string): boolean {
  return /No serial data received|Unable to verify flash chip connection/.test(output);
}

/**
 * The ROM loader implements only the read/write commands, so a whole-chip erase
 * needs the stub. esptool 4.6 says "ESP32-C3 ROM does not support function
 * erase_flash." (test/fixtures/esptool/4.6.0/darwin/erase-flash-rom-unsupported).
 */
export function romCannotErase(
  port: string,
  why: 'asked' | 'stub-silent' | 'esptool',
): EmbeddedError {
  const reason = {
    asked: 'noStub was set, and the ROM loader has no erase command.',
    'stub-silent':
      'the flasher stub, which erase needs, gets no serial data on this native-USB port, and the ROM loader has no erase command to fall back on.',
    esptool: 'esptool reports the ROM loader does not support erase_flash.',
  }[why];
  return new EmbeddedError(
    'TOOL_FAILED',
    `Cannot erase the flash on ${port}: ${reason} Nothing was erased.`,
    {
      hint: 'Writing works without the stub; erasing does not.',
      remediation: [
        'To clear specific regions, call esp_flash with images (and noStub: true): it overwrites exactly the regions it is given, so write 0xFF-filled files over what you want gone.',
        `For a true full erase, put the chip into download mode by hand (hold BOOT, press and release EN/RESET, then release BOOT), run port_list for the port it now shows, then call esp_erase_flash on it with before: "no-reset" and without noStub.`,
        'On a board with two USB sockets, the one labelled UART goes through a bridge chip and runs the stub reliably.',
      ],
      details: { port, operation: 'erase', reason: why },
    },
  );
}

const ROM_LOADER_STEP =
  'On a chip with its own USB, call again with noStub: true: it skips the flasher stub and talks to the ROM loader, which survives the USB re-enumeration the stub triggers.';

const HOLD_BOOT =
  'Hold the BOOT (IO0) button, press and release EN/RESET, then release BOOT, and call again: that forces download mode by hand.';

const CONNECT_STEPS = [
  HOLD_BOOT,
  'Use a USB cable that carries data; many cables only charge.',
  'Close anything else using the port (Arduino IDE serial monitor, PuTTY, another MCP host).',
  'Some boards need a 10 uF capacitor between EN and GND for auto-reset to work.',
];

/**
 * A chip on its own USB has no DTR/RTS wired to EN and IO0, so the reset that
 * works over a bridge cannot always work, and download mode can be a different
 * USB device from the running firmware: the port may change name in between.
 */
const NATIVE_USB_STEPS = [
  `${HOLD_BOOT} Run port_list afterwards: in download mode the chip can appear under a different port.`,
  'With the chip held in download mode, call again with before: "no-reset" and after: "no-reset" on the port it now shows, then press RESET to run the firmware.',
  'On a board with two USB sockets, the one labelled UART goes through a bridge chip, which resets reliably.',
];

/**
 * Maps esptool's failure text to an error a person can act on.
 *
 * Ordered from most to least specific: "Wrong boot mode" also contains
 * "Failed to connect", and the boot-mode advice is the more precise.
 */
export function classifyEsptoolFailure(output: string, ctx: FailureContext): EmbeddedError {
  const fatal = fatalLine(output) ?? `esptool exited with code ${ctx.exitCode}.`;
  const base = {
    stderrTail: output,
    details: { port: ctx.port, command: ctx.display, exitCode: ctx.exitCode },
  };
  const has = (re: RegExp) => re.test(output);

  if (ctx.operation === 'erase') {
    if (has(/ROM does not support function erase_flash/i))
      return romCannotErase(ctx.port, 'esptool');
    if (ctx.nativeUsb && isStubSilence(output)) return romCannotErase(ctx.port, 'stub-silent');
  }

  // argparse (v4) and click (v5) reject a chip the installed esptool predates
  // before touching the port. v5 draws a box and wraps, so the wording can span lines.
  const unknownChip =
    /argument --chip(?:\/-c)?: invalid choice: '([^']+)'/.exec(output)?.[1] ??
    /Invalid value for '--chip'[\s\S]{0,40}?'([^']+)'\s+\|?\s*is\s+not\s+one\s+of/.exec(
      output,
    )?.[1];
  if (unknownChip) {
    return new EmbeddedError(
      'VERSION_MISMATCH',
      `This esptool does not know the chip \`${unknownChip}\`.`,
      {
        ...base,
        remediation: [
          'Omit `chip` to let esptool detect the part, if it can.',
          'Newer chips need a newer esptool: 4.12 and 5.x cover every chip ESP-IDF 5.5 supports. Update it, or point ESPTOOL_PATH at a newer one, then call esp_doctor with refresh: true.',
        ],
      },
    );
  }

  // Only POSIX says this; on Windows a port held elsewhere reads "Access is denied".
  if (has(/Permission denied/)) {
    return new EmbeddedError('PERMISSION_DENIED', `This user may not open ${ctx.port}.`, {
      ...base,
      hint: fatal,
      remediation: [
        'On Linux, add yourself to the group that owns the port, then log out and back in: sudo usermod -aG dialout "$USER" (the group is uucp on Arch; ls -l on the port shows it).',
        'If the device node comes and goes, install the udev rules for the board or disable ModemManager, which can claim new serial ports.',
      ],
    });
  }

  if (has(/Could not open \S+, the port is busy or doesn't exist/) || has(/could not open port/i)) {
    if (has(/FileNotFoundError|cannot find the file|No such file or directory/)) {
      return new EmbeddedError('PORT_NOT_FOUND', `${ctx.port} does not exist.`, {
        ...base,
        remediation: [
          'Run port_list to see the serial ports that exist now; the board may have re-enumerated under a new name.',
          'If the board is plugged in but has no port, run embedded_doctor: a missing USB-serial driver (CP210x, CH340) is the usual cause on Windows.',
        ],
        retryable: true,
      });
    }
    return new EmbeddedError('PORT_BUSY_EXTERNAL', `${ctx.port} is open in another program.`, {
      ...base,
      hint: fatal,
      remediation: [
        'Close the other program using the port: Arduino IDE or PlatformIO serial monitor, PuTTY, a terminal running idf.py monitor, or another MCP host.',
        'A serial session opened through this server is paused automatically; this is a different program.',
      ],
      retryable: true,
    });
  }

  if (has(/Wrong boot mode detected/)) {
    return new EmbeddedError('BOOT_MODE', 'The chip answered but is not in download mode.', {
      ...base,
      hint: fatal,
      remediation: ctx.nativeUsb
        ? NATIVE_USB_STEPS
        : CONNECT_STEPS.slice(0, 1).concat(
            'If it happens every time, the board auto-reset circuit (DTR/RTS to EN/IO0) is missing or faulty; keep using the BOOT button.',
          ),
      retryable: true,
    });
  }

  if (has(/This chip is (\S+), not (\S+)/)) {
    const m = /This chip is (\S+), not (\S+?)\./.exec(output);
    return new EmbeddedError(
      'BOARD_MISMATCH',
      `The connected chip is ${m?.[1] ?? 'a different model'}, not ${m?.[2] ?? 'the one requested'}.`,
      {
        ...base,
        remediation: [
          'Run esp_set_target with the connected chip and rebuild with esp_build, or flash a build made for this chip.',
          'Omit `chip` to let esptool detect it.',
        ],
      },
    );
  }

  // Never answered with --force: that writes firmware the ROM refuses to boot.
  const revision = /requires chip revision[^\n]*?\(this chip is revision [^)]*\)/.exec(output)?.[0];
  if (revision) {
    return new EmbeddedError(
      'BOARD_MISMATCH',
      `The firmware does not suit this chip's silicon: it ${revision}.`,
      {
        ...base,
        remediation: [
          'Lower the minimum revision to match the chip (CONFIG_ESP32<chip>_REV_MIN, under Chip revision in menuconfig) and rebuild. Early ESP32-P4 and ESP32-C5 silicon is the usual case.',
          'esp_chip_info reports the chip revision.',
        ],
      },
    );
  }
  const foreign = /(\S+) is not an (ESP\S+) image\b/.exec(output);
  if (foreign) {
    return new EmbeddedError(
      'BOARD_MISMATCH',
      `${foreign[1]} was built for a different chip, not the ${foreign[2]} on ${ctx.port}.`,
      {
        ...base,
        remediation: [
          'Run esp_set_target with the connected chip and rebuild, or flash a build made for it.',
        ],
      },
    );
  }

  if (
    has(/Failed to connect to|No serial data received|Could not connect to an Espressif device/)
  ) {
    return new EmbeddedError('TARGET_NOT_FOUND', `No ESP chip answered on ${ctx.port}.`, {
      ...base,
      hint: fatal,
      remediation: [
        ...(ctx.nativeUsb
          ? [
              // Before the BOOT button: it is the fix that worked on real hardware, and costs nothing.
              ...(ctx.romLoaderTried ? [] : [ROM_LOADER_STEP]),
              ...NATIVE_USB_STEPS,
              ...CONNECT_STEPS.slice(1),
            ]
          : CONNECT_STEPS),
        'Check that this port is the ESP board: port_list shows the USB bridge (CP210x, CH340, or Espressif native USB) behind each port.',
      ],
      retryable: true,
    });
  }

  if (has(/will not fit in|does not fit in|exceeds/)) {
    return new EmbeddedError('SIZE_OVERFLOW', fatal, {
      ...base,
      remediation: [
        'The image is larger than the flash chip. Check the flash size with esp_chip_info and the project setting CONFIG_ESPTOOLPY_FLASHSIZE.',
      ],
    });
  }

  if (has(/MD5 of file does not match|verify failed|Verification failed/i)) {
    return new EmbeddedError('VERIFY_FAILED', 'The flash contents did not match after writing.', {
      ...base,
      remediation: [
        'Try again at a lower baud rate (e.g. baud: 115200).',
        'A failing verify that repeats points to a power or cable problem, or worn flash.',
      ],
      retryable: true,
    });
  }

  if (
    has(
      /Timed out waiting for packet|Invalid head of packet|Packet content transfer stopped|serial exception|Serial data stream stopped|device reports readiness to read but returned no data|ClearCommError failed|Write timeout|Protocol error/i,
    )
  ) {
    return new EmbeddedError('FLASH_FAILED', 'The serial link failed during the transfer.', {
      ...base,
      hint: fatal,
      remediation: [
        `Retry at a lower baud rate${ctx.baud && ctx.baud > 115_200 ? ` than ${ctx.baud}` : ''}, e.g. baud: 115200.`,
        'Use a shorter or better USB cable, and avoid unpowered hubs.',
        'On native-USB chips (ESP32-S2, S3, C3, C6 and later) the port can drop across reset; run port_list and retry on the port it comes back as.',
      ],
      retryable: true,
    });
  }

  if (has(/Active security features detected|Secure Download Mode|flash encryption/i)) {
    return new EmbeddedError(
      'NEVER_ALLOWED',
      'The chip has security features enabled, and this server will not override them.',
      {
        ...base,
        hint: fatal,
        remediation: [
          'Secure boot or flash encryption is on. Use Espressif tools directly, deliberately, if you mean to work with it.',
        ],
      },
    );
  }

  return new EmbeddedError(
    ctx.operation === 'flash' ? 'FLASH_FAILED' : 'TOOL_FAILED',
    `esptool failed: ${fatal}`,
    {
      ...base,
      remediation: [
        "Read stderrTail for esptool's own explanation.",
        'Run esp_doctor to check the esptool installation and the port.',
      ],
    },
  );
}
