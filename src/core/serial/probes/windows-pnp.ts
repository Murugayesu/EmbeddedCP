/**
 * Asking Windows what is plugged in, including the devices it could not use.
 *
 * `serialport` can only report ports that exist. A CH340 with no driver
 * installed never becomes a COM port, so it is invisible there, and the user is
 * told "no board connected" while the board sits in Device Manager under an
 * unknown class with a yellow warning triangle. That device is precisely the
 * one worth talking about, so this probe enumerates USB PnP entities by vendor
 * id regardless of their class, and reads `ConfigManagerErrorCode` to say what
 * Windows thinks is wrong.
 *
 * PowerShell is invoked as an executable with an argument vector, never through
 * a shell. The script uses single quotes throughout so that nothing in it needs
 * escaping when Node builds the Windows command line.
 */

import { EmbeddedError } from '../../errors.js';
import type { Logger } from '../../logging.js';
import type { OsInfo } from '../../os/platform.js';
import type { ProcessRunner } from '../../process/runner.js';
import { markResolved } from '../../process/runner.js';
import type { ProbedPort, ProbedUsbDevice, UsbDeviceProbe, UsbProbeResult } from '../enumerator.js';

/** PowerShell startup alone costs several hundred milliseconds. */
const PROBE_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 5_000;

/**
 * Filtering on `USB\VID_` rather than on PNPClass is the whole point: a device
 * with no driver has no class, and `Select-Object` rather than a raw dump keeps
 * the JSON small enough to cross a pipe quickly.
 */
export const PNP_QUERY_SCRIPT =
  "$ErrorActionPreference = 'Stop'; " +
  "$devices = @(Get-CimInstance -ClassName Win32_PnPEntity -Filter 'DeviceID LIKE ''USB\\\\VID_%''' " +
  '-Property Name,DeviceID,PNPClass,Status,ConfigManagerErrorCode,Service,Manufacturer | ' +
  'Select-Object Name, DeviceID, PNPClass, Status, ConfigManagerErrorCode, Service, Manufacturer); ' +
  'ConvertTo-Json -InputObject $devices -Compress -Depth 3';

/**
 * Only a full `C:\...` path counts as the Windows directory. An empty or relative
 * SystemRoot would make this a relative path, which resolves against whatever directory
 * the server was started in.
 */
export function powershellPath(os: OsInfo): string {
  const root =
    [os.env.SystemRoot, os.env.windir].find((dir) => dir && /^[A-Za-z]:\\/.test(dir)) ??
    'C:\\Windows';
  return os.path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function powershellArgs(script: string = PNP_QUERY_SCRIPT): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];
}

/** One row of the PowerShell projection above. */
export interface PnpRow {
  Name?: string | null;
  DeviceID?: string | null;
  PNPDeviceID?: string | null;
  PNPClass?: string | null;
  Status?: string | null;
  ConfigManagerErrorCode?: number | null;
  Service?: string | null;
  Manufacturer?: string | null;
}

export interface PnpDevice {
  name: string;
  deviceId: string;
  pnpClass?: string;
  status?: string;
  errorCode?: number;
  service?: string;
  manufacturer?: string;
  vendorId?: string;
  productId?: string;
  /** Interface number of a composite device, e.g. `02` for an ST-Link VCP. */
  interfaceNumber?: string;
  serialNumber?: string;
  /** The COM name Windows put in the friendly name, when it assigned one. */
  portPath?: string;
}

interface CmError {
  explanation: string;
  driverMissing: boolean;
}

/**
 * Device Manager's error codes, in the words a person needs.
 *
 * 28 is the one this whole module exists for: Windows saw the device, matched
 * no driver package, and parked it under an unknown class. 43 and 10 look
 * similar in Device Manager but mean the driver *is* present and failed, which
 * is a different fix.
 */
const CM_ERRORS = new Map<number, CmError>([
  [1, { explanation: 'Windows has no driver configured for this device.', driverMissing: true }],
  [
    3,
    {
      explanation: 'The driver for this device is corrupted, or the system is out of memory.',
      driverMissing: true,
    },
  ],
  [
    10,
    {
      explanation: 'Windows found a driver but cannot start the device.',
      driverMissing: false,
    },
  ],
  [
    12,
    {
      explanation:
        'Windows cannot find enough free resources (an interrupt or address range) for this device.',
      driverMissing: false,
    },
  ],
  [
    14,
    {
      explanation: 'This device will not work until the computer is restarted.',
      driverMissing: false,
    },
  ],
  [18, { explanation: 'The drivers for this device need reinstalling.', driverMissing: true }],
  [
    19,
    {
      explanation: 'The registry entry for this device is incomplete or damaged.',
      driverMissing: false,
    },
  ],
  [21, { explanation: 'Windows is in the middle of removing this device.', driverMissing: false }],
  [22, { explanation: 'This device is disabled in Device Manager.', driverMissing: false }],
  [
    24,
    {
      explanation: 'This device is not present, is not working, or is missing part of its driver.',
      driverMissing: true,
    },
  ],
  [
    28,
    {
      explanation: 'The driver for this device is not installed, so Windows gave it no COM port.',
      driverMissing: true,
    },
  ],
  [
    31,
    {
      explanation: 'Windows cannot load the driver this device requires.',
      driverMissing: true,
    },
  ],
  [
    43,
    {
      explanation: 'Windows stopped this device because it reported a fault.',
      driverMissing: false,
    },
  ],
  [45, { explanation: 'This device is not currently connected.', driverMissing: false }],
]);

