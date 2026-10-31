/**
 * The macOS probe, run against captured `ioreg` and `system_profiler` output.
 *
 * `test/fixtures/os/darwin` mixes real captures, with and without a board attached,
 * and hand-written recordings of output no Mac here has produced; see the README
 * there for which is which.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isEmbeddedError } from '../../../../../src/core/errors.js';
import { silentLogger } from '../../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../../src/core/os/platform.js';
import {
  IOREG_ARGS,
  locationTag,
  MacosUsbProbe,
  nodeBelongsTo,
  parseIoregSerialNodes,
  parsePlist,
  parseSystemProfilerUsb,
  SYSTEM_PROFILER_ARGS,
  toProbeResult,
} from '../../../../../src/core/serial/probes/macos-ioreg.js';
import { FakeProcessRunner } from '../../../../helpers/fake-runner.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, '../../../../fixtures/os/darwin');
const load = (name: string) => fs.readFile(path.join(fixtures, name), 'utf8');

const darwin = buildOsInfo('darwin');

function probeWith(ioreg: string, profiler: string) {
  const runner = new FakeProcessRunner()
    .on('ioreg')
    .reply({ stdout: ioreg })
    .on('system_profiler')
    .reply({ stdout: profiler });
  return { runner, probe: new MacosUsbProbe({ os: darwin, runner, logger: silentLogger() }) };
}

describe('plist parsing', () => {
  it('reads the dict, array, string, integer and boolean subset', () => {
    const value = parsePlist(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>name</key><string>CP2102</string>
  <key>idVendor</key><integer>4292</integer>
  <key>ok</key><true/>
  <key>boot</key><false/>
  <key>list</key><array><string>a</string><integer>2</integer></array>
  <key>nested</key><dict><key>deep</key><string>yes</string></dict>
</dict>
</plist>`);
    expect(value).toEqual({
      name: 'CP2102',
      idVendor: 4292,
      ok: true,
      boot: false,
      list: ['a', 2],
      nested: { deep: 'yes' },
    });
  });

  it('decodes entities and keeps empty strings', () => {
    const value = parsePlist(
      '<plist version="1.0"><dict><key>a &amp; b</key><string>x &lt; y</string>' +
        '<key>empty</key><string></string></dict></plist>',
    );
    expect(value).toEqual({ 'a & b': 'x < y', empty: '' });
  });

  it('keeps an entity past the end of Unicode as text, rather than losing the scan', () => {
    const value = parsePlist(
      '<plist version="1.0"><dict><key>a</key><string>&#x110000; &#1114112; ok &#x41;</string></dict></plist>',
    );
    expect(value).toEqual({ a: '&#x110000; &#1114112; ok A' });
  });

  it('returns nothing rather than throwing on output that is not a plist', () => {
    expect(parsePlist('')).toBeUndefined();
    expect(parsePlist('ioreg: error: no such class')).toBeUndefined();
  });
});

describe('ioreg serial nodes', () => {
  it('lists the pseudo-ports a Mac with no board attached reports', async () => {
    // Real capture. None of these is a development board, and none carries a
    // USB identity, which is exactly what marks them as noise.
    const nodes = parseIoregSerialNodes(await load('ioreg-no-board.xml'));
    expect(nodes.map((n) => n.calloutDevice)).toEqual([
      '/dev/cu.debug-console',
      '/dev/cu.Bluetooth-Incoming-Port',
      '/dev/cu.BluetoothHeadset-A',
      '/dev/cu.BluetoothHeadset-B',
    ]);
    expect(nodes.every((n) => n.vendorId === undefined)).toBe(true);
  });

  it('inherits the USB identity from the device that provides the node', async () => {
    const nodes = parseIoregSerialNodes(await load('ioreg-cp210x-nested.xml'));
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toEqual({
      calloutDevice: '/dev/cu.usbserial-0001',
      dialinDevice: '/dev/tty.usbserial-0001',
      ttyDevice: 'usbserial-0001',
      // ioreg prints these as decimal integers: 4292 and 60000.
      vendorId: '10c4',
      productId: 'ea60',
      serialNumber: '0001',
      productName: 'CP2102 USB to UART Bridge Controller',
    });
  });

  it('reads the flat form the plain command returns, identity or not', async () => {
    const nodes = parseIoregSerialNodes(await load('ioreg-flat-usbserial.xml'));
    expect(nodes.map((n) => n.calloutDevice)).toEqual([
      '/dev/cu.usbserial-0001',
      '/dev/cu.Bluetooth-Incoming-Port',
    ]);
    expect(nodes[0]?.vendorId).toBeUndefined();
  });
});

describe('system_profiler USB tree', () => {
  it('treats an empty USB tree as a success', async () => {
    expect(parseSystemProfilerUsb(await load('system-profiler-no-usb.json'))).toEqual([]);
    expect(parseSystemProfilerUsb('')).toEqual([]);
  });

  it('reads the identity out of the annotated hex fields', async () => {
    const devices = parseSystemProfilerUsb(await load('system-profiler-ch340-orphan.json'));
    expect(devices).toHaveLength(2);
    // system_profiler writes '0x10c4  (Silicon Laboratories, Inc.)', not a bare id.
    expect(devices[0]).toEqual({
      name: 'CP2102 USB to UART Bridge Controller',
      vendorId: '10c4',
      productId: 'ea60',
      serialNumber: '0001',
      locationId: '0x01100000 / 1',
      manufacturer: 'Silicon Labs',
    });
    expect(devices[1]?.vendorId).toBe('1a86');
    expect(devices[1]?.serialNumber).toBeUndefined();
  });

  it('finds a board under SPUSBHostDataType, where macOS 27 keeps it', async () => {
    // Real capture of the command the probe runs: the C3 is under the new data
    // type, and the old one came back empty with it plugged in.
    const raw = await load('system-profiler-esp32c3.json');
    expect(JSON.parse(raw).SPUSBDataType).toEqual([]);
    expect(parseSystemProfilerUsb(raw)).toEqual([
      {
        name: 'USB JTAG/serial debug unit',
        vendorId: '303a',
        productId: '1001',
        serialNumber: '00:11:22:33:44:55',
        locationId: '0x00100000',
        manufacturer: 'Espressif',
      },
    ]);
  });

  it('lists a device once when both data types report it', () => {
    const json = JSON.stringify({
      SPUSBHostDataType: [
        {
          _name: 'Bus',
          _items: [
            {
              _name: 'CP2102',
              USBDeviceKeyVendorID: '0x10c4',
              USBDeviceKeyProductID: '0xea60',
              USBDeviceKeySerialNumber: '0001',
              USBKeyLocationID: '0x01100000',
            },
          ],
        },
      ],
      SPUSBDataType: [
        {
          _name: 'Bus',
          _items: [
            {
              _name: 'CP2102',
              vendor_id: '0x10c4  (Silicon Laboratories, Inc.)',
              product_id: '0xea60',
              serial_num: '0001',
              location_id: '0x01100000 / 1',
            },
          ],
        },
      ],
    });
    expect(parseSystemProfilerUsb(json)).toHaveLength(1);
  });

  it('keeps two identical boards apart when neither has a serial number', () => {
    const board = (location: string) => ({
      _name: 'CH340',
      USBDeviceKeyVendorID: '0x1a86',
      USBDeviceKeyProductID: '0x7523',
      USBKeyLocationID: location,
    });
    const json = JSON.stringify({
      SPUSBHostDataType: [{ _items: [board('0x00100000'), board('0x00200000')] }],
    });
    expect(parseSystemProfilerUsb(json)).toHaveLength(2);
  });

  it('reports bad JSON as an error rather than an empty machine', () => {
    expect(() => parseSystemProfilerUsb('<not json>')).toThrowError();
    try {
      parseSystemProfilerUsb('<not json>');
    } catch (err) {
      expect(isEmbeddedError(err, 'TOOL_FAILED')).toBe(true);
    }
  });
});

describe('matching devices to their serial nodes', () => {
  it('derives the digits macOS puts in a usbmodem node name', () => {
    expect(locationTag('0x01100000 / 1')).toBe('11');
    expect(locationTag('0x14200000 / 3')).toBe('142');
    expect(locationTag('0x00100000')).toBe('1');
    expect(locationTag('0x00000000')).toBeUndefined();
    expect(locationTag(undefined)).toBeUndefined();
  });

  it('pairs a real board whose node is named after a one-digit location', async () => {
    // Real capture. Its serial number is a MAC address that is not in the node
    // name, so /dev/cu.usbmodem101 can only be reached from location 0x00100000.
    const nodes = parseIoregSerialNodes(await load('ioreg-serial-esp32c3.xml'));
    const devices = parseSystemProfilerUsb(await load('system-profiler-esp32c3.json'));
    const result = toProbeResult(devices, nodes);
    expect(result.devices.map((d) => d.portPath)).toEqual(['/dev/cu.usbmodem101']);
  });

  it('gives a matched port its identity, so the fallback can call it a board', async () => {
    const nodes = parseIoregSerialNodes(await load('ioreg-serial-esp32c3.xml'));
    const devices = parseSystemProfilerUsb(await load('system-profiler-esp32c3.json'));
    const { ports } = toProbeResult(devices, nodes);
    expect(ports.find((p) => p.path === '/dev/cu.usbmodem101')).toEqual({
      path: '/dev/cu.usbmodem101',
      vendorId: '303a',
      productId: '1001',
      serialNumber: '00:11:22:33:44:55',
      description: 'USB JTAG/serial debug unit',
    });
    // The Bluetooth and console nodes match no USB device and stay anonymous.
    expect(ports.filter((p) => p.vendorId === undefined)).toHaveLength(4);
  });

  it.each([
    ['inside a usbmodem name', '123', 'usbmodem11231'],
    ['of seven characters in the middle', '1234567', 'usbmodem12345671'],
    ['of one character, even at the end', '1', 'usbmodem101'],
  ])('does not let a short serial claim a node: %s', (_name, serial, node) => {
    const device = { name: 'a', serialNumber: serial };
    expect(nodeBelongsTo({ calloutDevice: `/dev/cu.${node}` }, device)).toBe(false);
  });

  it.each([
    ['a bridge whose serial ends the name', '0001', 'usbserial-0001'],
    ['a long serial with an interface number after it', 'ABCD1234', 'usbmodemABCD12341'],
  ])('still pairs %s', (_name, serial, node) => {
    const device = { name: 'a', serialNumber: serial };
    expect(nodeBelongsTo({ calloutDevice: `/dev/cu.${node}` }, device)).toBe(true);
  });

  it("does not let a short location tag claim another location's node", () => {
    const device = { name: 'a', vendorId: '303a', productId: '1001', locationId: '0x00100000' };
    const near = (name: string) =>
      nodeBelongsTo({ calloutDevice: `/dev/cu.usbmodem${name}` }, device);
    expect(near('101')).toBe(true);
    expect(near('1101')).toBe(false);
    expect(near('2101')).toBe(false);
    expect(near('14101')).toBe(false);
  });

  it('pairs a bridge with its node by the serial number in the node name', async () => {
    // The plain ioreg command gives the node no USB identity, so the device
    // node name is the only link macOS offers: /dev/cu.usbserial-0001.
    const nodes = parseIoregSerialNodes(await load('ioreg-flat-usbserial.xml'));
    const devices = parseSystemProfilerUsb(await load('system-profiler-ch340-orphan.json'));
    const result = toProbeResult(devices, nodes);

    const cp210x = result.devices.find((d) => d.vendorId === '10c4');
    expect(cp210x?.portPath).toBe('/dev/cu.usbserial-0001');
  });

  it('leaves a device with no node unattached, which is the signature of the fault', async () => {
    const nodes = parseIoregSerialNodes(await load('ioreg-flat-usbserial.xml'));
    const devices = parseSystemProfilerUsb(await load('system-profiler-ch340-orphan.json'));
    const ch340 = toProbeResult(devices, nodes).devices.find((d) => d.vendorId === '1a86');
    expect(ch340?.portPath).toBeUndefined();
    // macOS reports no error code of its own, so the probe invents none.
    expect(ch340?.problem).toBeUndefined();
  });

  it('pairs by identity when the registry dump carries one', async () => {
    const nodes = parseIoregSerialNodes(await load('ioreg-cp210x-nested.xml'));
    const devices = parseSystemProfilerUsb(await load('system-profiler-ch340-orphan.json'));
    const result = toProbeResult(devices, nodes);
    expect(result.devices.find((d) => d.vendorId === '10c4')?.portPath).toBe(
      '/dev/cu.usbserial-0001',
    );
    expect(result.ports[0]).toEqual(
      expect.objectContaining({ path: '/dev/cu.usbserial-0001', vendorId: '10c4' }),
    );
  });
});

describe('running the probe', () => {
  it('runs both tools as executables with argument vectors', async () => {
    const { runner, probe } = probeWith(
      await load('ioreg-flat-usbserial.xml'),
      await load('system-profiler-ch340-orphan.json'),
    );
    const result = await probe.scan();
    expect(result.kind).toBe('macos-usb');
    expect(result.devices).toHaveLength(2);

    const ioreg = runner.calls.find((c) => c.command.endsWith('ioreg'));
    expect(ioreg?.command).toBe('/usr/sbin/ioreg');
    expect(ioreg?.args).toEqual(IOREG_ARGS);
    const profiler = runner.calls.find((c) => c.command.endsWith('system_profiler'));
    expect(profiler?.command).toBe('/usr/sbin/system_profiler');
    expect(profiler?.args).toEqual(SYSTEM_PROFILER_ARGS);
    expect(profiler?.options.platform).toBe('darwin');
  });

  it('caches, so listing ports does not re-walk the USB tree', async () => {
    const { runner, probe } = probeWith(
      await load('ioreg-no-board.xml'),
      await load('system-profiler-no-usb.json'),
    );
    await probe.scan();
    await probe.scan();
    expect(runner.calls).toHaveLength(2);
    await probe.scan({ refresh: true });
    expect(runner.calls).toHaveLength(4);
  });

  it('still answers when only one of the two tools works', async () => {
    // A partial answer beats none: the USB inventory alone still shows what is
    // attached, and the port list has `serialport` as its other source.
    const runner = new FakeProcessRunner()
      .on('ioreg')
      .reply({ code: 1, stderr: 'ioreg: error' })
      .on('system_profiler')
      .reply({ stdout: await load('system-profiler-ch340-orphan.json') });
    const probe = new MacosUsbProbe({ os: darwin, runner, logger: silentLogger() });
    const result = await probe.scan();
    expect(result.ports).toEqual([]);
    expect(result.devices).toHaveLength(2);
  });

  it('reports a total failure with steps a person can follow', async () => {
    const runner = new FakeProcessRunner().default({ code: 127, stderr: 'not found' });
    const probe = new MacosUsbProbe({ os: darwin, runner, logger: silentLogger() });
    await expect(probe.scan()).rejects.toSatisfy(
      (err: unknown) => isEmbeddedError(err, 'TOOL_FAILED') && (err.remediation ?? []).length > 0,
    );
  });
});
