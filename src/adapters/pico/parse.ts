/**
 * Reading picotool's output.
 *
 * [R] picotool has no JSON output and no `list` command: `picotool info` is what
 * finds devices. These parsers come from the format strings in `main.cpp` and the
 * samples in its README, with fixtures transcribed from both, because no picotool
 * has been run here. Treat them as the first thing to re-check against a real one.
 *
 * Three facts from the source shape this:
 *   - Everything, errors included, goes to stdout. `ERROR:` prefixes a failure.
 *   - One device prints no header at all; several print `<chip> device at bus N,
 *     address M:` above a row of dashes.
 *   - Exit codes are negative (`ERROR_NO_DEVICE` is -7), which an OS reports as 249
 *     or a large unsigned number, so only zero versus non-zero is meaningful.
 *
 * Long lines are wrapped to the terminal by picotool's formatter, so messages are
 * matched on whitespace-collapsed text rather than line by line.
 */

export interface PicotoolDevice {
  chip?: string;
  bus?: number;
  address?: number;
  /** Section title, such as `Device Information`, to its fields. */
  sections: Record<string, Record<string, string>>;
}

export type BlockedReason =
  | 'bootsel-no-access'
  | 'stdio-no-access'
  | 'stdio-running'
  | 'picoprobe'
  | 'micropython';

/** A device picotool can see but cannot use, which is the useful half of a failure. */
export interface BlockedDevice {
  chip: string;
  bus: number;
  address: number;
  reason: BlockedReason;
}

export interface InfoListing {
  devices: PicotoolDevice[];
  blocked: BlockedDevice[];
}

const SECTION = /^(?:[A-Z][A-Za-z]* )+Information$|^Partition \d+$/;
const HEADER = /^(\S+) device at bus (\d+), address (\d+):$/;
const FIELD = /^\s+([^:]+):\s+(.*)$/;

export function parseInfo(stdout: string): InfoListing {
  const devices: PicotoolDevice[] = [];
  let device: PicotoolDevice | undefined;
  let section: Record<string, string> | undefined;
  let lastKey: string | undefined;

  const open = (extra: Partial<PicotoolDevice> = {}): PicotoolDevice => {
    const fresh: PicotoolDevice = { sections: {}, ...extra };
    devices.push(fresh);
    return fresh;
  };

  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const header = HEADER.exec(line);
    if (header?.[1]) {
      device = open({
        chip: header[1],
        bus: Number(header[2]),
        address: Number(header[3]),
      });
      section = undefined;
      continue;
    }
    if (SECTION.test(line)) {
      device ??= open();
      section = {};
      device.sections[line] = section;
      lastKey = undefined;
      continue;
    }
    if (!section) continue;
    const field = FIELD.exec(line);
    if (field?.[1] && field[2] !== undefined) {
      lastKey = field[1].trim();
      section[lastKey] = field[2].trim();
    } else if (lastKey && /^\s+\S/.test(line)) {
      // `features` lists one item per line under its own key.
      section[lastKey] = `${section[lastKey]}, ${line.trim()}`;
    }
  }

  for (const entry of devices) {
    entry.chip ??= entry.sections['Device Information']?.type;
  }
  return { devices, blocked: parseBlocked(stdout) };
}

const BLOCKED_PHRASES: ReadonlyArray<[RegExp, BlockedReason]> = [
  [/appears to be in BOOTSEL mode, but picotool was unable to connect/, 'bootsel-no-access'],
  [/appears to have a USB serial connection, but picotool was unable/, 'stdio-no-access'],
  [/appears to have a USB serial connection, so consider/, 'stdio-running'],
  [/appears to be an RP-series PicoProbe/, 'picoprobe'],
  [/appears to be an RP-series MicroPython/, 'micropython'],
];

function parseBlocked(stdout: string): BlockedDevice[] {
  const text = stdout.replace(/\s+/g, ' ');
  const out: BlockedDevice[] = [];
  for (const part of text.split(/(?=\b\S+ device at bus \d+, address \d+ appears)/)) {
    const head = /^(\S+) device at bus (\d+), address (\d+) appears/.exec(part);
    if (!head?.[1]) continue;
    const reason = BLOCKED_PHRASES.find(([pattern]) => pattern.test(part))?.[1];
    if (!reason) continue;
    out.push({ chip: head[1], bus: Number(head[2]), address: Number(head[3]), reason });
  }
  return out;
}

export type PicotoolFailureKind =
  | 'no-device'
  | 'multiple-devices'
  | 'too-big'
  | 'verify-failed'
  | 'not-executable-image'
  | 'usb-error'
  | 'incompatible'
  | 'unknown';

export interface PicotoolFailure {
  kind: PicotoolFailureKind;
  message: string;
}

const FAILURES: ReadonlyArray<[RegExp, PicotoolFailureKind]> = [
  [/no accessible .*BOOTSEL mode/i, 'no-device'],
  [/requires a single RP-series device|requires a single rebootable/i, 'multiple-devices'],
  [/too big to fit in/i, 'too-big'],
  [/did not match the (?:saved )?file/i, 'verify-failed'],
  [/does not contain a valid RP2 executable image/i, 'not-executable-image'],
  [
    /Unable to connect to device|Failed to initialise libUSB|Communication with .* failed/i,
    'usb-error',
  ],
  [/cannot be used with a|cannot be loaded|not compatible/i, 'incompatible'],
];

export function classifyFailure(stdout: string, stderr = ''): PicotoolFailure {
  const text = `${stdout}\n${stderr}`.replace(/\s+/g, ' ').trim();
  const kind = FAILURES.find(([pattern]) => pattern.test(text))?.[1] ?? 'unknown';
  const error = /ERROR: (.*?)(?= ERROR:|$)/.exec(text)?.[1];
  return { kind, message: error ?? text.slice(0, 400) };
}

/** Whether the output carries a failure even if the exit status said otherwise. */
export function hasErrorLine(stdout: string): boolean {
  return /^ERROR:/m.test(stdout);
}

/** From `load_command::execute`: printed after `-x` starts the new firmware. */
export function loadRebooted(stdout: string): boolean {
  return /The device was rebooted to start the application/.test(stdout);
}

/** The tool's own warning, kept so nothing it said is hidden from the caller. */
export function warningLines(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('WARNING:'))
    .map((line) => line.trim());
}

export function outputTail(stdout: string, lines = 12): string {
  // A progress bar redraws with carriage returns, so only the final state survives.
  return stdout
    .split(/\r?\n/)
    .map((line) => line.split('\r').pop() ?? '')
    .filter((line) => line.trim().length > 0)
    .slice(-lines)
    .join('\n');
}
