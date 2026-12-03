/**
 * Asking macOS what is plugged in, including the devices with no serial node.
 *
 * Two sources, because neither alone answers the question. `ioreg` lists the
 * serial nodes that exist; `system_profiler` lists the USB devices that exist.
 * A development board present in the second and absent from the first is the
 * signature of the failure people actually hit on a Mac: on Apple silicon the
 * "Allow accessory to connect" prompt was dismissed or never accepted, or a
 * stale third-party kernel extension is claiming the device and not publishing
 * a `/dev/cu.*` node.
 *
 * `system_profiler` is asked for two data types in one run because Apple renamed
 * the USB one, and the old name does not fail: on macOS 27.2 `SPUSBDataType` is
 * gone from `-listDataTypes` and still prints an empty list and exits 0 with a
 * board attached, so a probe asking only for it reports a Mac with no USB devices.
 * `SPUSBHostDataType` holds the devices there, under different field names. Seen
 * on macOS 27.2 arm64. The older shape comes from documentation, and that an older
 * macOS tolerates the newer name is inferred from how 27.2 treats an unknown one. [R]
 *
 * The plist parser here is deliberately small and local. XML plists use six
 * element types, ioreg emits four of them, and none of that is worth a
 * dependency in a server that must install cleanly on a locked-down machine.
 */

import { EmbeddedError } from '../../errors.js';
import type { Logger } from '../../logging.js';
import type { OsInfo } from '../../os/platform.js';
import type { ProcessRunner } from '../../process/runner.js';
import { markResolved } from '../../process/runner.js';
import type { ProbedPort, ProbedUsbDevice, UsbDeviceProbe, UsbProbeResult } from '../enumerator.js';
import { normalizeId } from '../usb-ids.js';

const IOREG_PATH = '/usr/sbin/ioreg';
const SYSTEM_PROFILER_PATH = '/usr/sbin/system_profiler';
export const IOREG_ARGS = ['-r', '-c', 'IOSerialBSDClient', '-a', '-l'];
export const SYSTEM_PROFILER_ARGS = ['SPUSBHostDataType', 'SPUSBDataType', '-json'];

const IOREG_TIMEOUT_MS = 10_000;
/** system_profiler walks the whole USB tree and is routinely slower than ioreg. */
const PROFILER_TIMEOUT_MS = 20_000;
const CACHE_TTL_MS = 5_000;

const IOREG_ADVICE =
  'Run `ioreg -r -c IOSerialBSDClient -a -l` in a terminal to see whether the tool itself works.';
const PROFILER_ADVICE =
  'Run `system_profiler SPUSBHostDataType SPUSBDataType -json` in a terminal to see what it printed.';
const SYSTEM_INFORMATION_ADVICE =
  'Open System Information, USB, to check whether macOS sees the board at all.';

export type PlistValue = string | number | boolean | PlistValue[] | PlistDict;
export interface PlistDict {
  [key: string]: PlistValue;
}

interface Tag {
  name: string;
  kind: 'open' | 'close' | 'empty';
  /** Character data that appeared immediately before this tag. */
  text: string;
}

const TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9]*)[^>]*?(\/?)>/g;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Position in the token stream, threaded through the recursive descent. */
interface Cursor {
  i: number;
}
const MAX_DEPTH = 96;
const MAX_CODE_POINT = 0x10ffff;

/**
 * A USB device chooses its own strings, so `&#x110000;` can reach here, and
 * `fromCodePoint` throws on anything past Unicode's last code point. One bad
 * string must not cost the whole scan, so it stays as the text it arrived as.
 */
function codePoint(digits: string, radix: number, entity: string): string {
  const value = Number.parseInt(digits, radix);
  return Number.isInteger(value) && value <= MAX_CODE_POINT ? String.fromCodePoint(value) : entity;
}

