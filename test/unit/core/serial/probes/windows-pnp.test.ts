/**
 * The whole Windows path, exercised from any host.
 *
 * The probe is driven by a scripted `ProcessRunner` returning recorded output
 * and an `OsInfo` for `win32`, so these run on macOS and Linux too. Most of the
 * recordings are hand-written; `pnp-real-no-board.json` is the one real capture,
 * and `test/fixtures/os/README.md` says which is which.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { isEmbeddedError } from '../../../../../src/core/errors.js';
import { silentLogger } from '../../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../../src/core/os/platform.js';
import { SerialPortEnumerator } from '../../../../../src/core/serial/enumerator.js';
import {
  explainErrorCode,
  PNP_QUERY_SCRIPT,
  parseDeviceId,
  parsePnpDevices,
  powershellArgs,
  powershellPath,
  toProbeResult,
  WindowsPnpProbe,
} from '../../../../../src/core/serial/probes/windows-pnp.js';
import { isKnownDevVendor } from '../../../../../src/core/serial/usb-ids.js';
import { FakeProcessRunner } from '../../../../helpers/fake-runner.js';

// The enumerator tests below describe the captured machine, so the native
// binding must not report whatever is plugged into the machine running them.
vi.mock('serialport', () => ({
  SerialPort: { list: async () => [] },
}));

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, '../../../../fixtures/os/win32');
const load = (name: string) => fs.readFile(path.join(fixtures, name), 'utf8');

const windows = buildOsInfo('win32', { env: { SystemRoot: 'C:\\Windows' } });

function probeReturning(stdout: string, code = 0) {
  const runner = new FakeProcessRunner().on('powershell.exe').reply({ stdout, code });
  return { runner, probe: new WindowsPnpProbe({ os: windows, runner, logger: silentLogger() }) };
}

describe('device instance paths', () => {
  it('reads the vendor and product id out of the instance path', () => {
    expect(parseDeviceId('USB\\VID_10C4&PID_EA60\\0001')).toEqual({
      vendorId: '10c4',
      productId: 'ea60',
      serialNumber: '0001',
    });
  });

  it('reads the interface number of a composite device', () => {
    const parsed = parseDeviceId('USB\\VID_0483&PID_374B&MI_02\\6&1D2E5B7D&0&0002');
    expect(parsed.vendorId).toBe('0483');
    expect(parsed.productId).toBe('374b');
    expect(parsed.interfaceNumber).toBe('02');
  });

  it('does not mistake a synthesised instance id for a serial number', () => {
    // A CH340 reports no serial number, so Windows invents an instance id that
    // identifies the USB port rather than the board. Treating it as a serial
    // number would make the same board look like a new one on another port.
    expect(parseDeviceId('USB\\VID_1A86&PID_7523\\5&1B2C3D4E&0&2').serialNumber).toBeUndefined();
  });

  it('returns nothing rather than guessing for a path with no ids', () => {
    expect(parseDeviceId('USB\\ROOT_HUB30\\4&2A3B4C5D&0')).toEqual({});
  });
});

describe('Device Manager problem codes', () => {
  it('explains the code that means the driver was never installed', () => {
    const cm28 = explainErrorCode(28);
    expect(cm28?.driverMissing).toBe(true);
    expect(cm28?.explanation).toMatch(/not installed/i);
  });

  it('separates a missing driver from a driver that failed', () => {
    // Both show the same warning icon in Device Manager and need different fixes.
    expect(explainErrorCode(10)?.driverMissing).toBe(false);
    expect(explainErrorCode(43)?.driverMissing).toBe(false);
    expect(explainErrorCode(1)?.driverMissing).toBe(true);
    expect(explainErrorCode(10)?.explanation).toMatch(/cannot start/i);
    expect(explainErrorCode(43)?.explanation).toMatch(/fault/i);
  });

  it('treats a working device as having no problem at all', () => {
    expect(explainErrorCode(0)).toBeUndefined();
    expect(explainErrorCode(undefined)).toBeUndefined();
  });

  it('still says something useful about a code it does not know', () => {
    expect(explainErrorCode(99)?.explanation).toContain('99');
  });
});

describe('parsing recorded PowerShell output', () => {
  it('reads a healthy bridge under Ports, with its COM number', async () => {
    const devices = parsePnpDevices(await load('pnp-cp210x-healthy.json'));
    expect(devices).toHaveLength(1);
    expect(devices[0]?.portPath).toBe('COM5');
    expect(devices[0]?.pnpClass).toBe('Ports');
    expect(devices[0]?.vendorId).toBe('10c4');
    expect(toProbeResult(devices).devices[0]?.problem).toBeUndefined();
  });

  it('finds the CH340 that has no driver, no class and no port', async () => {
    // This device is invisible to `serialport`, which is the entire reason the
    // probe filters on vendor id instead of on PNPClass = Ports.
    const devices = parsePnpDevices(await load('pnp-ch340-no-driver.json'));
    expect(devices[0]?.pnpClass).toBeUndefined();
    expect(devices[0]?.portPath).toBeUndefined();
    expect(devices[0]?.errorCode).toBe(28);

    const probed = toProbeResult(devices).devices[0];
    expect(probed?.vendorId).toBe('1a86');
    expect(probed?.problem?.code).toBe('CM_28');
    expect(probed?.problem?.driverMissing).toBe(true);
  });

  it('attributes the COM port to the one ST-Link interface that has it', async () => {
    const devices = parsePnpDevices(await load('pnp-stlink-composite.json'));
    expect(devices).toHaveLength(4);
    const withPorts = devices.filter((d) => d.portPath);
    expect(withPorts).toHaveLength(1);
    expect(withPorts[0]?.interfaceNumber).toBe('02');
    expect(withPorts[0]?.portPath).toBe('COM7');

    const result = toProbeResult(devices);
    expect(result.ports).toEqual([
      expect.objectContaining({ path: 'COM7', vendorId: '0483', productId: '374b' }),
    ]);
    expect(result.devices.every((d) => d.problem === undefined)).toBe(true);
  });

  it('treats an empty device list as a success', async () => {
    expect(parsePnpDevices(await load('pnp-empty.json'))).toEqual([]);
    // Windows PowerShell 5.1 prints nothing at all for an empty collection.
    expect(parsePnpDevices('')).toEqual([]);
    expect(parsePnpDevices('   \r\n')).toEqual([]);
    expect(parsePnpDevices('null')).toEqual([]);
  });

  it('accepts the bare object PowerShell emits for a single result', async () => {
    const devices = parsePnpDevices(await load('pnp-ftdi-cannot-start-compressed.json'));
    expect(devices).toHaveLength(1);
    expect(devices[0]?.serialNumber).toBe('A50285BI');
    expect(toProbeResult(devices).devices[0]?.problem?.code).toBe('CM_10');
  });

  it('reports unparseable output as an error naming what to try next', () => {
    try {
      parsePnpDevices('At line:1 char:1 + Get-CimInstance : Access denied');
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isEmbeddedError(err, 'TOOL_FAILED')).toBe(true);
      if (isEmbeddedError(err)) expect(err.remediation?.length).toBeGreaterThan(0);
    }
  });
});

/**
 * The one real capture: Windows 11 Pro with a hub, a webcam, Wi-Fi and
 * Bluetooth dongles and an HID receiver attached, and no development board.
 * It is the evidence that the hand-written fixtures above guessed the shape
 * right, and the guard against the doctor calling a webcam a board.
 */
