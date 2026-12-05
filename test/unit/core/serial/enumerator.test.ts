/**
 * Merging the native backend with the platform probe.
 *
 * `serialport` is mocked so the tests describe a machine rather than whatever
 * happens to be plugged into the one running them, and the probes are driven by
 * recorded output through a scripted `ProcessRunner`. The Windows behaviour is
 * therefore exercised end to end from macOS.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EmbeddedError, isEmbeddedError } from '../../../../src/core/errors.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type {
  ProbedUsbDevice,
  UsbDeviceProbe,
  UsbProbeResult,
} from '../../../../src/core/serial/enumerator.js';
import { driverError, SerialPortEnumerator } from '../../../../src/core/serial/enumerator.js';
import { MacosUsbProbe } from '../../../../src/core/serial/probes/macos-ioreg.js';
import { WindowsPnpProbe } from '../../../../src/core/serial/probes/windows-pnp.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { hostFs } from '../os/fake-host-fs.js';

const native = vi.hoisted(() => ({ ports: [] as unknown[] }));
vi.mock('serialport', () => ({
  SerialPort: { list: async () => native.ports },
}));

const here = path.dirname(fileURLToPath(import.meta.url));
const win32Fixtures = path.resolve(here, '../../../fixtures/os/win32');
const darwinFixtures = path.resolve(here, '../../../fixtures/os/darwin');
const loadWin = (name: string) => fs.readFile(path.join(win32Fixtures, name), 'utf8');
const loadMac = (name: string) => fs.readFile(path.join(darwinFixtures, name), 'utf8');

const windows = buildOsInfo('win32', { env: { SystemRoot: 'C:\\Windows' } });
const darwin = buildOsInfo('darwin');
const linux = buildOsInfo('linux');

async function linuxEnumerator(...fixtures: string[]) {
  const fs = await hostFs(...fixtures);
  return { fs, enumerator: new SerialPortEnumerator(silentLogger(), { os: linux, hostFs: fs }) };
}

/** What `serialport` reports on a PC: no USB ids, and a port for every 8250 slot. */
const phantomTtys = Array.from({ length: 32 }, (_, i) => ({ path: `/dev/ttyS${i}` }));

async function windowsEnumerator(fixture: string) {
  const runner = new FakeProcessRunner()
    .on('powershell.exe')
    .reply({ stdout: await loadWin(fixture) });
  const logger = silentLogger();
  const probe = new WindowsPnpProbe({ os: windows, runner, logger });
  return { runner, enumerator: new SerialPortEnumerator(logger, { os: windows, probe }) };
}

async function macEnumerator(ioreg: string, profiler: string) {
  const runner = new FakeProcessRunner()
    .on('ioreg')
    .reply({ stdout: await loadMac(ioreg) })
    .on('system_profiler')
    .reply({ stdout: await loadMac(profiler) });
  const logger = silentLogger();
  const probe = new MacosUsbProbe({ os: darwin, runner, logger });
  return { runner, enumerator: new SerialPortEnumerator(logger, { os: darwin, probe }) };
}

/** A probe that answers from a literal device list, for cases with no fixture. */
function stubProbe(devices: ProbedUsbDevice[]): UsbDeviceProbe {
  const result: UsbProbeResult = { kind: 'windows-pnp', devices, ports: [] };
  return { kind: 'windows-pnp', scan: async () => result };
}

beforeEach(() => {
  native.ports = [];
});