function decodeEntities(raw: string): string {
  return raw.replace(/&(#x?[0-9A-Fa-f]+|amp|lt|gt|quot|apos);/g, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) return codePoint(body.slice(2), 16, match);
    if (body.startsWith('#')) return codePoint(body.slice(1), 10, match);
    return ENTITIES[body] ?? match;
  });
}

function tokenize(xml: string): Tag[] {
  const body = xml
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[^>]*>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const tags: Tag[] = [];
  let cursor = 0;
  TAG_RE.lastIndex = 0;
  let match = TAG_RE.exec(body);
  while (match !== null) {
    const text = decodeEntities(body.slice(cursor, match.index));
    const kind: Tag['kind'] = match[1] === '/' ? 'close' : match[3] === '/' ? 'empty' : 'open';
    tags.push({ name: match[2] ?? '', kind, text });
    cursor = match.index + match[0].length;
    match = TAG_RE.exec(body);
  }
  return tags;
}

function skipElement(tags: Tag[], cursor: Cursor, name: string): void {
  let depth = 1;
  while (cursor.i < tags.length && depth > 0) {
    const tag = tags[cursor.i];
    cursor.i += 1;
    if (!tag || tag.kind === 'empty' || tag.name !== name) continue;
    depth += tag.kind === 'open' ? 1 : -1;
  }
}

function readText(tags: Tag[], cursor: Cursor, name: string): string {
  let text = '';
  while (cursor.i < tags.length) {
    const tag = tags[cursor.i];
    cursor.i += 1;
    if (!tag) break;
    text += tag.text;
    if (tag.kind === 'close' && tag.name === name) break;
  }
  return text;
}

/** Consumes the closing tag of `name` when the cursor is sitting on it. */
function atClose(tags: Tag[], cursor: Cursor, name: string): boolean {
  const tag = tags[cursor.i];
  if (tag?.kind !== 'close' || tag.name !== name) return false;
  cursor.i += 1;
  return true;
}

function readDict(tags: Tag[], cursor: Cursor, depth: number): PlistDict {
  const out: PlistDict = {};
  while (cursor.i < tags.length && !atClose(tags, cursor, 'dict')) {
    const tag = tags[cursor.i];
    cursor.i += 1;
    if (tag?.kind !== 'open' || tag.name !== 'key') continue;
    const name = readText(tags, cursor, 'key');
    const value = readValue(tags, cursor, depth);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

function readArray(tags: Tag[], cursor: Cursor, depth: number): PlistValue[] {
  const out: PlistValue[] = [];
  while (cursor.i < tags.length && !atClose(tags, cursor, 'array')) {
    const value = readValue(tags, cursor, depth);
    if (value === undefined) break;
    out.push(value);
  }
  return out;
}

function readValue(tags: Tag[], cursor: Cursor, depth: number): PlistValue | undefined {
  const tag = tags[cursor.i];
  if (!tag || tag.kind === 'close') return undefined;
  cursor.i += 1;
  if (tag.kind === 'empty') {
    if (tag.name === 'true') return true;
    if (tag.name === 'false') return false;
    return tag.name === 'array' ? [] : tag.name === 'dict' ? {} : '';
  }
  if (depth >= MAX_DEPTH) {
    skipElement(tags, cursor, tag.name);
    return undefined;
  }
  if (tag.name === 'dict') return readDict(tags, cursor, depth + 1);
  if (tag.name === 'array') return readArray(tags, cursor, depth + 1);
  const text = readText(tags, cursor, tag.name);
  if (tag.name === 'integer' || tag.name === 'real') {
    const n = Number(text.trim());
    return Number.isFinite(n) ? n : text;
  }
  return text;
}

/** Parses an XML plist. Handles the dict, array, string, integer and boolean subset. */
export function parsePlist(xml: string): PlistValue | undefined {
  const tags = tokenize(xml);
  // The root of a plist is always a dict or an array, so the prolog and the
  // <plist> wrapper can simply be skipped past.
  const i = tags.findIndex((t) => t.kind === 'open' && (t.name === 'dict' || t.name === 'array'));
  return i < 0 ? undefined : readValue(tags, { i }, 0);
}

export interface IoregSerialNode {
  calloutDevice: string;
  dialinDevice?: string;
  ttyDevice?: string;
  vendorId?: string;
  productId?: string;
  serialNumber?: string;
  productName?: string;
}

type UsbIdentity = Omit<IoregSerialNode, 'calloutDevice' | 'dialinDevice' | 'ttyDevice'>;

const CHILDREN_KEY = 'IORegistryEntryChildren';

function isDict(value: PlistValue | undefined): value is PlistDict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: PlistValue | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** ioreg prints idVendor and idProduct as decimal integers unless asked for hex. */
function asUsbId(value: PlistValue | undefined): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return (value >>> 0).toString(16).padStart(4, '0');
  }
  return typeof value === 'string' && value.length > 0 ? normalizeId(value) : undefined;
}