describe('a real Windows 11 capture with no board attached', () => {
  const REAL = 'pnp-real-no-board.json';

  it('parses every device PowerShell 5.1 actually emitted', async () => {
    const raw = await load(REAL);
    // These are properties of the real output the hand-written fixtures could
    // only assume: `&` arrives escaped as &, the line ends in CRLF, and
    // an array of several results comes out on one compressed line.
    expect(raw).toContain('\\u0026');
    expect(raw.endsWith('\r\n')).toBe(true);
    expect(raw.trimEnd().split('\n')).toHaveLength(1);

    const devices = parsePnpDevices(raw);
    expect(devices).toHaveLength(10);
    for (const device of devices) {
      expect(device.vendorId, device.deviceId).toMatch(/^[0-9a-f]{4}$/);
      expect(device.productId, device.deviceId).toMatch(/^[0-9a-f]{4}$/);
      expect(device.errorCode, device.deviceId).toBe(0);
    }
    expect(devices.map((d) => d.vendorId)).toEqual(
      expect.arrayContaining(['05e3', '2357', '046d', '1a2c']),
    );
    expect(toProbeResult(devices).devices.every((d) => d.problem === undefined)).toBe(true);
  });

  it('reads the interface number of real composite children and not of their parent', async () => {
    const devices = parsePnpDevices(await load(REAL));

    const webcam = devices.filter((d) => d.vendorId === '046d' && d.productId === '081b');
    expect(webcam.map((d) => d.interfaceNumber ?? 'parent').sort()).toEqual(['00', '02', 'parent']);

    const receiver = devices.filter((d) => d.vendorId === '1a2c' && d.productId === '95f4');
    expect(receiver.map((d) => d.interfaceNumber ?? 'parent').sort()).toEqual([
      '00',
      '01',
      'parent',
    ]);
    expect(receiver.find((d) => d.interfaceNumber === undefined)?.name).toBe(
      'USB Composite Device',
    );
  });

  it('takes a real serial number but not a synthesised instance id', async () => {
    const devices = parsePnpDevices(await load(REAL));
    const byId = (fragment: string) => devices.find((d) => d.deviceId.includes(fragment));

    // The hub and the composite children have no USB serial, so Windows made
    // up an id containing `&`; only the redacted ones were real serials.
    expect(byId('VID_05E3&PID_0608')?.serialNumber).toBeUndefined();
    expect(byId('VID_046D&PID_081B&MI_00')?.serialNumber).toBeUndefined();
    expect(byId('VID_2357&PID_0604')?.serialNumber).toBe('REDACTED0003');
    expect(byId('VID_046D&PID_081B\\')?.serialNumber).toBe('REDACTED0002');
  });

  it('does not read a parenthesised model name as a COM port', async () => {
    // The webcam's friendly name is "Logi USB Camera (C310 HD WebCam)". Only a
    // `(COMn)` suffix means Windows assigned a port.
    const result = toProbeResult(parsePnpDevices(await load(REAL)));
    expect(result.ports).toEqual([]);
    expect(result.devices.every((d) => d.portPath === undefined)).toBe(true);
  });

  it('recognises none of these vendors as a maker of development hardware', async () => {
    const devices = parsePnpDevices(await load(REAL));
    for (const device of devices) {
      expect(isKnownDevVendor(device.vendorId), `${device.name} (${device.vendorId})`).toBe(false);
    }
  });

  it('lets the doctor report neither a missing driver nor a port for a webcam or a dongle', async () => {
    // `devicesWithoutPorts` is what embedded_doctor calls. A false positive
    // here would tell a user with no board attached to install a driver.
    const { probe } = probeReturning(await load(REAL));
    const logger = silentLogger();
    const enumerator = new SerialPortEnumerator(logger, { os: windows, probe });

    await expect(enumerator.devicesWithoutPorts()).resolves.toEqual([]);
    await expect(enumerator.list({ includeAll: true })).resolves.toEqual([]);
  });
});

