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
});