/**
 * Every `/dev/cu.*` node the IORegistry knows about, with the USB identity of
 * whichever ancestor provided it.
 *
 * The identity is carried downwards during the walk rather than looked up
 * afterwards, because that is the only direction the archived registry gives:
 * a node's USB properties live on its provider, which encloses it in the XML.
 */
export function parseIoregSerialNodes(xml: string): IoregSerialNode[] {
  const out: IoregSerialNode[] = [];
  const visit = (value: PlistValue | undefined, inherited: UsbIdentity, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (Array.isArray(value)) {
      for (const child of value) visit(child, inherited, depth + 1);
      return;
    }
    if (!isDict(value)) return;
    const identity: UsbIdentity = {
      vendorId: asUsbId(value.idVendor) ?? inherited.vendorId,
      productId: asUsbId(value.idProduct) ?? inherited.productId,
      serialNumber: asString(value['USB Serial Number']) ?? inherited.serialNumber,
      productName: asString(value['USB Product Name']) ?? inherited.productName,
    };
    const callout = asString(value.IOCalloutDevice);
    if (callout) {
      out.push({
        calloutDevice: callout,
        dialinDevice: asString(value.IODialinDevice),
        ttyDevice: asString(value.IOTTYDevice),
        ...identity,
      });
    }
    visit(value[CHILDREN_KEY], identity, depth + 1);
  };
  visit(parsePlist(xml), {}, 0);
  return out;
}

export interface UsbTreeDevice {
  name: string;
  vendorId?: string;
  productId?: string;
  serialNumber?: string;
  locationId?: string;
  manufacturer?: string;
}

/** system_profiler writes `0x10c4  (Silicon Laboratories, Inc.)`, not a bare id. */
function leadingHexId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const m = /^\s*(?:0x)?([0-9a-fA-F]{1,4})\b/.exec(value);
  return m?.[1] ? normalizeId(m[1]) : undefined;
}

/** The same fact under its `SPUSBHostDataType` name or its `SPUSBDataType` name. */
function hostOrLegacy(
  node: Record<string, unknown>,
  hostKey: string,
  legacyKey: string,
): string | undefined {
  const value = node[hostKey] ?? node[legacyKey];
  return typeof value === 'string' ? value : undefined;
}

/**
 * A Mac that fills in both data types would otherwise list every device twice.
 * The location is compared as bare hex because only the old type appends ` / 1`.
 */
function deviceKey(device: UsbTreeDevice): string {
  const location = /^\s*(?:0x)?([0-9a-fA-F]+)/.exec(device.locationId ?? '')?.[1]?.toLowerCase();
  return [device.vendorId, device.productId, device.serialNumber, location].join(':');
}

