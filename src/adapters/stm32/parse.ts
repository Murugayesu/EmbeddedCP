/**
 * Reading STM32_Programmer_CLI's human-oriented output.
 *
 * The CLI has no machine-readable mode, so this parses its `Key : Value` text.
 * The no-probe shapes are real captures from 2.22.0; the shapes with a probe
 * and a target attached are documentation-derived (see the fixtures README)
 * and every parser here is written to degrade, not throw, when a line differs:
 * an unknown key is kept verbatim, a missing one is simply absent.
 */

import type { RdpScheme } from './devices.js';

export interface StLinkFirmware {
  raw: string;
  /** 2 or 3: the ST-Link hardware generation. */
  generation?: number;
  /** The debug (JTAG/SWD) firmware revision, `J45` in `V2J45M31`. */
  debugVersion?: number;
  /**
   * Whether this ST-Link has a virtual COM port. Inferred: V2-1 firmware (on
   * Nucleo and Discovery boards) carries an `M` (mass storage and VCP)
   * component, the standalone V2 dongle an `S` (SWIM) one and no VCP, and
   * every V3 has one.
   */
  hasVcp?: boolean;
}

export interface StLinkProbe {
  index: number;
  serial: string;
  firmware?: StLinkFirmware;
  boardName?: string;
  accessPort?: number;
  /** Every `Key : Value` line of the block, verbatim, for anything not modelled. */
  fields: Record<string, string>;
}

export interface ProbeListing {
  probes: StLinkProbe[];
  /** True when the CLI said outright that no ST-Link is attached. */
  noneDetected: boolean;
}

const KEY_VALUE = /^\s*([A-Za-z][A-Za-z0-9 ._/-]*?)\s*:\s*(.*?)\s*$/;

/** The CLI ends lines with CRLF on Windows (verified), LF elsewhere. */
export function lines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n');
}

/** Parses `-l st-link`. Verified against 2.22.0 with no probe; [R] the populated shape. */
export function parseProbeList(stdout: string): ProbeListing {
  const noneDetected = /No ST-?Link detected/i.test(stdout);
  const probes: StLinkProbe[] = [];
  let current: { index: number; fields: Record<string, string> } | undefined;

  const flush = () => {
    if (!current) return;
    const probe = toProbe(current.index, current.fields);
    if (probe) probes.push(probe);
    current = undefined;
  };

  for (const line of lines(stdout)) {
    const header = /ST-?Link Probe\s+(\d+)\s*:/i.exec(line);
    if (header) {
      flush();
      current = { index: Number(header[1]), fields: {} };
      continue;
    }
    if (!current) continue;
    if (/^\s*-{5,}/.test(line) || line.trim().startsWith('=====')) {
      flush();
      continue;
    }
    const kv = KEY_VALUE.exec(line);
    if (kv?.[1] && kv[2] !== undefined) current.fields[kv[1]] = kv[2];
  }
  flush();
  return { probes, noneDetected: noneDetected && probes.length === 0 };
}

function toProbe(index: number, fields: Record<string, string>): StLinkProbe | undefined {
  const serial = pick(fields, /^ST-?LINK SN$/i) ?? pick(fields, /\bSN\b|serial/i);
  if (!serial) return undefined;
  const probe: StLinkProbe = { index, serial, fields };
  const fw = pick(fields, /^ST-?LINK FW$/i) ?? pick(fields, /\bFW\b|firmware/i);
  if (fw) probe.firmware = parseFirmware(fw);
  const board = pick(fields, /^Board/i);
  if (board && board !== '--') probe.boardName = board;
  const ap = pick(fields, /Access Port/i);
  if (ap !== undefined && /^\d+$/.test(ap)) probe.accessPort = Number(ap);
  return probe;
}

function pick(fields: Record<string, string>, key: RegExp): string | undefined {
  for (const [k, v] of Object.entries(fields)) {
    if (key.test(k) && v.length > 0) return v;
  }
  return undefined;
}

export function parseFirmware(raw: string): StLinkFirmware {
  const out: StLinkFirmware = { raw };
  const m = /^V(\d)J(\d+)(.*)$/i.exec(raw.trim());
  if (!m) return out;
  out.generation = Number(m[1]);
  out.debugVersion = Number(m[2]);
  const rest = (m[3] ?? '').toUpperCase();
  if (out.generation >= 3) out.hasVcp = true;
  else if (rest.includes('M')) out.hasVcp = true;
  else if (rest.includes('S')) out.hasVcp = false;
  return out;
}

export interface DfuDevice {
  /** The name to pass as `port`, lowercased: `usb1`. */
  port: string;
  serial?: string;
  productId?: string;
  deviceId?: string;
  firmware?: string;
}