export function explainErrorCode(code: number | undefined): CmError | undefined {
  if (code === undefined || code === 0) return undefined;
  return (
    CM_ERRORS.get(code) ?? {
      explanation: `Windows reports device problem code ${code}.`,
      driverMissing: false,
    }
  );
}

const VID_PID = /VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})(?:&MI_([0-9A-Fa-f]{2}))?/;

export interface ParsedDeviceId {
  vendorId?: string;
  productId?: string;
  interfaceNumber?: string;
  serialNumber?: string;
}

/**
 * Pulls the USB identity out of a Windows device instance path.
 *
 * The last segment is the instance id. When the device reports a USB serial
 * number that segment *is* the serial number; when it does not, Windows
 * synthesises one containing `&`, which is unique per port rather than per
 * board and is useless for identifying hardware.
 */
export function parseDeviceId(deviceId: string): ParsedDeviceId {
  const out: ParsedDeviceId = {};
  const m = VID_PID.exec(deviceId);
  if (m?.[1]) out.vendorId = m[1].toLowerCase();
  if (m?.[2]) out.productId = m[2].toLowerCase();
  if (m?.[3]) out.interfaceNumber = m[3].toLowerCase();

  const segments = deviceId.split('\\');
  const instance = segments[segments.length - 1];
  if (instance && segments.length >= 3 && !instance.includes('&')) out.serialNumber = instance;
  return out;
}

const COM_IN_NAME = /\((COM\d{1,3})\)/i;

export function parsePnpDevices(stdout: string): PnpDevice[] {
  const rows = parseRows(stdout);
  const out: PnpDevice[] = [];
  for (const row of rows) {
    const deviceId = row.DeviceID ?? row.PNPDeviceID;
    if (!deviceId) continue;
    const ids = parseDeviceId(deviceId);
    const device: PnpDevice = { name: row.Name ?? deviceId, deviceId };
    if (row.PNPClass) device.pnpClass = row.PNPClass;
    if (row.Status) device.status = row.Status;
    if (typeof row.ConfigManagerErrorCode === 'number') {
      device.errorCode = row.ConfigManagerErrorCode;
    }
    if (row.Service) device.service = row.Service;
    if (row.Manufacturer) device.manufacturer = row.Manufacturer;
    if (ids.vendorId) device.vendorId = ids.vendorId;
    if (ids.productId) device.productId = ids.productId;
    if (ids.interfaceNumber) device.interfaceNumber = ids.interfaceNumber;
    if (ids.serialNumber) device.serialNumber = ids.serialNumber;
    const com = COM_IN_NAME.exec(row.Name ?? '');
    if (com?.[1]) device.portPath = com[1].toUpperCase();
    out.push(device);
  }
  return out;
}

/**
 * Windows PowerShell 5.1 emits nothing at all for an empty collection and a
 * bare object rather than a one-element array for a single result, so neither
 * shape can be treated as a failure.
 */
