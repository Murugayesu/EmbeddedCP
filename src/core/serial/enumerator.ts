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
 * stale third-party kext. On Linux it is usually brltty, or a module that did not
 * load. A platform probe therefore runs as a second source that can report
 * hardware with *no* port, which is what `devicesWithoutPorts` answers.
 *
 * Nothing in this module opens a port, and that is a rule rather than an
 * accident: the doctor and `port_list` run with boards attached, and an open can
 * reset a board or take the port from a monitor. The binding's `list()` asks the
 * operating system without opening anything, and the probes read registries and
 * sysfs. Only `SerialPort.list` is even typed here.
 */

import { EmbeddedError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { UserUart } from '../os/host-board.js';
import { detectHostBoard, detectUserUarts } from '../os/host-board.js';
import type { HostFs } from '../os/host-fs.js';
import { realHostFs } from '../os/host-fs.js';
import { detectWsl, WSL1_ADVICE, WSL2_USB_ADVICE } from '../os/linux-host.js';
import type { OsInfo } from '../os/platform.js';
import { currentOsInfo } from '../os/platform.js';
import { isLikelyBoardPort, isValidPortName, portKey, preferCallout } from '../os/ports.js';
import type { ProcessRunner } from '../process/runner.js';
import { RealProcessRunner } from '../process/runner.js';
import { PLATFORM_ADVICE, remediationFor } from './advice.js';
import { attachmentIndex, isAttached } from './attachment.js';
import { LinuxSysfsProbe } from './probes/linux-sysfs.js';
import { MacosUsbProbe } from './probes/macos-ioreg.js';
import { WindowsPnpProbe } from './probes/windows-pnp.js';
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
  /** Other names for this port: `/dev/serial0`, or the by-id link that survives a replug. */
  aliases?: string[];
  chip?: string;
  commonBoards?: string[];
  /** True when the device looks like development hardware rather than, say, a headset. */
  likelyBoard: boolean;
  driver: DriverInfo;
  source: string[];
}

export type ProbeKind = 'windows-pnp' | 'macos-usb' | 'linux-sysfs';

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
  problem?: { code: string; explanation: string; driverMissing: boolean; remediation?: string[] };
  /**
   * Linux only: a debug probe or bootloader this user cannot open through usbfs.
   * Separate from `problem` because the device may also have a working serial
   * port, and then the failure only appears once a tool talks to the probe.
   */
  usbAccessDenied?: boolean;
}

export interface UsbProbeResult {
  kind: ProbeKind;
  devices: ProbedUsbDevice[];
  ports: ProbedPort[];
}

export interface UsbDeviceProbe {
  readonly kind: ProbeKind;
  scan(options?: { refresh?: boolean; signal?: AbortSignal }): Promise<UsbProbeResult>;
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
  signal?: AbortSignal;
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
  /** Replaces the real `/sys`, `/proc` and `/dev` for tests. */
  hostFs?: HostFs;
  /** Explicit, isolated discovery inventory for agent-task evals only. */
  simulatedPorts?: SimulatedPortInfo[];
}

export interface SimulatedPortInfo {
  path: string;
  vendorId: string;
  productId?: string;
  description?: string;
  serialNumber?: string;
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
  private probeFailure?: { at: number; message: string };
  private nativeStatus?: SerialBackendStatus;
  private uarts?: Promise<Map<string, UserUart>>;
  private readonly os: OsInfo;
  private readonly hostFs: HostFs;
  private readonly probe: UsbDeviceProbe | undefined;
  private readonly simulatedPorts: PortEntry[] | undefined;

  constructor(
    private readonly logger: Logger,
    options: EnumeratorOptions = {},
  ) {
    this.os = options.os ?? currentOsInfo();
    this.hostFs = options.hostFs ?? realHostFs;
    this.simulatedPorts = options.simulatedPorts?.map((port) =>
      this.toEntry(port, ['eval-fixture'], new Map()),
    );
    if (this.simulatedPorts !== undefined) {
      this.probe = undefined;
    } else if (options.probe !== undefined) {
      this.probe = options.probe ?? undefined;
    } else {
      this.probe = createPlatformProbe(
        this.os,
        options.runner ?? new RealProcessRunner(),
        logger,
        this.hostFs,
      );
    }
  }