/**
 * Parses `-l usb`. The empty answer is a real capture; the populated block is
 * written from ST's documented output and has not been seen. [R]
 */
export function parseDfuList(stdout: string): DfuDevice[] {
  const out: DfuDevice[] = [];
  let current: DfuDevice | undefined;
  for (const line of lines(stdout)) {
    const kv = KEY_VALUE.exec(line);
    if (!kv?.[1] || !kv[2]) continue;
    const key = kv[1].toLowerCase();
    if (key === 'device index') {
      current = { port: kv[2].toLowerCase() };
      out.push(current);
    } else if (current) {
      if (key === 'serial number') current.serial = kv[2];
      if (key === 'product id') current.productId = kv[2];
      if (key === 'device id') current.deviceId = kv[2];
      if (key === 'firmware version') current.firmware = kv[2];
    }
  }
  return out;
}

export interface DeviceInfo {
  probeSerial?: string;
  probeFirmware?: string;
  board?: string;
  /** Target voltage as the probe measured it. Near zero means the target is unpowered. */
  voltage?: number;
  swdFrequencyKHz?: number;
  connectMode?: string;
  resetMode?: string;
  deviceId?: string;
  revision?: string;
  deviceName?: string;
  flashSizeBytes?: number;
  deviceType?: string;
  cpu?: string;
  bootloaderVersion?: string;
  /** Unindented `Key : Value` lines, verbatim. */
  fields: Record<string, string>;
}

/**
 * Parses the connection banner `-c` prints. Only unindented lines count: the
 * option-byte listing that may follow is indented and parsed separately.
 * [R] Written from documented output; no target has been attached here yet.
 */
export function parseDeviceInfo(stdout: string): DeviceInfo {
  const fields: Record<string, string> = {};
  for (const line of lines(stdout)) {
    if (/^\s/.test(line) || /^(Error|Warning)\b/i.test(line)) continue;
    const kv = KEY_VALUE.exec(line);
    if (kv?.[1] && kv[2]) fields[kv[1]] = kv[2];
  }

  const info: DeviceInfo = { fields };
  const set = <K extends keyof DeviceInfo>(key: K, value: DeviceInfo[K] | undefined) => {
    if (value !== undefined) info[key] = value;
  };
  set('probeSerial', pick(fields, /^ST-?LINK SN$/i));
  set('probeFirmware', pick(fields, /^ST-?LINK FW$/i));
  const board = pick(fields, /^Board/i);
  if (board && board !== '--') info.board = board;
  set('voltage', number(pick(fields, /^Voltage$/i)));
  set('swdFrequencyKHz', number(pick(fields, /freq/i)));
  set('connectMode', pick(fields, /^Connect mode$/i));
  set('resetMode', pick(fields, /^Reset mode$/i));
  // The UART bootloader names it `Chip ID`. [R]
  set('deviceId', pick(fields, /^Device ID$/i) ?? pick(fields, /^Chip ID$/i));
  set('revision', pick(fields, /^Revision ID$/i));
  set('deviceName', pick(fields, /^Device name$/i));
  set('flashSizeBytes', sizeInBytes(pick(fields, /^Flash size$/i)));
  set('deviceType', pick(fields, /^Device type$/i));
  set('cpu', pick(fields, /^Device CPU$/i));
  set('bootloaderVersion', pick(fields, /^BL Version$/i));
  return info;
}

function number(text: string | undefined): number | undefined {
  const m = /(-?\d+(?:\.\d+)?)/.exec(text ?? '');
  return m?.[1] === undefined ? undefined : Number(m[1]);
}

function sizeInBytes(text: string | undefined): number | undefined {
  const m = /(\d+(?:\.\d+)?)\s*(K|M)?B/i.exec(text ?? '');
  if (!m?.[1]) return undefined;
  const unit = (m[2] ?? '').toUpperCase();
  const scale = unit === 'M' ? 1024 * 1024 : unit === 'K' ? 1024 : 1;
  return Math.round(Number(m[1]) * scale);
}

export interface OptionByte {
  name: string;
  value: string;
  description?: string;
}

export type RdpLevel = 0 | 0.5 | 1 | 2;

export interface ReadoutProtection {
  level?: RdpLevel;
  raw: string;
  description?: string;
}

/** `     RDP          : 0xAA (Level 0, no protection)`. [R] documentation-derived. */
export function parseOptionBytes(stdout: string): OptionByte[] {
  const out: OptionByte[] = [];
  let inside = false;
  for (const line of lines(stdout)) {
    if (/OPTION BYTES BANK/i.test(line)) inside = true;
    if (!inside) continue;
    const m = /^\s+([A-Za-z][A-Za-z0-9_]*)\s*:\s*(0x[0-9A-Fa-f]+)\s*(?:\((.*)\))?\s*$/.exec(line);
    if (!m?.[1] || !m[2]) continue;
    const entry: OptionByte = { name: m[1], value: m[2] };
    if (m[3]) entry.description = m[3].trim();
    out.push(entry);
  }
  return out;
}