function parseRows(stdout: string): PnpRow[] {
  const text = stdout.trim();
  if (text.length === 0) return [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new EmbeddedError(
      'TOOL_FAILED',
      'The Windows device query returned output that is not JSON.',
      {
        remediation: [
          'Run `powershell -NoProfile -Command "Get-CimInstance Win32_PnPEntity | Select-Object -First 1"` to check that WMI is healthy.',
        ],
        stderrTail: text.slice(0, 500),
        cause: err,
      },
    );
  }
  if (value === null || value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter((row): row is PnpRow => typeof row === 'object' && row !== null);
}

export function toProbeResult(devices: PnpDevice[]): UsbProbeResult {
  const probed: ProbedUsbDevice[] = [];
  const ports: ProbedPort[] = [];

  for (const d of devices) {
    const entry: ProbedUsbDevice = { description: d.name };
    if (d.vendorId) entry.vendorId = d.vendorId;
    if (d.productId) entry.productId = d.productId;
    if (d.serialNumber) entry.serialNumber = d.serialNumber;
    if (d.portPath) entry.portPath = d.portPath;

    // Status alone is coarse, but a device Windows calls faulted with no code
    // still deserves to be reported rather than silently dropped.
    const problem =
      explainErrorCode(d.errorCode) ??
      (d.status && d.status.toLowerCase() === 'error'
        ? { explanation: 'Windows reports this device as faulted.', driverMissing: false }
        : undefined);
    if (problem) {
      entry.problem = {
        code: d.errorCode === undefined ? (d.status ?? 'Error') : `CM_${d.errorCode}`,
        explanation: problem.explanation,
        driverMissing: problem.driverMissing,
      };
    }
    probed.push(entry);

    if (d.portPath) {
      const port: ProbedPort = { path: d.portPath, description: d.name };
      if (d.vendorId) port.vendorId = d.vendorId;
      if (d.productId) port.productId = d.productId;
      if (d.serialNumber) port.serialNumber = d.serialNumber;
      ports.push(port);
    }
  }
  return { kind: 'windows-pnp', devices: probed, ports };
}

export interface WindowsPnpProbeDeps {
  os: OsInfo;
  runner: ProcessRunner;
  logger: Logger;
}

export class WindowsPnpProbe implements UsbDeviceProbe {
  readonly kind = 'windows-pnp' as const;
  private cache?: { at: number; result: UsbProbeResult };
  private inFlight?: {
    promise: Promise<UsbProbeResult>;
    controller: AbortController;
    waiters: number;
  };

  constructor(private readonly deps: WindowsPnpProbeDeps) {}

  async scan(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<UsbProbeResult> {
    if (options.signal?.aborted) {
      throw new EmbeddedError('CANCELLED', 'Windows USB device probe was cancelled.');
    }
    const now = Date.now();
    if (!options.refresh && this.cache && now - this.cache.at < CACHE_TTL_MS) {
      return this.cache.result;
    }

    let entry = !options.refresh ? this.inFlight : undefined;
    if (!entry) {
      const controller = new AbortController();
      const created: {
        promise: Promise<UsbProbeResult>;
        controller: AbortController;
        waiters: number;
      } = {
        controller,
        waiters: 0,
        promise: undefined as unknown as Promise<UsbProbeResult>,
      };
      created.promise = this.runScan(controller.signal).finally(() => {
        if (this.inFlight === created) this.inFlight = undefined;
      });
      // Prevent unhandledRejection when all waiters have already cancelled.
      created.promise.catch(() => undefined);
      entry = created;
      this.inFlight = created;
    }

    return awaitJoin(entry, options.signal, () => {
      if (this.inFlight === entry) this.inFlight = undefined;
    });
  }

  private async runScan(signal: AbortSignal): Promise<UsbProbeResult> {
    const result = toProbeResult(parsePnpDevices(await this.query(signal)));
    this.cache = { at: Date.now(), result };
    this.deps.logger.debug('windows pnp probe complete', {
      devices: result.devices.length,
      ports: result.ports.length,
    });
    return result;
  }

  private async query(signal?: AbortSignal): Promise<string> {
    // The interpreter path comes from SystemRoot, never from tool input, so
    // this is a legitimate place to mint a ResolvedExecutable.
    const exe = markResolved(powershellPath(this.deps.os));
    const run = await this.deps.runner.run(exe, powershellArgs(), {
      timeoutMs: PROBE_TIMEOUT_MS,
      platform: 'win32',
      ...(signal ? { signal } : {}),
    });
    if (run.code !== 0) {
      throw new EmbeddedError(
        'TOOL_FAILED',
        'Windows could not be asked which USB devices are attached.',
        {
          hint: `powershell.exe exited with code ${run.code}.`,
          remediation: [
            'Open Device Manager and look for a device with a warning icon under Other devices; that is the board with the missing driver.',
            'If PowerShell is blocked by policy, the driver diagnosis is unavailable but port listing still works.',
          ],
          stderrTail: run.stderr,
          details: { code: run.code },
        },
      );
    }
    return run.stdout;
  }
}

function awaitJoin<T>(
  entry: { promise: Promise<T>; controller: AbortController; waiters: number },
  signal: AbortSignal | undefined,
  onClear: () => void,
): Promise<T> {
  entry.waiters += 1;
  if (!signal) {
    return entry.promise.finally(() => {
      entry.waiters = Math.max(0, entry.waiters - 1);
    });
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) {
        onClear();
        entry.controller.abort();
      }
      reject(new EmbeddedError('CANCELLED', 'Windows USB device probe was cancelled.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    entry.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(err);
      },
    );
  });
}
