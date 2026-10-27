/**
 * Listing serial ports, and explaining the ones that are missing.
 *
 * The native `serialport` module is the primary source because it reports USB
 * vendor and product identifiers, which is what turns a meaningless `COM7` into
 * a recognisable board. It is an optional dependency: there is no prebuilt
 * binary for every platform, and a hard failure to load would take the whole
 * server down over a feature many users never reach. So it is imported lazily
 * and its absence is reported as a diagnosis rather than a crash.
 *
 * It can only ever describe ports that exist, and the question people actually
 * arrive with is the opposite one: the board is plugged in and there is no
 * port. On Windows that is nearly always a missing USB-to-serial driver, and
 * the faulted device is invisible to `serialport` because Windows never gave it
 * a COM number. On macOS it is usually the Apple-silicon accessory prompt or a
 * stale third-party kext. A platform probe therefore runs as a second source
 * that can report hardware with *no* port, which is what `devicesWithoutPorts`
 * answers.
 */

import { EmbeddedError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { OsInfo, PlatformId } from '../os/platform.js';
import { currentOsInfo } from '../os/platform.js';
import { isLikelyBoardPort, portKey, preferCallout } from '../os/ports.js';
import type { ProcessRunner } from '../process/runner.js';
import { RealProcessRunner } from '../process/runner.js';
import { MacosUsbProbe } from './probes/macos-ioreg.js';
import { WindowsPnpProbe } from './probes/windows-pnp.js';
import type { DriverRef } from './usb-ids.js';
import {
  describeDevice,
  driverFor,
  expectsSerialPort,
  isKnownDevVendor,
  lookupUsb,
  normalizeId,
} from './usb-ids.js';

export type DriverStatus = 'ok' | 'missing' | 'error' | 'unknown';

export interface DriverInfo {
  status: DriverStatus;
  hint?: string;
  url?: string;
}

export interface PortEntry {
  path: string;
  key: string;
  friendlyName: string;
  vendorId?: string;
  productId?: string;
  serialNumber?: string;
  manufacturer?: string;
  locationId?: string;
  chip?: string;
  commonBoards?: string[];
  /** True when the device looks like development hardware rather than, say, a headset. */
  likelyBoard: boolean;
  driver: DriverInfo;
  source: string[];
}

export type ProbeKind = 'windows-pnp' | 'macos-usb';

/** A serial port the platform probe found itself, without the native binding. */
export interface ProbedPort {
  path: string;
  vendorId?: string;
  productId?: string;
  serialNumber?: string;
  description?: string;
}

/** A USB device the operating system knows about, port or no port. */
export interface ProbedUsbDevice {
  description: string;
  vendorId?: string;
  productId?: string;
  serialNumber?: string;
  /** Set when the OS has already bound a serial port to this device. */
  portPath?: string;
  /** Set when the OS reports the device as faulted. The code is platform-specific. */
  problem?: { code: string; explanation: string; driverMissing: boolean };
}

export interface UsbProbeResult {
  kind: ProbeKind;
  devices: ProbedUsbDevice[];
  ports: ProbedPort[];
}

export interface UsbDeviceProbe {
  readonly kind: ProbeKind;
  scan(options?: { refresh?: boolean }): Promise<UsbProbeResult>;
}

/** Development hardware that is plugged in but has no serial port to talk to. */
export interface UnattachedDevice {
  description: string;
  vendorId?: string;
  productId?: string;
  serialNumber?: string;
  chip?: string;
  commonBoards?: string[];
  /** Plain language: what the operating system says is wrong. */
  reason: string;
  driver: DriverInfo;
  remediation: string[];
  source: ProbeKind;
}

export interface EnumerateOptions {
  refresh?: boolean;
  /** Include Bluetooth and console pseudo-ports that are never dev boards. */
  includeAll?: boolean;
}

export interface SerialBackendStatus {
  native: 'available' | 'unavailable';
  detail?: string;
}

export interface EnumeratorOptions {
  os?: OsInfo;
  runner?: ProcessRunner;
  /** Explicit probe, or `null` to run native-only. Defaults to the one for `os`. */
  probe?: UsbDeviceProbe | null;
}

interface NativePortInfo {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  pnpId?: string;
  locationId?: string;
  productId?: string;
  vendorId?: string;
}

const CACHE_TTL_MS = 3000;

export class SerialPortEnumerator {
  private cache?: { at: number; ports: PortEntry[] };
  private nativeStatus?: SerialBackendStatus;
  private readonly os: OsInfo;
  private readonly probe: UsbDeviceProbe | undefined;

  constructor(
    private readonly logger: Logger,
    options: EnumeratorOptions = {},
  ) {
    this.os = options.os ?? currentOsInfo();
    if (options.probe !== undefined) {
      this.probe = options.probe ?? undefined;
    } else {
      this.probe = createPlatformProbe(this.os, options.runner ?? new RealProcessRunner(), logger);
    }
  }

  async list(options: EnumerateOptions = {}): Promise<PortEntry[]> {
    const now = Date.now();
    if (!options.refresh && this.cache && now - this.cache.at < CACHE_TTL_MS) {
      return this.filter(this.cache.ports, options);
    }
    const ports = await this.collect();
    this.cache = { at: now, ports };
    return this.filter(ports, options);
  }

  /** Whether the native binding loaded, and why not when it did not. */
  async backendStatus(): Promise<SerialBackendStatus> {
    if (!this.nativeStatus) await this.loadNative();
    return this.nativeStatus ?? { native: 'unavailable', detail: 'not probed' };
  }

  /**
   * Development hardware that is attached but has no serial port, with the
   * reason. This is the answer to "I plugged the board in and nothing happened".
   */
  async devicesWithoutPorts(options: { refresh?: boolean } = {}): Promise<UnattachedDevice[]> {
    if (!this.probe) return [];
    const result = await this.probe.scan({ refresh: options.refresh ?? false });
    const ports = await this.list({ includeAll: true, refresh: options.refresh ?? false });
    const attached = attachmentIndex(ports, result.devices);

    const out: UnattachedDevice[] = [];
    for (const dev of result.devices) {
      if (dev.portPath || isAttached(dev, attached)) continue;
      if (!isKnownDevVendor(dev.vendorId)) continue;
      // A device with nothing to say for itself is only interesting when it was
      // supposed to offer a port. An ST-Link debug endpoint or a Pico in
      // BOOTSEL has none by design, and reporting it sends the user chasing a
      // fault that does not exist.
      if (!dev.problem && !expectsSerialPort(dev.vendorId, dev.productId)) continue;
      out.push(this.toUnattached(dev, result.kind));
    }
    return out;
  }

  private filter(ports: PortEntry[], options: EnumerateOptions): PortEntry[] {
    return options.includeAll ? ports : ports.filter((p) => p.likelyBoard);
  }

  private async collect(): Promise<PortEntry[]> {
    const native = await this.listNative();
    if (native.length > 0) return native.map((p) => this.toEntry(p, ['serialport']));
    // Nothing from the native binding means either no hardware or no binding.
    // The probe can tell those apart, and on the second reading it can still
    // name the ports the operating system has. Its own short cache decides
    // whether that costs a subprocess, so `devicesWithoutPorts` pays for at
    // most one PowerShell start even though it reads both sources.
    const probed = await this.probeQuietly();
    if (!probed) return [];
    return probed.ports.map((p) => this.toEntry(p, [probed.kind]));
  }

  private toEntry(info: NativePortInfo & { description?: string }, source: string[]): PortEntry {
    const path = preferCallout(info.path);
    const vendorId = info.vendorId ? normalizeId(info.vendorId) : undefined;
    const productId = info.productId ? normalizeId(info.productId) : undefined;
    const usb = lookupUsb(vendorId, productId);

    return {
      path,
      key: portKey(path),
      friendlyName:
        (usb ? describeDevice(usb) : undefined) ??
        info.description ??
        info.manufacturer ??
        'Serial port',
      vendorId,
      productId,
      serialNumber: info.serialNumber,
      manufacturer: info.manufacturer,
      locationId: info.locationId,
      chip: usb?.chip,
      commonBoards: usb?.commonBoards,
      // A development board always enumerates with a USB vendor id. Bluetooth
      // and console pseudo-ports never do, which is what separates them.
      likelyBoard: isLikelyBoardPort(path) && vendorId !== undefined,
      // The port exists, so whatever driver it needed is already loaded. That
      // is the one driver verdict this server can make without guessing.
      driver: { status: 'ok' },
      source,
    };
  }

  private toUnattached(dev: ProbedUsbDevice, kind: ProbeKind): UnattachedDevice {
    const usb = lookupUsb(dev.vendorId, dev.productId);
    const ref = driverFor(this.os.platform, dev.vendorId, dev.productId);
    const status: DriverStatus = dev.problem?.driverMissing
      ? 'missing'
      : dev.problem
        ? 'error'
        : 'unknown';

    return {
      description: usb ? describeDevice(usb) : dev.description,
      vendorId: dev.vendorId,
      productId: dev.productId,
      serialNumber: dev.serialNumber,
      chip: usb?.chip,
      commonBoards: usb?.commonBoards,
      reason: dev.problem?.explanation ?? PLATFORM_ADVICE[this.os.platform].reason,
      driver: { status, hint: ref?.name, url: ref?.url },
      remediation: remediationFor(this.os, ref, status),
      source: kind,
    };
  }

  private async probeQuietly(): Promise<UsbProbeResult | undefined> {
    if (!this.probe) return undefined;
    try {
      return await this.probe.scan();
    } catch (err) {
      this.logger.debug('usb device probe failed', {
        kind: this.probe.kind,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  private async listNative(): Promise<NativePortInfo[]> {
    const mod = await this.loadNative();
    if (!mod) return [];
    try {
      return (await mod.SerialPort.list()) as NativePortInfo[];
    } catch (err) {
      this.logger.warn('serial port enumeration failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  private async loadNative(): Promise<{ SerialPort: { list(): Promise<unknown[]> } } | undefined> {
    if (this.nativeStatus?.native === 'unavailable') return undefined;
    try {
      const mod = (await import('serialport')) as unknown as {
        SerialPort: { list(): Promise<unknown[]> };
      };
      this.nativeStatus = { native: 'available' };
      return mod;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.nativeStatus = { native: 'unavailable', detail };
      this.logger.debug('native serial backend unavailable', { detail });
      return undefined;
    }
  }
}

export function createPlatformProbe(
  os: OsInfo,
  runner: ProcessRunner,
  logger: Logger,
): UsbDeviceProbe | undefined {
  if (os.platform === 'win32') return new WindowsPnpProbe({ os, runner, logger });
  if (os.platform === 'darwin') return new MacosUsbProbe({ os, runner, logger });
  return undefined;
}

/** A driver problem as an error a tool can throw, naming the driver and its download. */
export function driverError(device: UnattachedDevice): EmbeddedError {
  return new EmbeddedError(
    'DRIVER_MISSING',
    `${device.description} is connected but has no serial port: ${device.reason}`,
    {
      hint: device.driver.hint ? `Needs ${device.driver.hint}.` : undefined,
      remediation: device.remediation,
      details: {
        vendorId: device.vendorId,
        productId: device.productId,
        serialNumber: device.serialNumber,
        driver: device.driver,
        source: device.source,
      },
      retryable: true,
    },
  );
}

interface Attachment {
  /** vid:pid of hardware that has at least one working port. */
  anyPid: Set<string>;
  /** vid:pid for which at least one working port also reported a serial number. */
  withSerialKnown: Set<string>;
  /** vid:pid:serial of hardware that has a working port. */
  exact: Set<string>;
}

function attachmentIndex(ports: PortEntry[], devices: ProbedUsbDevice[]): Attachment {
  const index: Attachment = { anyPid: new Set(), withSerialKnown: new Set(), exact: new Set() };
  const add = (vid?: string, pid?: string, serial?: string) => {
    if (!vid || !pid) return;
    const vp = `${normalizeId(vid)}:${normalizeId(pid)}`;
    index.anyPid.add(vp);
    if (serial) {
      index.withSerialKnown.add(vp);
      index.exact.add(`${vp}:${serial.toLowerCase()}`);
    }
  };
  for (const p of ports) add(p.vendorId, p.productId, p.serialNumber);
  for (const d of devices) {
    if (d.portPath) add(d.vendorId, d.productId, d.serialNumber);
  }
  return index;
}

/**
 * Whether a port already exists for this hardware.
 *
 * Serial numbers are the reliable link, but a Windows composite device splits
 * into interfaces and only the parent carries one, so the vid:pid fallback is
 * what stops an ST-Link parent being reported as broken while its own VCP child
 * holds COM7. The fallback is skipped once serial numbers are known for that
 * vid:pid, so two identical CH340 boards, one working and one not, stay apart.
 */
function isAttached(dev: ProbedUsbDevice, index: Attachment): boolean {
  if (!dev.vendorId || !dev.productId) return false;
  const vp = `${normalizeId(dev.vendorId)}:${normalizeId(dev.productId)}`;
  if (dev.serialNumber && index.withSerialKnown.has(vp)) {
    return index.exact.has(`${vp}:${dev.serialNumber.toLowerCase()}`);
  }
  return index.anyPid.has(vp);
}

/**
 * What silence means on each platform, and what to do about it.
 *
 * These are the two failures that actually happen. On Windows the driver
 * package was never installed, so Device Manager holds the device under an
 * unknown class. On macOS the driver is usually already there and the accessory
 * permission, introduced with Apple silicon, was never granted.
 */
const PLATFORM_ADVICE: Record<PlatformId, { reason: string; steps: string[] }> = {
  win32: {
    reason: 'Windows enumerated the device but assigned it no COM port.',
    steps: [
      'Unplug and re-plug the board: Windows binds the driver on the next enumeration.',
      'If Device Manager still shows a warning icon, uninstall the device there (ticking "delete the driver software for this device") and re-plug.',
    ],
  },
  darwin: {
    reason: 'macOS enumerated the device over USB but no serial port node appeared for it.',
    steps: [
      'On Apple silicon, macOS asks "Allow accessory to connect?" the first time a USB device is attached. Unplug, re-plug and accept it.',
      'Check System Settings, Privacy and Security, Accessories for a device that was denied.',
      'An old third-party kernel extension can also claim the device: remove stale Silicon Labs, FTDI or WCH kexts from /Library/Extensions and restart.',
    ],
  },
  linux: {
    reason: 'The device is attached over USB but no serial port node appeared for it.',
    steps: [
      'Check that this user is in the group owning /dev/ttyUSB* and /dev/ttyACM* (usually dialout or uucp), then log out and back in.',
    ],
  },
};

const BUNDLED_DRIVER_NOTE =
  'Recent versions of this operating system ship a driver for this chip already, so unplug and re-plug the board before installing anything.';
const CABLE_NOTE = 'Try a different USB cable: charge-only cables carry power but no data.';

function remediationFor(os: OsInfo, ref: DriverRef | undefined, status: DriverStatus): string[] {
  const steps: string[] = [];
  if (ref && status !== 'ok') {
    steps.push(`Install the ${ref.name}: ${ref.url}`);
    if (ref.bundled === 'recent') steps.push(BUNDLED_DRIVER_NOTE);
  }
  steps.push(...PLATFORM_ADVICE[os.platform].steps, CABLE_NOTE);
  return steps;
}
