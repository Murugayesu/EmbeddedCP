/**
 * Reading the output of the fixed info script.
 *
 * [R] The formats of `/proc/device-tree/model`, `vcgencmd` and the config.txt
 * settings come from Raspberry Pi's documentation. No Pi has been used here, and
 * the fixtures these parsers are tested against are hand-written.
 *
 * Everything parsed here came from another machine, so it is treated as data and
 * bounded: a value that does not fit its shape is dropped, never interpreted.
 */

export type Sections = Map<string, string[]>;

export function parseSections(stdout: string): Sections {
  const sections: Sections = new Map();
  let current: string[] | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const name = /^@@([a-z]+)$/.exec(line)?.[1];
    if (name !== undefined) {
      current = [];
      sections.set(name, current);
    } else if (line.length > 0) {
      current?.push(line);
    }
  }
  return sections;
}

export type PiFamily = 'Pi 5' | 'Pi 4' | 'Pi 3' | 'Pi Zero 2 W' | 'other Raspberry Pi' | 'not a Pi';

export function piFamily(model: string | undefined): PiFamily {
  if (!model?.startsWith('Raspberry Pi')) return 'not a Pi';
  if (/^Raspberry Pi Zero 2/.test(model)) return 'Pi Zero 2 W';
  if (/^Raspberry Pi 5\b/.test(model)) return 'Pi 5';
  if (/^Raspberry Pi (?:4|Compute Module 4)\b/.test(model)) return 'Pi 4';
  if (/^Raspberry Pi (?:3|Compute Module 3)\b/.test(model)) return 'Pi 3';
  return 'other Raspberry Pi';
}

export interface OsRelease {
  prettyName?: string;
  id?: string;
  versionId?: string;
  codename?: string;
}

export function parseOsRelease(lines: readonly string[]): OsRelease {
  const values = new Map<string, string>();
  for (const line of lines) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    if (match?.[1] && match[2] !== undefined) {
      values.set(match[1], match[2].replace(/^"(.*)"$/, '$1'));
    }
  }
  const out: OsRelease = {};
  const prettyName = values.get('PRETTY_NAME');
  const id = values.get('ID');
  const versionId = values.get('VERSION_ID');
  const codename = values.get('VERSION_CODENAME');
  if (prettyName) out.prettyName = prettyName;
  if (id) out.id = id;
  if (versionId) out.versionId = versionId;
  if (codename) out.codename = codename;
  return out;
}

/** `temp=42.8'C` */
export function parseTemperature(lines: readonly string[]): number | undefined {
  const value = /^temp=(-?\d+(?:\.\d+)?)'C$/.exec(lines[0]?.trim() ?? '')?.[1];
  return value === undefined ? undefined : Number(value);
}

export interface ThrottleState {
  raw: string;
  /** True when nothing has gone wrong since boot. */
  healthy: boolean;
  /** What is limiting the Pi this moment. */
  now: string[];
  /** What has happened at some point since boot. */
  sinceBoot: string[];
}

const THROTTLE_CONDITIONS = [
  'under-voltage',
  'ARM frequency capped',
  'throttled',
  'soft temperature limit',
];

/** `throttled=0x50005`. Bits 0 to 3 mean now, and bits 16 to 19 the same since boot. */
export function parseThrottled(lines: readonly string[]): ThrottleState | undefined {
  const raw = /^throttled=(0x[0-9a-fA-F]+)$/.exec(lines[0]?.trim() ?? '')?.[1];
  if (raw === undefined) return undefined;
  const value = Number.parseInt(raw, 16);
  const bits = (offset: number) =>
    THROTTLE_CONDITIONS.filter((_, i) => (value >> (offset + i)) & 1);
  const now = bits(0);
  const sinceBoot = bits(16);
  return { raw, healthy: now.length === 0 && sinceBoot.length === 0, now, sinceBoot };
}

export interface MemoryFacts {
  totalKb?: number;
  availableKb?: number;
}

export function parseMemory(lines: readonly string[]): MemoryFacts {
  const read = (key: string) => {
    const line = lines.find((l) => l.startsWith(`${key}:`));
    const value = line === undefined ? undefined : /(\d+)\s*kB/.exec(line)?.[1];
    return value === undefined ? undefined : Number(value);
  };
  const totalKb = read('MemTotal');
  const availableKb = read('MemAvailable');
  return {
    ...(totalKb !== undefined ? { totalKb } : {}),
    ...(availableKb !== undefined ? { availableKb } : {}),
  };
}

export interface DiskFacts {
  totalKb: number;
  usedKb: number;
  availableKb: number;
  usedPercent: number;
}

/**
 * The POSIX `df -kP` row: filesystem, blocks, used, available, capacity, mount.
 *
 * Read from the right, because the filesystem column can contain spaces (seen for
 * real from Git for Windows' `df`, whose root is under `C:/Program Files`).
 */
export function parseDisk(lines: readonly string[]): DiskFacts | undefined {
  const row = /\s(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+\/$/.exec(lines[lines.length - 1] ?? '');
  if (!row) return undefined;
  return {
    totalKb: Number(row[1]),
    usedKb: Number(row[2]),
    availableKb: Number(row[3]),
    usedPercent: Number(row[4]),
  };
}

export interface InterfaceState {
  /** A device node exists right now. */
  enabled: boolean;
  /** What config.txt asks for. Null when no config.txt could be read. */
  configured: boolean | null;
}

export interface InterfaceFacts {
  uart: InterfaceState;
  i2c: InterfaceState;
  spi: InterfaceState;
}

/**
 * Device nodes decide `enabled`, since they show what the running kernel set up.
 * The two can differ: config.txt only applies at boot, so `configured` with no
 * device means a reboot is pending. `/dev/ttyAMA0` is not evidence of a UART: on a
 * Pi with Bluetooth it exists anyway, so `/dev/serial0` is the alias used.
 */
export function parseInterfaces(
  devices: readonly string[],
  config: readonly string[],
): InterfaceFacts {
  const readable = config.some((line) => line.startsWith('file='));
  const lines = config.map((line) => line.trim());
  const configured = (pattern: RegExp) => (readable ? lines.some((l) => pattern.test(l)) : null);
  return {
    uart: {
      enabled: devices.some((d) => d === '/dev/serial0'),
      configured: configured(/^enable_uart=1\b/),
    },
    i2c: {
      enabled: devices.some((d) => d.startsWith('/dev/i2c-')),
      configured: configured(/^dtparam=(?:i2c_arm|i2c)=on\b/),
    },
    spi: {
      enabled: devices.some((d) => d.startsWith('/dev/spidev')),
      configured: configured(/^dtparam=spi=on\b/),
    },
  };
}