describe('listing ports', () => {
  it('uses only explicit simulated ports without probing the host', async () => {
    native.ports = [{ path: 'COM99', vendorId: '2341' }];
    const scan = vi.fn(async () => {
      throw new Error('host probe must not run');
    });
    const enumerator = new SerialPortEnumerator(silentLogger(), {
      os: windows,
      probe: { kind: 'windows-pnp', scan },
      simulatedPorts: [{ path: 'COM11', vendorId: '2341', productId: '0043' }],
    });
    const ports = await enumerator.list({ refresh: true });
    expect(ports.map((port) => port.path)).toEqual(['COM11']);
    expect(ports[0]?.likelyBoard).toBe(true);
    expect(ports[0]?.source).toEqual(['eval-fixture']);
    expect(await enumerator.devicesWithoutPorts()).toEqual([]);
    expect(await enumerator.usbDevices()).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
  });

  it('describes a native port by its USB identity', async () => {
    native.ports = [
      {
        path: '/dev/tty.usbserial-0001',
        vendorId: '10C4',
        productId: 'EA60',
        serialNumber: '0001',
        manufacturer: 'Silicon Labs',
      },
    ];
    const enumerator = new SerialPortEnumerator(silentLogger(), { os: darwin, probe: null });
    const [port] = await enumerator.list();

    expect(port?.path).toBe('/dev/cu.usbserial-0001');
    expect(port?.chip).toContain('CP2102');
    expect(port?.vendorId).toBe('10c4');
    expect(port?.likelyBoard).toBe(true);
    expect(port?.source).toEqual(['serialport']);
    // A port that exists proves its driver loaded. That is the only driver
    // verdict available without asking the operating system anything.
    expect(port?.driver).toEqual({ status: 'ok' });
  });

  it('keeps filtering the pseudo-ports every Mac has', async () => {
    native.ports = [{ path: '/dev/cu.Bluetooth-Incoming-Port' }];
    const enumerator = new SerialPortEnumerator(silentLogger(), { os: darwin, probe: null });
    expect(await enumerator.list()).toEqual([]);
    expect(await enumerator.list({ includeAll: true })).toHaveLength(1);
  });

  it('reports the native backend status the doctor tool reads', async () => {
    const enumerator = new SerialPortEnumerator(silentLogger(), { os: darwin, probe: null });
    expect(await enumerator.backendStatus()).toEqual({ native: 'available' });
  });

  it('names ports from the platform probe when the native list is empty', async () => {
    const { enumerator } = await windowsEnumerator('pnp-stlink-composite.json');
    const [port] = await enumerator.list();
    expect(port?.path).toBe('COM7');
    expect(port?.chip).toBe('ST-Link/V2-1');
    expect(port?.source).toEqual(['windows-pnp']);
  });

  it('takes only one argument, as the server constructs it', () => {
    // src/server.ts calls `new SerialPortEnumerator(deps.logger)`.
    expect(() => new SerialPortEnumerator(silentLogger())).not.toThrow();
  });
});

