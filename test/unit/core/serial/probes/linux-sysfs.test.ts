/**
 * Reading USB devices from sysfs, on hand-written fixtures. These check the code
 * against the kernel documentation, not against a real Linux machine.
 */

import { describe, expect, it } from 'vitest';
import { silentLogger } from '../../../../../src/core/logging.js';
import {
  LinuxSysfsProbe,
  needsDirectUsb,
  readSysfsUsbDevices,
} from '../../../../../src/core/serial/probes/linux-sysfs.js';
import { FakeHostFs, hostFs } from '../../os/fake-host-fs.js';

function probe(fs: FakeHostFs): LinuxSysfsProbe {
  return new LinuxSysfsProbe({ fs, logger: silentLogger() });
}

describe('reading sysfs', () => {
  it('skips root hubs and interfaces, and reads each device', async () => {
    const devices = await readSysfsUsbDevices(await hostFs('sysfs-healthy-boards.json'));
    expect(devices.map((d) => d.name)).toEqual(['1-1', '1-2', '2-1']);

    const uno = devices.find((d) => d.vendorId === '2341');
    expect(uno?.serialNumber).toBe('REDACTED0001');
    expect(uno?.manufacturer).toBe('Arduino (www.arduino.cc)');
    expect(uno?.usbNode).toBe('/dev/bus/usb/001/005');
  });

  it('finds a tty in both layouts the kernel uses', async () => {
    const devices = await readSysfsUsbDevices(await hostFs('sysfs-healthy-boards.json'));
    expect(devices[0]?.interfaces[0]).toMatchObject({ driver: 'ch341', ttys: ['ttyUSB0'] });
    expect(devices[1]?.interfaces[0]).toMatchObject({ driver: 'cdc_acm', ttys: ['ttyACM0'] });
  });

  it('treats a machine with no USB in sysfs as empty, not broken', async () => {
    expect(await readSysfsUsbDevices(new FakeHostFs())).toEqual([]);
    await expect(probe(new FakeHostFs()).scan()).resolves.toMatchObject({
      kind: 'linux-sysfs',
      devices: [],
      ports: [],
    });
  });

  it('ignores a device that vanished between the listing and the read', async () => {
    const fs = new FakeHostFs({ files: { '/sys/bus/usb/devices/1-9/product': 'gone\n' } });
    expect(await readSysfsUsbDevices(fs)).toEqual([]);
  });
});

describe('the probe result', () => {
  it('pairs each device with its port', async () => {
    const result = await probe(await hostFs('sysfs-healthy-boards.json')).scan();
    expect(result.ports.map((p) => p.path)).toEqual(['/dev/ttyUSB0', '/dev/ttyACM0']);
    expect(result.devices[0]?.portPath).toBe('/dev/ttyUSB0');
    expect(result.devices[1]?.portPath).toBe('/dev/ttyACM0');
    expect(result.devices[1]?.problem).toBeUndefined();
  });

  it('caches, and refreshes on request', async () => {
    const fs = await hostFs('sysfs-healthy-boards.json');
    const scanner = probe(fs);
    await scanner.scan();
    const reads = fs.reads.length;
    await scanner.scan();
    expect(fs.reads).toHaveLength(reads);
    await scanner.scan({ refresh: true });
    expect(fs.reads.length).toBeGreaterThan(reads);
  });
});

describe('diagnosing a device with no port', () => {
  it('blames brltty when the interface went to usbfs and a rule names the chip', async () => {
    const result = await probe(await hostFs('sysfs-ch340-taken-by-brltty.json')).scan();
    const [device] = result.devices;
    expect(device?.problem?.code).toBe('LINUX_BRLTTY');
    expect(device?.problem?.remediation?.join(' ')).toContain('sudo apt remove brltty');
  });

  it('does not blame brltty when it is not installed', async () => {
    const fixture = await hostFs('sysfs-ch340-taken-by-brltty.json');
    const fs = new FakeHostFs({
      files: {
        '/sys/bus/usb/devices/1-3/idVendor': '1a86\n',
        '/sys/bus/usb/devices/1-3/idProduct': '7523\n',
        '/sys/bus/usb/devices/1-3:1.0/bInterfaceClass': 'ff\n',
      },
      links: { '/sys/bus/usb/devices/1-3:1.0/driver': await fixture.readlink(DRIVER_LINK) },
    });
    const [device] = (await probe(fs).scan()).devices;
    expect(device?.problem?.code).toBe('LINUX_USBFS_CLAIMED');
  });

  it('names the module when nothing bound the device', async () => {
    const [device] = (await probe(await hostFs('sysfs-cp2102-no-driver.json')).scan()).devices;
    expect(device?.problem?.code).toBe('LINUX_NO_DRIVER');
    expect(device?.problem?.driverMissing).toBe(true);
    expect(device?.problem?.remediation?.[0]).toContain('sudo modprobe cp210x');
  });
});

const DRIVER_LINK = '/sys/bus/usb/devices/1-3:1.0/driver';

describe('libusb permissions', () => {
  it('reports a probe with no serial function as a problem', async () => {
    const [stlink] = (await probe(await hostFs('sysfs-stlink-usb-denied.json')).scan()).devices;
    expect(stlink?.usbAccessDenied).toBe(true);
    expect(stlink?.problem?.code).toBe('LINUX_NO_USB_ACCESS');
    expect(stlink?.problem?.remediation?.join(' ')).toContain('99-embedded-mcp.rules');
  });

  it('flags a probe whose serial port works, without inventing a port problem', async () => {
    const result = await probe(await hostFs('sysfs-stlink-usb-denied.json')).scan();
    const nucleo = result.devices[1];
    expect(nucleo?.portPath).toBe('/dev/ttyACM1');
    expect(nucleo?.usbAccessDenied).toBe(true);
  });

  it('asks only about hardware that is reached through libusb', () => {
    expect(needsDirectUsb('0483', '3748')).toBe(true);
    expect(needsDirectUsb('0483', 'df11')).toBe(true);
    expect(needsDirectUsb('2e8a', '0003')).toBe(true);
    expect(needsDirectUsb('1366', '0105')).toBe(true);
    expect(needsDirectUsb('1a86', '7523')).toBe(false);
    expect(needsDirectUsb('2e8a', '000a')).toBe(false);
  });
});