export function parseSystemProfilerUsb(json: string): UsbTreeDevice[] {
  const text = json.trim();
  if (text.length === 0) return [];
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (err) {
    throw new EmbeddedError('TOOL_FAILED', 'The macOS USB inventory was not valid JSON.', {
      remediation: [PROFILER_ADVICE],
      stderrTail: text.slice(0, 500),
      cause: err,
    });
  }
  const found = new Map<string, UsbTreeDevice>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const node = value as Record<string, unknown>;
    const vendorId = leadingHexId(hostOrLegacy(node, 'USBDeviceKeyVendorID', 'vendor_id'));
    const productId = leadingHexId(hostOrLegacy(node, 'USBDeviceKeyProductID', 'product_id'));
    if (vendorId && productId) {
      const device: UsbTreeDevice = {
        name: typeof node._name === 'string' ? node._name : 'USB device',
        vendorId,
        productId,
      };
      const serialNumber = hostOrLegacy(node, 'USBDeviceKeySerialNumber', 'serial_num');
      const locationId = hostOrLegacy(node, 'USBKeyLocationID', 'location_id');
      const manufacturer = hostOrLegacy(node, 'USBDeviceKeyVendorName', 'manufacturer');
      if (serialNumber) device.serialNumber = serialNumber;
      if (locationId) device.locationId = locationId;
      if (manufacturer) device.manufacturer = manufacturer;
      const key = deviceKey(device);
      if (!found.has(key)) found.set(key, device);
    }
    visit(node._items, depth + 1);
    visit(node.SPUSBHostDataType, depth + 1);
    visit(node.SPUSBDataType, depth + 1);
  };
  visit(root, 0);
  return [...found.values()];
}

/**
 * The hex digits macOS puts in a `usbmodem` node name.
 *
 * A CDC device gets `/dev/cu.usbmodem<location><interface>`, where <location>
 * is the location id with its leading and trailing zeros removed: location
 * `0x01100000` becomes `usbmodem1101`, and a board in a Mac's own port can be a
 * single digit, as location `0x00100000` and `usbmodem101` were on a real
 * ESP32-C3. It is the only link available when the device's serial number does
 * not appear in the node name, and that C3's, a MAC address, does not.
 */
const MIN_EMBEDDED_SERIAL = 8;
const MIN_SUFFIX_SERIAL = 3;

export function locationTag(locationId: string | undefined): string | undefined {
  if (!locationId) return undefined;
  const hex = /^\s*(?:0x)?([0-9a-fA-F]+)/.exec(locationId)?.[1];
  if (!hex) return undefined;
  const trimmed = hex.replace(/^0+/, '').replace(/0+$/, '');
  return trimmed.length > 0 ? trimmed.toLowerCase() : undefined;
}

/**
 * The whole name is matched, not a substring, because a tag can be one digit:
 * searching for `1` would claim every usbmodem node on the machine.
 */
function isUsbmodemAt(callout: string, tag: string): boolean {
  return new RegExp(`^/dev/cu\\.usbmodem${tag}\\d{1,2}$`).test(callout);
}

/**
 * A device picks its own serial number, and a short one can sit inside the digits
 * of another board's node by chance, so `123` must not claim `usbmodem11231`. A
 * short serial has to end the name, as `0001` ends `usbserial-0001`; only one long
 * enough not to happen by accident may sit in the middle, as TinyUSB's does, with
 * the interface number after it.
 */
function serialNamesNode(callout: string, serial: string): boolean {
  if (serial.length >= MIN_EMBEDDED_SERIAL) return callout.includes(serial);
  return serial.length >= MIN_SUFFIX_SERIAL && callout.endsWith(serial);
}

/** Whether this serial node belongs to this USB device. */
export function nodeBelongsTo(node: IoregSerialNode, device: UsbTreeDevice): boolean {
  if (node.vendorId && node.productId && device.vendorId && device.productId) {
    if (node.vendorId !== device.vendorId || node.productId !== device.productId) return false;
    if (node.serialNumber && device.serialNumber) return node.serialNumber === device.serialNumber;
    return true;
  }
  const callout = node.calloutDevice.toLowerCase();
  const serial = device.serialNumber;
  // Bridge chips put their USB serial number straight into the node name:
  // /dev/cu.usbserial-0001, /dev/cu.wchusbserial14330, /dev/cu.SLAB_USBtoUART.
  if (serial && serialNamesNode(callout, serial.toLowerCase())) return true;
  const tag = locationTag(device.locationId);
  return tag !== undefined && isUsbmodemAt(callout, tag);
}