describe('invoking PowerShell', () => {
  it('runs the interpreter as an executable, never as a command string', async () => {
    const { runner, probe } = probeReturning(await load('pnp-cp210x-healthy.json'));
    await probe.scan();

    const call = runner.calls[0];
    expect(call?.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(call?.args.slice(0, 5)).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
    ]);
    expect(call?.args).toHaveLength(6);
    expect(call?.options.timeoutMs).toBe(10_000);
    expect(call?.options.platform).toBe('win32');
  });

  it('resolves the interpreter from SystemRoot rather than trusting PATH', () => {
    const relocated = buildOsInfo('win32', { env: { SystemRoot: 'D:\\Win' } });
    expect(powershellPath(relocated)).toBe(
      'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
    expect(powershellPath(buildOsInfo('win32', { env: {} }))).toContain('C:\\Windows');
  });

  it('never builds a relative interpreter path from an empty or relative SystemRoot', () => {
    for (const env of [{ SystemRoot: '' }, { SystemRoot: 'Windows' }, { SystemRoot: '\\Win' }]) {
      expect(powershellPath(buildOsInfo('win32', { env }))).toBe(
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      );
    }
    const fallsThrough = buildOsInfo('win32', { env: { SystemRoot: '', windir: 'E:\\OS' } });
    expect(powershellPath(fallsThrough)).toBe(
      'E:\\OS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
  });

  it('uses a script that needs no quoting on the Windows command line', () => {
    // Node escapes double quotes when it builds the command line and PowerShell
    // then reparses it. Single quotes throughout means neither can mangle it.
    expect(PNP_QUERY_SCRIPT).not.toContain('"');
    expect(PNP_QUERY_SCRIPT).toContain('Win32_PnPEntity');
    expect(PNP_QUERY_SCRIPT).toContain("-Filter 'DeviceID LIKE ''USB\\\\VID_%'''");
    expect(PNP_QUERY_SCRIPT).toContain(
      '-Property Name,DeviceID,PNPClass,Status,ConfigManagerErrorCode,Service,Manufacturer',
    );
    expect(PNP_QUERY_SCRIPT).toContain('ConfigManagerErrorCode');
    expect(PNP_QUERY_SCRIPT).toContain('-Compress');
    expect(powershellArgs()[5]).toBe(PNP_QUERY_SCRIPT);
  });

  it('does not pay for a PowerShell start on every call', async () => {
    const { runner, probe } = probeReturning(await load('pnp-empty.json'));
    await probe.scan();
    await probe.scan();
    expect(runner.calls).toHaveLength(1);

    await probe.scan({ refresh: true });
    expect(runner.calls).toHaveLength(2);
  });

  it('reports a failed query with steps a person can follow', async () => {
    const { probe } = probeReturning('', 1);
    await expect(probe.scan()).rejects.toSatisfy(
      (err: unknown) =>
        isEmbeddedError(err, 'TOOL_FAILED') &&
        (err.remediation ?? []).some((line) => line.includes('Device Manager')),
    );
  });

  it('coalesces concurrent scans into one PowerShell run and aborts only when all callers cancel', async () => {
    const stdout = await load('pnp-empty.json');
    let calls = 0;
    let runnerSignal: AbortSignal | undefined;
    let resolveRun: ((value: { code: number; stdout: string; stderr: string }) => void) | undefined;
    const runner = {
      run: async (_cmd: unknown, _args: unknown, opts?: { signal?: AbortSignal }) => {
        calls += 1;
        runnerSignal = opts?.signal;
        const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
          (resolve) => {
            resolveRun = resolve;
          },
        );
        return {
          ...result,
          signal: null,
          truncated: false,
          durationMs: 1,
          timedOut: false,
          cancelled: false,
          command: 'powershell.exe',
          args: [],
          display: 'powershell.exe',
        };
      },
    } as unknown as FakeProcessRunner;

    const probe = new WindowsPnpProbe({ os: windows, runner, logger: silentLogger() });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = probe.scan({ signal: c1.signal });
    const p2 = probe.scan({ signal: c2.signal });

    expect(calls).toBe(1);
    c1.abort();
    await expect(p1).rejects.toSatisfy((err: unknown) => isEmbeddedError(err, 'CANCELLED'));
    // One active caller remains, so the shared probe must not abort yet.
    expect(runnerSignal?.aborted).toBe(false);

    resolveRun?.({ code: 0, stdout, stderr: '' });
    await expect(p2).resolves.toMatchObject({ kind: 'windows-pnp', devices: [], ports: [] });

    // When the sole caller cancels, the underlying runner signal is aborted immediately.
    const c3 = new AbortController();
    const p3 = probe.scan({ refresh: true, signal: c3.signal });
    expect(calls).toBe(2);
    c3.abort();
    expect(runnerSignal?.aborted).toBe(true);
    await expect(p3).rejects.toSatisfy((err: unknown) => isEmbeddedError(err, 'CANCELLED'));
  });
});
