import { describe, expect, it } from 'vitest';
import { USB_ENTRIES } from '../../../../src/core/boards/usb/index.js';
import { NATIVE_USB_NOTE } from '../../../../src/core/boards/usb/types.js';
import { openResetRisk } from '../../../../src/core/serial/open-reset.js';
import {
  describeDevice,
  driverFor,
  expectsSerialPort,
  isKnownDevVendor,
  lookupUsb,
  normalizeId,
  usbLink,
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
    for (const pid of ['374d', '374e', '374f', '3753', '3754', '3757']) {
      expect(lookupUsb('0483', pid)?.chip).toMatch(/STLINK-V3/);
    }
  });

  it('covers the Teensy, Adafruit and SparkFun ranges', () => {
    expect(lookupUsb('16c0', '0483')?.vendor).toBe('PJRC');
    expect(lookupUsb('239a', '0029')?.vendor).toBe('Adafruit');
    expect(lookupUsb('1b4f', '9205')?.vendor).toBe('SparkFun');
    // An unlisted product from these vendors is still development hardware.
    expect(lookupUsb('239a', 'fff0')?.vendor).toBe('Adafruit');
    expect(lookupUsb('239a', 'fff0')?.chip).toBe('Unknown');
  });
});

describe('table integrity', () => {
  it('holds no vid:pid twice, since a later row would silently replace an earlier one', () => {
    const keys = USB_ENTRIES.map(([vid, pid]) => `${vid}:${pid}`);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  it('writes every id as four lowercase hex digits, the form lookups compare against', () => {
    for (const [vid, pid] of USB_ENTRIES) {
      expect(`${vid}:${pid}`).toMatch(/^[0-9a-f]{4}:[0-9a-f]{4}$/);
    }
  });

  it('names a chip and a vendor on every row', () => {
    for (const [vid, pid, info] of USB_ENTRIES) {
      expect(info.chip, `${vid}:${pid}`).not.toBe('');
      expect(info.vendor, `${vid}:${pid}`).not.toBe('');
    }
  });
});

describe('ids this table used to get wrong', () => {
  it('calls 3752 a V2-1 with no mass storage, as OpenOCD does, not a V3', () => {
    expect(lookupUsb('0483', '3752')?.chip).toMatch(/V2-1/);
  });

  it('calls 3753 the dual VCP and 3754 the no-MSD variant, which were swapped', () => {
    expect(lookupUsb('0483', '3753')?.chip).toMatch(/dual VCP/);
    expect(lookupUsb('0483', '3754')?.chip).toMatch(/no mass storage/);
  });

  it('treats the STLINK-V3 loader as having no VCP', () => {
    expect(expectsSerialPort('0483', '374d')).toBe(false);
  });

  it('separates Pro Micro ids from LilyPad USB ids', () => {
    expect(lookupUsb('1b4f', '9205')?.chip).toBe('SparkFun Pro Micro 5V (bootloader)');
    expect(lookupUsb('1b4f', '9206')?.chip).toBe('SparkFun Pro Micro 5V');
    expect(lookupUsb('1b4f', '9208')?.chip).toBe('LilyPad Arduino USB');
  });

  it('stops claiming Nordic ids no source could confirm', () => {
    expect(lookupUsb('1915', '520f')?.chip).toBe('Unknown');
    expect(lookupUsb('1915', 'c00a')?.chip).toBe('Unknown');
  });

  it('expects a port from the nRF52840 Dongle bootloader, which is CDC ACM', () => {
    expect(expectsSerialPort('1915', '521f')).toBe(true);
  });

  it('points the CH343 family at the CDC driver, not the CH340 one', () => {
    expect(driverFor('win32', '1a86', '55d4')?.url).toContain('CH343SER');
    expect(driverFor('win32', '1a86', '55d4')?.bundled).toBe('recent');
    expect(driverFor('win32', '1a86', '7523')?.url).toContain('CH341SER');
  });
});

describe('coverage of the common boards', () => {
  it.each([
    ['2341', '0069', /R4 Minima/],
    ['2341', '006d', /R4 WiFi/],
    ['2341', '1002', /R4 WiFi/],
    ['2341', '0078', /UNO Q/],
    ['2341', '0058', /Nano Every/],
    ['2341', '8057', /Nano 33 IoT/],
    ['2341', '805a', /Nano 33 BLE/],
    ['2341', '005e', /Nano RP2040 Connect/],
    ['2341', '0070', /Nano ESP32/],
    ['2341', '8036', /Leonardo/],
    ['2341', '8037', /Micro/],
    ['2341', '003d', /Due \(Programming Port\)/],
    ['2341', '003e', /Due \(Native USB Port\)/],
    ['2341', '804d', /Zero/],
    ['2341', '8054', /MKR WiFi 1010/],
    ['2341', '0042', /Mega 2560/],
    ['2341', '025b', /Portenta H7/],
    ['2341', '0266', /GIGA/],
    ['303a', '1001', /USB-Serial-JTAG/],
    ['0483', '3744', /ST-Link\/V1/],
    ['0483', 'df11', /DFU/],
    ['0483', '5740', /virtual COM/],
    ['2e8a', '0005', /MicroPython/],
    ['2e8a', '000f', /RP2350 boot ROM/],
    ['2e8a', 'f00a', /arduino-pico/],
    ['2e8a', '000c', /Debug Probe/],
    ['0525', 'a4a7', /serial gadget/],
    ['16c0', '0483', /Teensy/],
    ['239a', '800b', /Feather M0/],
    ['239a', '802b', /ItsyBitsy M4/],
    ['239a', '8020', /Metro M4/],
    ['239a', '80cb', /QT Py/],
    ['239a', '80f4', /CircuitPython/],
    ['2886', '802f', /XIAO SAMD21/],
    ['2886', '8056', /XIAO ESP32-S3/],
    ['1fc9', '0090', /LPC-Link2/],
    ['1fc9', '0143', /MCU-Link/],
    ['03eb', '2111', /EDBG/],
    ['03eb', '2175', /nEDBG/],
    ['03eb', '2177', /PICkit 4/],
    ['03eb', '2180', /SNAP/],
    ['2b04', 'c00d', /Boron/],
    ['0d28', '0204', /DAPLink/],
    ['1d50', '6018', /Black Magic/],
    ['1ffb', '00b0', /AVR Programmer/],
    ['1a86', '8010', /WCH-Link/],
    ['28e9', '0189', /GD32/],
    ['1a86', '55d4', /CH9102/],
    ['1a86', '55d3', /CH343/],
    ['10c4', 'ea60', /CP2102N/],
    ['067b', '2303', /PL2303/],
    ['067b', '23a3', /PL2303GC/],
    ['0403', '6015', /FT231X/],
  ])('recognises %s:%s', (vid, pid, chip) => {
    expect(lookupUsb(vid, pid)?.chip).toMatch(chip);
  });

  it('marks the micro:bit as a DAPLink board', () => {
    expect(lookupUsb('0d28', '0204')?.commonBoards).toContain('BBC micro:bit');
  });

  it('reflects that ESP8266 boards are only ever seen through their bridge', () => {
    expect(lookupUsb('1a86', '7523')?.commonBoards).toContain('Wemos D1 mini');
    expect(lookupUsb('10c4', 'ea60')?.commonBoards).toContain('NodeMCU');
  });
});

describe('whether silence is a fault', () => {
  it.each([
    ['2341', '0369', 'UNO R4 Minima in DFU'],
    ['2341', '035b', 'Portenta H7 in DFU'],
    ['2341', '0366', 'GIGA in DFU'],
    ['2341', '0c9f', 'Gemma USBtiny'],
    ['0483', '3744', 'ST-Link/V1'],
    ['1eaf', '0003', 'Maple DFU'],
    ['2e8a', '000f', 'RP2350 boot ROM'],
    ['0a5c', '2763', 'Broadcom boot ROM'],
    ['0525', 'a4a2', 'Ethernet gadget'],
    ['2b04', 'd00d', 'Particle DFU'],
    ['03eb', '2141', 'Atmel-ICE'],
    ['04d8', '9012', 'PICkit 4 in MPLAB mode'],
    ['1d50', '6017', 'Black Magic DFU'],
    ['16c0', '05dc', 'USBasp'],
    ['16c0', '0485', 'Teensy built as MIDI'],
  ])('expects no port from %s:%s (%s)', (vid, pid) => {
    expect(expectsSerialPort(vid, pid)).toBe(false);
  });

  it.each([
    ['2341', '0054', 'SAMD CDC bootloader'],
    ['1d50', '6018', 'Black Magic application'],
    ['0525', 'a4a7', 'CDC ACM gadget'],
    ['03eb', '2111', 'EDBG with its VCP'],
    ['239a', '0029', 'UF2 bootloader with CDC'],
  ])('expects a port from %s:%s (%s)', (vid, pid) => {
    expect(expectsSerialPort(vid, pid)).toBe(true);
  });
});

describe('vendor ids shared with ordinary hardware', () => {
  it('does not treat a laptop Bluetooth radio or a root hub as a board', () => {
    expect(isKnownDevVendor('0a5c')).toBe(false);
    expect(isKnownDevVendor('1d6b')).toBe(false);
    expect(isKnownDevVendor('0a5c', '21e8')).toBe(false);
    expect(isKnownDevVendor('1d6b', '0002')).toBe(false);
  });

  it('still recognises the listed products under those vendor ids', () => {
    expect(isKnownDevVendor('0a5c', '2763')).toBe(true);
    expect(isKnownDevVendor('1d50', '6018')).toBe(true);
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

describe('how a port is linked to its board', () => {
  it('treats 303a:1001 as USB-Serial-JTAG, not merely native USB', () => {
    expect(usbLink('303a', '1001')).toBe('usb-serial-jtag');
    expect(usbLink('0x303A', '0x1001')).toBe('usb-serial-jtag');
  });

  it('classifies every native-USB row as native-USB unless it is the JTAG id', () => {
    for (const [vid, pid, info] of USB_ENTRIES) {
      if (info.macNote !== NATIVE_USB_NOTE || `${vid}:${pid}` === '303a:1001') continue;
      expect(usbLink(vid, pid), `${vid}:${pid}`).toBe('native-usb');
    }
  });

  it('never marks a row as both a UART bridge and native USB', () => {
    for (const [vid, pid, info] of USB_ENTRIES) {
      if (info.link === undefined) continue;
      expect(info.macNote, `${vid}:${pid}`).toBeUndefined();
      expect(usbLink(vid, pid), `${vid}:${pid}`).toBe('uart-bridge');
    }
  });

  it('classifies the common converters and the Uno R3 as UART bridges', () => {
    for (const [vid, pid] of [
      ['10c4', 'ea60'],
      ['1a86', '7523'],
      ['1a86', '55d4'],
      ['0403', '6001'],
      ['067b', '2303'],
      ['2341', '0043'],
    ] as const) {
      expect(usbLink(vid, pid), `${vid}:${pid}`).toBe('uart-bridge');
    }
  });

  it('classifies native-USB boards from several vendors', () => {
    expect(usbLink('2341', '8036')).toBe('native-usb');
    expect(usbLink('2e8a', '0005')).toBe('native-usb');
  });

  it('classifies an unlisted product by vendors that make only one kind of chip', () => {
    expect(usbLink('303a', '9999')).toBe('native-usb');
    expect(usbLink('1a86', '9999')).toBe('uart-bridge');
    expect(usbLink('10c4', '9999')).toBe('uart-bridge');
  });

  it('lets a listed row override its vendor default', () => {
    expect(usbLink('303a', '1002')).toBe('unknown');
  });

  it('is unknown without a vendor id or for a vendor that sells both kinds', () => {
    expect(usbLink()).toBe('unknown');
    expect(usbLink(undefined, '1001')).toBe('unknown');
    expect(usbLink('2341', 'ffff')).toBe('unknown');
  });
});

describe('open reset risk', () => {
  it.each([true, false, undefined])('is certain on USB-Serial-JTAG with dtr %s', (dtr) => {
    const risk = openResetRisk('usb-serial-jtag', dtr);
    expect(risk.resetLikely).toBe(true);
    expect(risk.reason).toContain('even with dtr:false');
  });

  it.each([true, false, undefined])('is unknown on native USB with dtr %s', (dtr) => {
    const risk = openResetRisk('native-usb', dtr);
    expect(risk.resetLikely).toBe('unknown');
    expect(risk.reason).toContain('regardless of DTR');
  });

  it('follows DTR behind a UART bridge', () => {
    expect(openResetRisk('uart-bridge', undefined).resetLikely).toBe(true);
    expect(openResetRisk('uart-bridge', true).resetLikely).toBe(true);
    const low = openResetRisk('uart-bridge', false);
    expect(low.resetLikely).toBe(false);
    expect(low.reason).toContain('DTR stayed low');
  });

  it('cannot know with an unreadable identity and dtr:false, and assumes a reset otherwise', () => {
    const low = openResetRisk('unknown', false);
    expect(low.resetLikely).toBe('unknown');
    expect(low.reason).toContain('could not be read');
    expect(openResetRisk('unknown', undefined).resetLikely).toBe(true);
  });
});