export function toProbeResult(devices: UsbTreeDevice[], nodes: IoregSerialNode[]): UsbProbeResult {
  const probed: ProbedUsbDevice[] = devices.map((device) => ({
    description: device.manufacturer ? `${device.name} (${device.manufacturer})` : device.name,
    vendorId: device.vendorId,
    productId: device.productId,
    serialNumber: device.serialNumber,
    portPath: nodes.find((n) => nodeBelongsTo(n, device))?.calloutDevice,
  }));

  // The plain ioreg listing gives a node no USB identity, and with no native
  // binding these are the only ports there are. A port with no vendor id is taken
  // for a Bluetooth pseudo-port, so the identity has to come from its device.
  const ports: ProbedPort[] = nodes.map((node) => {
    const owner = devices.find((device) => nodeBelongsTo(node, device));
    return {
      path: node.calloutDevice,
      vendorId: node.vendorId ?? owner?.vendorId,
      productId: node.productId ?? owner?.productId,
      serialNumber: node.serialNumber ?? owner?.serialNumber,
      description: node.productName ?? owner?.name,
    };
  });

  return { kind: 'macos-usb', devices: probed, ports };
}

export interface MacosUsbProbeDeps {
  os: OsInfo;
  runner: ProcessRunner;
  logger: Logger;
}

export class MacosUsbProbe implements UsbDeviceProbe {
  readonly kind = 'macos-usb' as const;
  private cache?: { at: number; result: UsbProbeResult };

  constructor(private readonly deps: MacosUsbProbeDeps) {}

  async scan(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<UsbProbeResult> {
    if (options.signal?.aborted) {
      throw new EmbeddedError('CANCELLED', 'macOS USB device probe was cancelled.');
    }
    const now = Date.now();
    if (!options.refresh && this.cache && now - this.cache.at < CACHE_TTL_MS) {
      return this.cache.result;
    }
    const [nodes, devices] = await Promise.all([
      this.read(IOREG_PATH, IOREG_ARGS, IOREG_TIMEOUT_MS, parseIoregSerialNodes, options.signal),
      this.read(
        SYSTEM_PROFILER_PATH,
        SYSTEM_PROFILER_ARGS,
        PROFILER_TIMEOUT_MS,
        parseSystemProfilerUsb,
        options.signal,
      ),
    ]);
    if (options.signal?.aborted) {
      throw new EmbeddedError('CANCELLED', 'macOS USB device probe was cancelled.');
    }
    if (nodes === undefined && devices === undefined) {
      throw new EmbeddedError(
        'TOOL_FAILED',
        'macOS could not be asked which USB devices are attached.',
        { remediation: [IOREG_ADVICE, PROFILER_ADVICE, SYSTEM_INFORMATION_ADVICE] },
      );
    }
    const result = toProbeResult(devices ?? [], nodes ?? []);
    this.cache = { at: now, result };
    this.deps.logger.debug('macos usb probe complete', {
      devices: result.devices.length,
      ports: result.ports.length,
    });
    return result;
  }

  /**
   * One source failing still leaves a partial, useful answer, so a failure is
   * logged and reported as absent rather than thrown. The paths are constants
   * in this file, never tool input, which is what makes minting a
   * ResolvedExecutable here legitimate.
   */
  private async read<T>(
    exe: string,
    args: string[],
    timeoutMs: number,
    parse: (stdout: string) => T,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    try {
      const run = await this.deps.runner.run(markResolved(exe), args, {
        timeoutMs,
        platform: 'darwin',
        ...(signal ? { signal } : {}),
      });
      return run.code === 0 ? parse(run.stdout) : undefined;
    } catch (err) {
      if (signal?.aborted) throw err;
      this.deps.logger.debug('macos usb probe source failed', {
        tool: exe,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }
}