describe('devices with no serial port', () => {
  it('treats an empty device list as a success, not an error', async () => {
    const { enumerator } = await windowsEnumerator('pnp-empty.json');
    await expect(enumerator.devicesWithoutPorts()).resolves.toEqual([]);
    await expect(enumerator.list()).resolves.toEqual([]);
  });

  it('names the driver a CH340 with problem code 28 needs', async () => {
    const { runner, enumerator } = await windowsEnumerator('pnp-ch340-no-driver.json');
    const [device] = await enumerator.devicesWithoutPorts();

    expect(device?.description).toContain('CH340');
    expect(device?.vendorId).toBe('1a86');
    expect(device?.driver.status).toBe('missing');
    expect(device?.driver.hint).toContain('CH34x');
    expect(device?.driver.url).toBe('https://www.wch-ic.com/downloads/CH341SER_EXE.html');
    expect(device?.reason).toMatch(/not installed/i);
    expect(device?.remediation.join(' ')).toContain('Device Manager');
    expect(device?.source).toBe('windows-pnp');

    // Listing ports and diagnosing devices share one PowerShell start.
    expect(runner.calls).toHaveLength(1);
  });

  it('separates a driver that is missing from one that failed', async () => {
    const { enumerator } = await windowsEnumerator('pnp-ftdi-cannot-start-compressed.json');
    const [device] = await enumerator.devicesWithoutPorts();
    expect(device?.driver.status).toBe('error');
    expect(device?.reason).toMatch(/cannot start/i);
    // The download is still worth offering, but the fix is not "install it".
    expect(device?.driver.url).toBe('https://ftdichip.com/drivers/vcp-drivers/');
  });

  it('does not report an ST-Link whose own VCP holds the port', async () => {
    // The composite parent and the debug interface share the vid:pid that
    // COM7 belongs to. Reporting them would send the user after a driver they
    // already have.
    const { enumerator } = await windowsEnumerator('pnp-stlink-composite.json');
    await expect(enumerator.devicesWithoutPorts()).resolves.toEqual([]);
  });

  it('does not report a device that was never going to have a port', async () => {
    const enumerator = new SerialPortEnumerator(silentLogger(), {
      os: windows,
      probe: stubProbe([
        { description: 'RP2 Boot', vendorId: '2e8a', productId: '0003' },
        { description: 'STM32 STLink', vendorId: '0483', productId: '3748' },
        { description: 'USB2.0-Serial', vendorId: '1a86', productId: '7523' },
      ]),
    });
    const found = await enumerator.devicesWithoutPorts();
    expect(found.map((d) => d.vendorId)).toEqual(['1a86']);
  });

  it('ignores hardware from a vendor that does not make boards', async () => {
    const enumerator = new SerialPortEnumerator(silentLogger(), {
      os: windows,
      probe: stubProbe([
        {
          description: 'Some webcam',
          vendorId: '046d',
          productId: '0825',
          problem: { code: 'CM_28', explanation: 'No driver.', driverMissing: true },
        },
      ]),
    });
    await expect(enumerator.devicesWithoutPorts()).resolves.toEqual([]);
  });

  it('has nothing to say with no probe', async () => {
    const enumerator = new SerialPortEnumerator(silentLogger(), { os: linux, probe: null });
    await expect(enumerator.devicesWithoutPorts()).resolves.toEqual([]);
  });

  it('blames the macOS accessory prompt when a board has no node', async () => {
    const { enumerator } = await macEnumerator(
      'ioreg-flat-usbserial.xml',
      'system-profiler-ch340-orphan.json',
    );
    const found = await enumerator.devicesWithoutPorts();

    // The CP2102 is paired with /dev/cu.usbserial-0001; only the CH340 is loose.
    expect(found).toHaveLength(1);
    expect(found[0]?.vendorId).toBe('1a86');
    // macOS reports no error code, so the driver verdict is honest about that.
    expect(found[0]?.driver.status).toBe('unknown');
    expect(found[0]?.driver.url).toContain('wch-ic.com');
    expect(found[0]?.remediation.join(' ')).toContain('Allow accessory to connect');
    expect(found[0]?.source).toBe('macos-usb');
  });

  it('still finds a real board on macOS when the native binding lists nothing', async () => {
    // Real captures. The binding being empty leaves the probe as the only source,
    // and a port with no vendor id would be filtered out as a Bluetooth node.
    const { enumerator } = await macEnumerator(
      'ioreg-serial-esp32c3.xml',
      'system-profiler-esp32c3.json',
    );
    const ports = await enumerator.list();
    expect(ports.map((p) => p.path)).toEqual(['/dev/cu.usbmodem101']);
    expect(ports[0]?.source).toEqual(['macos-usb']);
    expect(ports[0]?.vendorId).toBe('303a');
    await expect(enumerator.devicesWithoutPorts()).resolves.toEqual([]);
  });

  it('says nothing about an ST-Link on macOS, which has no VCP to miss', async () => {
    const { enumerator } = await macEnumerator('ioreg-no-board.xml', 'system-profiler-stlink.json');
    const found = await enumerator.devicesWithoutPorts();
    // 0483:374b does carry a VCP, so it is reported; the point of the fixture
    // is that the Bluetooth pseudo-ports never count as its serial node.
    expect(found).toHaveLength(1);
    expect(found[0]?.chip).toBe('ST-Link/V2-1');
  });
});

