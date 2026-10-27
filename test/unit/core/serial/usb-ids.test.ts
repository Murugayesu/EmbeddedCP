import { describe, expect, it } from 'vitest';
import {
  describeDevice,
  driverFor,
  expectsSerialPort,
  isKnownDevVendor,
  lookupUsb,
  normalizeId,
} from '../../../../src/core/serial/usb-ids.js';

describe('identifier normalisation', () => {
  it('accepts every spelling a platform uses for the same id', () => {
    // serialport reports '0x10c4' on macOS and '10C4' on Windows; system_profiler
    // writes '0x10c4  (Silicon Laboratories, Inc.)'.
    for (const spelling of ['0x10c4', '10C4', '10c4']) {
      expect(normalizeId(spelling)).toBe('10c4');
    }
    expect(normalizeId('1a')).toBe('001a');
  });
});

describe('device lookup', () => {
  it('names the chip and the boards it usually sits on', () => {
    const info = lookupUsb('1a86', '7523');
    expect(info?.chip).toBe('CH340');
    expect(info?.vendor).toBe('WCH');
    expect(describeDevice(info)).toContain('CH340');
  });

  it('falls back to the vendor for an unknown product from a known maker', () => {
    const info = lookupUsb('1915', 'abcd');
    expect(info?.vendor).toBe('Nordic Semiconductor');
    expect(info?.chip).toBe('Unknown');
  });

  it('knows nothing about a vendor that does not make development hardware', () => {
    expect(lookupUsb('05ac', '1234')).toBeUndefined();
    expect(isKnownDevVendor('05ac')).toBe(false);
    expect(isKnownDevVendor('1915')).toBe(true);
    expect(isKnownDevVendor(undefined)).toBe(false);
  });

  it('covers the STLINK-V3 product ids, which differ per variant', () => {
    for (const pid of ['374d', '374e', '374f', '3752', '3753', '3754']) {
      expect(lookupUsb('0483', pid)?.chip).toMatch(/STLINK-V3/);
    }
  });

  it('covers the Teensy, Adafruit and SparkFun ranges', () => {
    expect(lookupUsb('16c0', '0483')?.vendor).toBe('PJRC');
    expect(lookupUsb('239a', '0029')?.vendor).toBe('Adafruit');
    expect(lookupUsb('1b4f', '9205')?.vendor).toBe('SparkFun');
    // An unlisted product from these vendors is still development hardware.
    expect(lookupUsb('239a', '80f7')?.vendor).toBe('Adafruit');
  });
});

describe('serial port expectations', () => {
  it('expects a port from a USB-to-UART bridge', () => {
    expect(expectsSerialPort('10c4', 'ea60')).toBe(true);
    expect(expectsSerialPort('1a86', '7523')).toBe(true);
  });

  it('expects no port from a debug or bootloader endpoint', () => {
    // These are the false alarms: they are working perfectly and have no port.
    expect(expectsSerialPort('0483', '3748')).toBe(false); // ST-Link/V2 debug only
    expect(expectsSerialPort('0483', 'df11')).toBe(false); // STM32 in DFU
    expect(expectsSerialPort('2e8a', '0003')).toBe(false); // Pico in BOOTSEL
    expect(expectsSerialPort('16c0', '0478')).toBe(false); // Teensy HalfKay
  });

  it('still expects a port from the ST-Link variants that carry a VCP', () => {
    expect(expectsSerialPort('0483', '374b')).toBe(true);
    expect(expectsSerialPort('0483', '374e')).toBe(true);
  });

  it('says nothing about hardware it does not recognise', () => {
    expect(expectsSerialPort('05ac', '1234')).toBe(false);
    expect(expectsSerialPort(undefined, undefined)).toBe(false);
  });
});

describe('driver hints', () => {
  it('names a real download for the chips that need one on Windows', () => {
    const ch340 = driverFor('win32', '1a86', '7523');
    expect(ch340?.name).toContain('CH34x');
    expect(ch340?.url).toMatch(/^https:\/\/www\.wch-ic\.com\//);

    const cp210x = driverFor('win32', '10c4', 'ea60');
    expect(cp210x?.name).toContain('CP210x');
    expect(cp210x?.url).toMatch(/^https:\/\/www\.silabs\.com\//);

    const stlink = driverFor('win32', '0483', '374b');
    expect(stlink?.url).toMatch(/^https:\/\/www\.st\.com\//);
  });

  it('gives a different answer per platform', () => {
    expect(driverFor('darwin', '1a86', '7523')?.url).toContain('MAC');
    // ST provides no macOS driver: the CDC class driver handles the VCP there.
    expect(driverFor('darwin', '0483', '374b')).toBeUndefined();
    expect(driverFor('linux', '1a86', '7523')).toBeUndefined();
  });

  it('has no driver to suggest for a device the OS binds itself', () => {
    expect(driverFor('win32', '303a', '1001')).toBeUndefined();
    expect(driverFor('win32', '2e8a', '000a')).toBeUndefined();
  });

  it('marks the drivers recent operating systems already ship', () => {
    expect(driverFor('darwin', '0403', '6001')?.bundled).toBe('always');
    expect(driverFor('darwin', '10c4', 'ea60')?.bundled).toBe('recent');
  });
});
