/**
 * The whole Windows path, exercised from macOS.
 *
 * PowerShell cannot run here, so the probe is driven by a scripted
 * `ProcessRunner` returning recorded output and an `OsInfo` for `win32`. That
 * covers everything except the shape of the recording itself, which is why the
 * fixtures are documented in `fixtures/os/README.md` as hand-written.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isEmbeddedError } from '../../../../../src/core/errors.js';
import { silentLogger } from '../../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../../src/core/os/platform.js';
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
import { FakeProcessRunner } from '../../../../helpers/fake-runner.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, '../../../../../fixtures/os/win32');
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

  it('uses a script that needs no quoting on the Windows command line', () => {
    // Node escapes double quotes when it builds the command line and PowerShell
    // then reparses it. Single quotes throughout means neither can mangle it.
    expect(PNP_QUERY_SCRIPT).not.toContain('"');
    expect(PNP_QUERY_SCRIPT).toContain('Win32_PnPEntity');
    expect(PNP_QUERY_SCRIPT).toContain("'USB\\VID_*'");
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
});