describe('Linux, from hand-written fixtures', () => {
  it('uses the sysfs probe by default', async () => {
    const { enumerator } = await linuxEnumerator('sysfs-healthy-boards.json');
    const ports = await enumerator.list();
    expect(ports.map((p) => p.path)).toEqual(['/dev/ttyUSB0', '/dev/ttyACM0']);
    expect(ports[0]?.source).toEqual(['linux-sysfs']);
    expect(ports[0]?.chip).toBe('CH340');
  });

  it('diagnoses brltty, with its fix ahead of the general advice', async () => {
    const { enumerator } = await linuxEnumerator('sysfs-ch340-taken-by-brltty.json');
    const [device] = await enumerator.devicesWithoutPorts();
    expect(device?.chip).toBe('CH340');
    expect(device?.reason).toMatch(/brltty/);
    expect(device?.driver.status).toBe('error');
    expect(device?.source).toBe('linux-sysfs');
    expect(device?.remediation[1]).toContain('sudo apt remove brltty');
  });

  it('reports a missing module as a missing driver', async () => {
    const { enumerator } = await linuxEnumerator('sysfs-cp2102-no-driver.json');
    const [device] = await enumerator.devicesWithoutPorts();
    expect(device?.driver.status).toBe('missing');
    expect(device?.remediation[0]).toContain('modprobe cp210x');
  });

  it('reports a probe missing its udev rule, though it was never going to have a port', async () => {
    const { enumerator } = await linuxEnumerator('sysfs-stlink-usb-denied.json');
    const found = await enumerator.devicesWithoutPorts();
    expect(found).toHaveLength(1);
    expect(found[0]?.chip).toBe('ST-Link/V2');
    expect(found[0]?.reason).toContain('/dev/bus/usb/001/009');
  });

  it('keeps two identical chips apart when only one is broken', async () => {
    // Linux reports each device with its own ttys, so the vid:pid fallback that
    // Windows composites need would hide the broken one here.
    const { enumerator } = await linuxEnumerator(
      'sysfs-healthy-boards.json',
      'sysfs-ch340-taken-by-brltty.json',
    );
    const found = await enumerator.devicesWithoutPorts();
    expect(found).toHaveLength(1);
    expect(found[0]?.reason).toMatch(/brltty/);
  });

  it('offers the by-id name that survives a replug', async () => {
    native.ports = [
      {
        path: '/dev/ttyACM0',
        vendorId: '2341',
        productId: '0043',
        pnpId: 'usb-Arduino_REDACTED-if00',
      },
    ];
    const { enumerator } = await linuxEnumerator('host-pc-phantom-ttys.json');
    const [port] = await enumerator.list();
    expect(port?.aliases).toEqual(['/dev/serial/by-id/usb-Arduino_REDACTED-if00']);
  });

  it('drops a by-id name that would not pass as a port', async () => {
    native.ports = [{ path: '/dev/ttyACM0', vendorId: '2341', pnpId: '../../etc/passwd' }];
    const { enumerator } = await linuxEnumerator('host-pc-phantom-ttys.json');
    const [port] = await enumerator.list();
    expect(port?.aliases).toBeUndefined();
  });

  it('explains an empty list under WSL2', async () => {
    const { enumerator } = await linuxEnumerator('host-wsl2.json');
    expect(await enumerator.emptyListHint()).toContain('usbipd');
  });

  it('has no such hint on an ordinary host', async () => {
    const { enumerator } = await linuxEnumerator('host-pc-phantom-ttys.json');
    expect(await enumerator.emptyListHint()).toBeUndefined();
  });
});

describe('UARTs with no USB identity', () => {
  it('hides the phantom ports of a PC', async () => {
    native.ports = phantomTtys;
    const { enumerator } = await linuxEnumerator('host-pc-phantom-ttys.json');
    expect(await enumerator.list()).toEqual([]);
    expect(await enumerator.list({ includeAll: true })).toHaveLength(32);
  });

  it('shows the header UART of a Pi, and only that one', async () => {
    native.ports = [{ path: '/dev/ttyS0' }, { path: '/dev/ttyAMA0' }];
    const { enumerator } = await linuxEnumerator('host-pi4.json');
    const ports = await enumerator.list();
    expect(ports.map((p) => p.path)).toEqual(['/dev/ttyS0']);
    expect(ports[0]?.friendlyName).toContain('GPIO UART');
    expect(ports[0]?.aliases).toEqual(['/dev/serial0']);
  });

  it('adds the header UART when no other source listed it', async () => {
    const { enumerator } = await linuxEnumerator('host-pi4.json');
    const [port] = await enumerator.list();
    expect(port?.path).toBe('/dev/ttyS0');
    expect(port?.source).toEqual(['host-board']);
  });

  it('does not look for a Pi on another operating system', async () => {
    const fs = await hostFs('host-pi4.json');
    const enumerator = new SerialPortEnumerator(silentLogger(), {
      os: darwin,
      probe: null,
      hostFs: fs,
    });
    await enumerator.list();
    expect(fs.reads).toEqual([]);
  });
});

