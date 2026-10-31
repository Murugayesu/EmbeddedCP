import { describe, expect, it } from 'vitest';
import {
  isLikelyBoardPort,
  isValidPortName,
  portKey,
  preferCallout,
  samePort,
  toCliPath,
  toOpenPath,
} from '../../../../src/core/os/ports.js';
import { PORT_PAYLOADS } from '../../../helpers/port-payloads.js';

describe('portKey', () => {
  it('treats every Windows spelling of a COM port as one device', () => {
    const spellings = ['COM7', 'com7', '\\\\.\\COM7', '\\\\?\\COM7'];
    const keys = new Set(spellings.map(portKey));
    expect(keys.size).toBe(1);
  });

  it('treats the macOS call-out and dial-in nodes as one device', () => {
    // This is the case that lets a monitor and a flash collide: they are the
    // same hardware behind two device files.
    expect(samePort('/dev/cu.usbserial-0001', '/dev/tty.usbserial-0001')).toBe(true);
  });

  it('keeps genuinely different ports apart', () => {
    expect(samePort('COM7', 'COM17')).toBe(false);
    expect(samePort('/dev/cu.usbserial-0001', '/dev/cu.usbserial-0002')).toBe(false);
  });

  it.each([
    'ttyUSB0',
    'ttyACM0',
    'ttyS0',
    'ttyAMA0',
    'ttyAML0',
    'ttyGS0',
    'ttyO1',
    'ttyTHS2',
    'ttyXRUSB0',
    'ttymxc0',
    'ttyCH343USB0',
    'rfcomm0',
  ])('canonicalises the Linux node %s', (name) => {
    expect(portKey(`/dev/${name}`)).toBe(`dev:${name.toLowerCase()}`);
  });

  it('sees through every spelling that differs only in text', () => {
    expect(samePort('/dev/ttyUSB0', '/dev//ttyUSB0')).toBe(true);
    expect(samePort('/dev/ttyUSB0', ' /dev/ttyUSB0 ')).toBe(true);
    expect(samePort('/dev/ttyUSB0', '/dev/serial/by-id/../../ttyUSB0')).toBe(true);
  });

  it('keeps a symlink exactly as spelled, so it can be followed from the key', () => {
    const byId = '/dev/serial/by-id/usb-Arduino_REDACTED-if00';
    expect(portKey(byId)).toBe(byId);
    expect(portKey('/dev/serial0')).toBe('/dev/serial0');
  });

  it('does not pretend to know what a symlink points at', () => {
    // Resolving one takes I/O: see port-identity.test.ts.
    expect(samePort('/dev/serial0', '/dev/ttyS0')).toBe(false);
  });
});

describe('port path forms', () => {
  it('uses the device-namespace prefix for COM10 and above when opening', () => {
    expect(toOpenPath('COM10')).toBe('\\\\.\\COM10');
    expect(toOpenPath('COM3')).toBe('\\\\.\\COM3');
  });

  it('hands CLI tools the plain spelling, which is all they accept', () => {
    expect(toCliPath('\\\\.\\COM10')).toBe('COM10');
    expect(toCliPath('/dev/cu.usbmodem1234')).toBe('/dev/cu.usbmodem1234');
  });

  it('prefers the call-out node, which does not block on carrier detect', () => {
    expect(preferCallout('/dev/tty.usbserial-A1')).toBe('/dev/cu.usbserial-A1');
    expect(preferCallout('/dev/cu.usbserial-A1')).toBe('/dev/cu.usbserial-A1');
  });
});