/**
 * The readout-protection level, from the CLI's own wording when present and
 * from the byte otherwise.
 *
 * The encodings differ by family, per the value tables in CubeProgrammer's
 * database: most use 0xAA/0xCC; the F1 has 0xA5 and no level 2; TrustZone parts
 * (L5, U5, U3, WBA) add level 0.5 at 0x55; C5 uses 0xED/0x72/0xD1; and WB0 and
 * WL3 use 0xFF for open and 0xAA for protected, the reverse of everyone else.
 * Passing the device's scheme is what keeps 0xAA from being read as "open" there.
 */
export function readoutProtection(
  bytes: OptionByte[],
  scheme?: RdpScheme,
): ReadoutProtection | undefined {
  const rdp = bytes.find((b) => /^RDP(_LEVEL)?$/i.test(b.name));
  if (!rdp) return undefined;
  const out: ReadoutProtection = { raw: rdp.value };
  if (rdp.description) out.description = rdp.description;
  const worded = /Level\s*(0\.5|[012])/i.exec(rdp.description ?? '');
  if (worded?.[1]) {
    out.level = Number(worded[1]) as RdpLevel;
    return out;
  }
  if (/not read-protected/i.test(rdp.description ?? '')) {
    out.level = 0;
    return out;
  }
  const value = Number.parseInt(rdp.value, 16);
  if (Number.isNaN(value)) return out;
  out.level = levelFromByte(value, scheme);
  return out;
}

function levelFromByte(value: number, scheme: RdpScheme | undefined): RdpLevel {
  switch (scheme) {
    case 'f1':
      return value === 0xa5 || value === 0 ? 0 : 1;
    case 'wb0':
      if (value === 0xff || value === 0xffffffff || value === 0) return 0;
      return value === 0xabacabad ? 2 : 1;
    case 'c5':
      if (value === 0xed) return 0;
      return value === 0x72 || value === 0xd1 ? 2 : 1;
    case 'tz':
      if (value === 0x55) return 0.5;
      return value === 0xaa ? 0 : value === 0xcc ? 2 : 1;
    default:
      if (value === 0xaa || value === 0xa5) return 0;
      return value === 0xcc ? 2 : 1;
  }
}

export interface ProductState {
  raw: string;
  /** False once debug access is restricted. */
  open: boolean;
  description?: string;
}

/**
 * H5, H7R/S and V8 have no RDP option byte: they use a product state instead,
 * so a chip with no RDP line is not necessarily unprotected. The open value is
 * 0xED on H5/V8 and 0x39 on H7R/S, per CubeProgrammer's database.
 */
export function productState(bytes: OptionByte[]): ProductState | undefined {
  const state = bytes.find((b) => /^PRODUCT_STATE$/i.test(b.name));
  if (!state) return undefined;
  const value = Number.parseInt(state.value, 16);
  const out: ProductState = { raw: state.value, open: value === 0xed || value === 0x39 };
  if (state.description) out.description = state.description;
  return out;
}

export interface DownloadSummary {
  /** Set when the CLI reported a successful read-back comparison. */
  verified: boolean;
  resetPerformed: boolean;
  elapsed?: string;
  sizeText?: string;
  address?: string;
}

/** [R] Lines from ST's documented download log; absence only means less detail. */
export function parseDownload(stdout: string): DownloadSummary {
  const summary: DownloadSummary = {
    verified: /verified successfully/i.test(stdout),
    resetPerformed: /reset is performed|MCU Reset/i.test(stdout),
  };
  const elapsed = /Time elapsed during download operation:\s*(\S+)/i.exec(stdout)?.[1];
  if (elapsed) summary.elapsed = elapsed;
  const size = /^\s*Size\s*:\s*(.+?)\s*$/im.exec(stdout)?.[1];
  if (size) summary.sizeText = size;
  const address = /^\s*Address\s*:\s*(0x[0-9A-Fa-f]+)/im.exec(stdout)?.[1];
  if (address) summary.address = address;
  return summary;
}

/** `Warning:` lines, which the CLI prints for things like an unsupported verify mode. */
export function warningLines(text: string): string[] {
  return lines(text)
    .map((l) => l.trim())
    .filter((l) => /^Warning\b/i.test(l));
}

export function errorLines(text: string): string[] {
  return lines(text)
    .map((l) => l.trim())
    .filter((l) => /^Error\b/i.test(l));
}