  async list(options: EnumerateOptions = {}): Promise<PortEntry[]> {
    if (options.signal?.aborted) {
      throw new EmbeddedError('CANCELLED', 'Port listing was cancelled.');
    }
    if (this.simulatedPorts !== undefined) {
      return this.filter(this.simulatedPorts, options);
    }
    const now = Date.now();
    if (!options.refresh && this.cache && now - this.cache.at < CACHE_TTL_MS) {
      return this.filter(this.cache.ports, options);
    }
    const ports = await this.collect(options.refresh ?? false, options.signal);
    this.cache = { at: Date.now(), ports };
    return this.filter(ports, options);
  }

  /** Whether the native binding loaded, and why not when it did not. */
  async backendStatus(): Promise<SerialBackendStatus> {
    if (!this.nativeStatus) await this.loadNative();
    return this.nativeStatus ?? { native: 'unavailable', detail: 'not probed' };
  }

  /** A recent OS USB probe failure, when port and driver results may be incomplete. */
  probeIssue(): string | undefined {
    if (!this.probeFailure || Date.now() - this.probeFailure.at >= CACHE_TTL_MS) return undefined;
    return this.probeFailure.message;
  }

  /**
   * Development hardware that is attached but has no serial port, with the
   * reason. This is the answer to "I plugged the board in and nothing happened".
   */
  async devicesWithoutPorts(
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<UnattachedDevice[]> {
    if (!this.probe) return [];
    if (options.signal?.aborted) {
      throw new EmbeddedError('CANCELLED', 'USB device probe was cancelled.');
    }
    const result = await this.probeQuietly(options.refresh ?? false, options.signal);
    if (!result) return [];
    const ports = await this.list({
      includeAll: true,
      refresh: options.refresh ?? false,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const attached = attachmentIndex(ports, result.devices);
    // sysfs reports whole devices and their ttys together, so `portPath` is
    // already exact. The vid:pid fallback exists for Windows's split composites,
    // and here it would hide a CH340 brltty took because a second one is working.
    const perDevice = result.kind === 'linux-sysfs';

    const out: UnattachedDevice[] = [];
    for (const dev of result.devices) {
      if (dev.portPath || (!perDevice && isAttached(dev, attached))) continue;
      if (!isKnownDevVendor(dev.vendorId, dev.productId)) continue;
      // A device with nothing to say for itself is only interesting when it was
      // supposed to offer a port. An ST-Link debug endpoint or a Pico in
      // BOOTSEL has none by design, and reporting it sends the user chasing a
      // fault that does not exist.
      if (!dev.problem && !expectsSerialPort(dev.vendorId, dev.productId)) continue;
      out.push(this.toUnattached(dev, result.kind));
    }
    return out;
  }

  /** Everything the platform probe can see, for checks a serial port cannot answer. */
  async usbDevices(
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<ProbedUsbDevice[]> {
    return (await this.probeQuietly(options.refresh ?? false, options.signal))?.devices ?? [];
  }

  /**
   * Why an empty port list on this host may not mean nothing is plugged in, when
   * that is a property of the host rather than of any one device.
   */
  async emptyListHint(): Promise<string | undefined> {
    const wsl = await detectWsl(this.os, this.hostFs);
    if (wsl === 'wsl2') return WSL2_USB_ADVICE.join(' ');
    if (wsl === 'wsl1') return WSL1_ADVICE.join(' ');
    return undefined;
  }

  private filter(ports: PortEntry[], options: EnumerateOptions): PortEntry[] {
    return options.includeAll ? ports : ports.filter((p) => p.likelyBoard);
  }

  private async collect(refresh: boolean, signal?: AbortSignal): Promise<PortEntry[]> {
    const uarts = await this.userUarts();
    const entries = await this.collectBySource(uarts, refresh, signal);
    // Not every source lists a header UART: the probe only knows USB, and the
    // binding only knows what udevadm reports.
    for (const uart of uarts.values()) {
      if (!entries.some((e) => e.path === uart.path)) {
        entries.push(this.toEntry({ path: uart.path }, ['host-board'], uarts));
      }
    }
    return entries;
  }

  private async collectBySource(
    uarts: Map<string, UserUart>,
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<PortEntry[]> {
    const native = await this.listNative();
    if (native.length > 0) return native.map((p) => this.toEntry(p, ['serialport'], uarts));
    // Nothing from the native binding means either no hardware or no binding.
    // The probe can tell those apart, and on the second reading it can still
    // name the ports the operating system has. Its own short cache decides
    // whether that costs a subprocess, so `devicesWithoutPorts` pays for at
    // most one PowerShell start even though it reads both sources.
    const probed = await this.probeQuietly(refresh, signal);
    if (!probed) return [];
    return probed.ports.map((p) => this.toEntry(p, [probed.kind], uarts));
  }

  /** Read once: which node a Pi's header is wired to cannot change without a reboot. */
  private userUarts(): Promise<Map<string, UserUart>> {
    this.uarts ??= detectHostBoard(this.os, this.hostFs)
      .then((board) => detectUserUarts(board, this.hostFs))
      .then((found) => new Map(found.map((u) => [u.path, u])));
    return this.uarts;
  }

  private toEntry(
    info: NativePortInfo & { description?: string },
    source: string[],
    uarts: ReadonlyMap<string, UserUart>,
  ): PortEntry {
    const path = preferCallout(info.path);
    const vendorId = info.vendorId ? normalizeId(info.vendorId) : undefined;
    const productId = info.productId ? normalizeId(info.productId) : undefined;
    const usb = lookupUsb(vendorId, productId);
    const uart = uarts.get(path);
    const aliases = portAliases(this.os, info, uart);

    return {
      path,
      key: portKey(path),
      friendlyName:
        (usb ? describeDevice(usb) : undefined) ??
        uart?.description ??
        info.description ??
        info.manufacturer ??
        'Serial port',
      vendorId,
      productId,
      serialNumber: info.serialNumber,
      manufacturer: info.manufacturer,
      locationId: info.locationId,
      ...(aliases.length > 0 ? { aliases } : {}),
      chip: usb?.chip,
      commonBoards: usb?.commonBoards,
      // A development board enumerates with a USB vendor id, and Bluetooth, console
      // and phantom `/dev/ttyS*` ports never do, which is what separates them. A
      // Raspberry Pi's header UART is the one exception, wired to a real device.
      likelyBoard: isLikelyBoardPort(path) && (vendorId !== undefined || uart !== undefined),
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
      remediation: [...(dev.problem?.remediation ?? []), ...remediationFor(this.os, ref, status)],
      source: kind,
    };
  }

  private async probeQuietly(
    refresh = false,
    signal?: AbortSignal,
  ): Promise<UsbProbeResult | undefined> {
    if (!this.probe) return undefined;
    if (signal?.aborted) {
      throw new EmbeddedError('CANCELLED', 'USB device probe was cancelled.');
    }
    // A failed PowerShell probe can take its full timeout. Avoid launching it
    // again for each part of one port_list or doctor call; refresh still retries.
    if (!refresh && this.probeIssue()) return undefined;
    try {
      const result = await this.probe.scan({ refresh, ...(signal ? { signal } : {}) });
      this.probeFailure = undefined;
      return result;
    } catch (err) {
      if (signal?.aborted || (err instanceof EmbeddedError && err.code === 'CANCELLED')) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.probeFailure = { at: Date.now(), message };
      this.logger.debug('usb device probe failed', {
        kind: this.probe.kind,
        error: message,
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
  hostFs: HostFs = realHostFs,
): UsbDeviceProbe {
  if (os.platform === 'win32') return new WindowsPnpProbe({ os, runner, logger });
  if (os.platform === 'darwin') return new MacosUsbProbe({ os, runner, logger });
  return new LinuxSysfsProbe({ fs: hostFs, logger });
}

/**
 * `pnpId` on Linux is the basename of the by-id link, which is the spelling worth
 * recommending because `ttyUSB0` can become `ttyUSB1` on the next plug. It comes
 * from udev rather than from anything validated, so it is checked as a port name.
 */
function portAliases(os: OsInfo, info: NativePortInfo, uart: UserUart | undefined): string[] {
  const aliases: string[] = [];
  if (uart?.alias) aliases.push(uart.alias);
  if (os.platform === 'linux' && info.pnpId) {
    const byId = `/dev/serial/by-id/${info.pnpId}`;
    if (isValidPortName(byId)) aliases.push(byId);
  }
  return aliases;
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