describe('port filtering', () => {
  it('excludes the pseudo-ports every Mac reports', () => {
    expect(isLikelyBoardPort('/dev/cu.Bluetooth-Incoming-Port')).toBe(false);
    expect(isLikelyBoardPort('/dev/cu.debug-console')).toBe(false);
    expect(isLikelyBoardPort('/dev/cu.usbserial-0001')).toBe(true);
  });

  it('rejects malformed port names', () => {
    expect(isValidPortName('COM3')).toBe(true);
    expect(isValidPortName('/dev/cu.usbmodem1')).toBe(true);
    expect(isValidPortName('')).toBe(false);
    expect(isValidPortName('/etc/passwd; rm -rf /')).toBe(false);
  });

  it.each([
    '/dev/ttyUSB0',
    '/dev/ttyAMA0',
    '/dev/serial0',
    '/dev/rfcomm0',
    '/dev/serial/by-id/usb-Arduino__www.arduino.cc__0043_REDACTED-if00',
    '/dev/serial/by-id/usb-Silicon_Labs_CP2102_USB_to_UART_Bridge_Controller_0001-if00-port0',
    '/dev/serial/by-id/usb-Acme_Inc.._1234-if00',
    '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.0-port0',
    '/dev/serial/by-path/platform-fd500000.pcie-pci-0000:01:00.0-usb-0:1.3:1.0-port0',
    '/dev/serial/by-id/usb-Acme,_Inc._1234-if00',
  ])('accepts the Linux port %s', (port) => {
    expect(isValidPortName(port)).toBe(true);
  });

  it.each([
    '/dev/null',
    '/dev/zero',
    '/dev/mem',
    '/dev/sda',
    '/dev/disk0',
    '/dev/random',
    '/dev/tty',
    '/dev/console',
    '/dev/serial',
    '/dev/cu.',
  ])('refuses %s, which is under /dev but not a serial port', (port) => {
    expect(isValidPortName(port)).toBe(false);
  });

  it.each([
    '/dev/ttyUSB0',
    '/dev/ttyACM1',
    '/dev/ttyS0',
    '/dev/ttyTHS1',
    '/dev/rfcomm0',
    '/dev/serial0',
    '/dev/cu.usbmodem101',
    '/dev/tty.usbserial-0001',
    '/dev/cu.Bluetooth-Incoming-Port',
  ])('still accepts the serial node %s', (port) => {
    expect(isValidPortName(port)).toBe(true);
  });

  it('refuses = anywhere in a stable name', () => {
    expect(isValidPortName('/dev/serial/by-id/usb-x=y-if00')).toBe(false);
    expect(isValidPortName('/dev/serial/by-path/a=b')).toBe(false);
  });

  it.each(['COM5', 'com5', 'COM250', '\\\\.\\COM10'])('accepts the Windows port %s', (port) => {
    expect(isValidPortName(port)).toBe(true);
  });

  it.each(PORT_PAYLOADS)('refuses the injection payload %j', (port) => {
    expect(isValidPortName(port)).toBe(false);
  });

  it.each([
    ...'"\'&|;$`<>()*?[]{}!^%~\\'.split(''),
    ' ',
    '\t',
    '\r',
    '\n',
    '\u0000',
    '\u001b',
    '\u007f',
  ])('never lets %j through, in either kind of /dev name or after a COM number', (char) => {
    expect(isValidPortName(`COM5${char}`)).toBe(false);
    expect(isValidPortName(`/dev/ttyUSB0${char}`)).toBe(false);
    expect(isValidPortName(`/dev/ttyUSB0${char}x`)).toBe(false);
    expect(isValidPortName(`/dev/serial/by-id/usb${char}x`)).toBe(false);
  });

  it('is a test of the whole string, not of a port somewhere inside it', () => {
    expect(isValidPortName('xCOM5')).toBe(false);
    expect(isValidPortName('COM5x')).toBe(false);
    expect(isValidPortName('x/dev/ttyUSB0')).toBe(false);
  });

  it.each(['COM0', 'COM', 'COM1000', '\\\\?\\COM7', '\\\\.\\COM', 'LPT1'])(
    'refuses %j, which names no serial port a tool can open',
    (port) => {
      expect(isValidPortName(port)).toBe(false);
    },
  );

  it.each([
    '/dev/..',
    '/dev/.',
    '/dev/../etc/passwd',
    '/dev/serial/by-id/..',
    '/dev/serial/by-id/.',
    '/dev/serial/by-id/../../etc/passwd',
    '/dev/serial/by-path/../by-id/x',
    '/dev/serial/by-id',
    '/dev/serial/by-id/',
    '/dev/serial/other/x',
    '/dev/bus/usb/001/002',
    '/dev/serial/by-id/x;reboot',
    '/dev/serial/by-id/x y',
    '/dev/serial/by-id/x$(reboot)',
    '/dev/serial/by-id/x`reboot`',
    '/dev/serial/by-id/x|y',
    '/dev/serial/by-id/x\ny',
    '/dev/ttyUSB0\n/etc/passwd',
    '--port=/dev/ttyUSB0',
    `/dev/serial/by-id/${'x'.repeat(300)}`,
    `/dev/${'x'.repeat(200)}`,
  ])('refuses %j', (port) => {
    expect(isValidPortName(port)).toBe(false);
  });
});