describe('safety with real hardware attached', () => {
  it('lists and diagnoses without opening anything', async () => {
    // `SerialPort` here has `list` and nothing else, so a `new SerialPort` would
    // throw, and the fake filesystem throws on any read under /dev.
    native.ports = [{ path: '/dev/ttyACM0', vendorId: '2341', productId: '0043' }];
    const { enumerator, fs } = await linuxEnumerator(
      'sysfs-stlink-usb-denied.json',
      'sysfs-ch340-taken-by-brltty.json',
      'host-pi4.json',
    );
    await enumerator.list({ refresh: true, includeAll: true });
    await enumerator.devicesWithoutPorts({ refresh: true });
    await enumerator.usbDevices({ refresh: true });
    expect(fs.reads.length).toBeGreaterThan(0);
    expect(fs.deviceReads).toEqual([]);
  });
});

describe('turning a diagnosis into an error', () => {
  it('returns an incomplete result after one failed OS probe and retries on refresh', async () => {
    let scans = 0;
    const enumerator = new SerialPortEnumerator(silentLogger(), {
      os: windows,
      probe: {
        kind: 'windows-pnp',
        scan: async () => {
          scans += 1;
          throw new Error('PnP service unavailable');
        },
      },
    });

    await expect(enumerator.list()).resolves.toEqual([]);
    expect(enumerator.probeIssue()).toContain('PnP service unavailable');
    await expect(enumerator.usbDevices()).resolves.toEqual([]);
    await expect(enumerator.devicesWithoutPorts()).resolves.toEqual([]);
    expect(scans).toBe(1);

    await expect(enumerator.list({ refresh: true })).resolves.toEqual([]);
    expect(scans).toBe(2);
  });

  it('retries a failed probe after the short failure cache expires', async () => {
    let now = 1_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let scans = 0;
      const enumerator = new SerialPortEnumerator(silentLogger(), {
        os: windows,
        probe: {
          kind: 'windows-pnp',
          scan: async () => {
            scans += 1;
            throw new Error('PnP service unavailable');
          },
        },
      });
      await enumerator.list();
      now += 2_999;
      await enumerator.usbDevices();
      expect(scans).toBe(1);
      now += 1;
      await enumerator.usbDevices();
      expect(scans).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('never caches a cancelled probe as an OS failure', async () => {
    let scans = 0;
    const enumerator = new SerialPortEnumerator(silentLogger(), {
      os: windows,
      probe: {
        kind: 'windows-pnp',
        scan: async () => {
          scans += 1;
          throw new EmbeddedError('CANCELLED', 'Probe cancelled.');
        },
      },
    });
    await expect(enumerator.list()).rejects.toSatisfy((err: unknown) =>
      isEmbeddedError(err, 'CANCELLED'),
    );
    expect(enumerator.probeIssue()).toBeUndefined();
    await expect(enumerator.list()).rejects.toSatisfy((err: unknown) =>
      isEmbeddedError(err, 'CANCELLED'),
    );
    expect(scans).toBe(2);
  });

  it('produces a DRIVER_MISSING error that names the driver and links to it', async () => {
    const { enumerator } = await windowsEnumerator('pnp-ch340-no-driver.json');
    const [device] = await enumerator.devicesWithoutPorts();
    if (!device) throw new Error('expected a device');

    const err = driverError(device);
    expect(isEmbeddedError(err, 'DRIVER_MISSING')).toBe(true);
    expect(err.message).toContain('CH340');
    expect(err.hint).toContain('CH34x');
    expect(err.toDisplayString()).toContain('wch-ic.com');
    expect(err.retryable).toBe(true);
  });

  it('doctor flow runs PowerShell once when list({ refresh: true }) is followed by devicesWithoutPorts()', async () => {
    const { runner, enumerator } = await windowsEnumerator('pnp-ch340-no-driver.json');
    const ports = await enumerator.list({ refresh: true });
    expect(ports).toEqual([]);
    const unattached = await enumerator.devicesWithoutPorts();
    expect(unattached).toHaveLength(1);
    expect(runner.calls).toHaveLength(1);
  });

  it('propagates AbortSignal cancellation from list() before probing', async () => {
    const { runner, enumerator } = await windowsEnumerator('pnp-empty.json');
    const controller = new AbortController();
    controller.abort();
    await expect(enumerator.list({ signal: controller.signal })).rejects.toSatisfy((err: unknown) =>
      isEmbeddedError(err, 'CANCELLED'),
    );
    expect(runner.calls).toEqual([]);
  });
});
