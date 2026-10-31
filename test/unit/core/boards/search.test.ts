import { describe, expect, it } from 'vitest';
import { findByText, findByUsb, parseUsbQuery } from '../../../../src/core/boards/search.js';

const top = (query: string) => findByText(query)[0]?.board.id;

describe('board names as people type them', () => {
  it.each([
    ['blue pill', 'blue-pill'],
    ['BluePill', 'blue-pill'],
    ['black pill', 'black-pill-f411ce'],
    ['esp32-c3', 'esp32-c3-devkitm'],
    ['ESP32C3', 'esp32-c3-devkitm'],
    ['esp32-s3', 'esp32-s3-devkitc'],
    ['esp32-c2', 'esp32-c2-devkit'],
    ['esp32-c5', 'esp32-c5-devkitc'],
    ['esp32-c6', 'esp32-c6-devkitc'],
    ['esp32-h2', 'esp32-h2-devkitm'],
    ['esp32-p4', 'esp32-p4-function-ev'],
    ['pico', 'pico'],
    ['pico w', 'pico-w'],
    ['pico 2', 'pico-2'],
    ['pico 2 w', 'pico-2-w'],
    ['nano every', 'arduino-nano-every'],
    ['nano', 'arduino-nano'],
    ['uno', 'arduino-uno'],
    ['uno r4 minima', 'arduino-uno-r4-minima'],
    ['uno r4 wifi', 'arduino-uno-r4-wifi'],
    ['uno q', 'arduino-uno-q'],
    ['nano 33 iot', 'arduino-nano-33-iot'],
    ['nano 33 ble', 'arduino-nano-33-ble'],
    ['nano rp2040 connect', 'arduino-nano-rp2040-connect'],
    ['nano esp32', 'arduino-nano-esp32'],
    ['mega', 'arduino-mega'],
    ['leonardo', 'arduino-leonardo'],
    ['due', 'arduino-due'],
    ['zero', 'arduino-zero'],
    ['portenta', 'arduino-portenta-h7'],
    ['giga', 'arduino-giga-r1'],
    ['d1 mini', 'wemos-d1-mini'],
    ['nodemcu', 'nodemcu-v2'],
    ['teensy 4.1', 'teensy-41'],
    ['teensy 3.2', 'teensy-32'],
    ['microbit', 'microbit-v1'],
    ['xiao esp32c3', 'xiao-esp32c3'],
    ['qt py', 'qtpy-m0'],
    ['nrf52840 dongle', 'nrf52840-dongle'],
    ['nucleo f401re', 'nucleo-f401re'],
    ['pi zero', 'rpi-zero'],
    ['raspberry pi 4', 'rpi-4'],
  ])('resolves "%s" to %s', (query, id) => {
    expect(top(query)).toBe(id);
  });

  it('prefers the exact board over one whose name merely starts the same', () => {
    expect(top('pico')).toBe('pico');
    expect(findByText('pico').map((m) => m.board.id)).toContain('pico-w');
  });

  it('sends a bare "raspberry pi" to the Linux boards, not the Pico', () => {
    expect(findByText('raspberry pi')[0]?.board.family).toBe('rpi-sbc');
  });

  it('finds every board on a chip from a partial part number', () => {
    const ids = findByText('stm32f411').map((m) => m.board.id);
    expect(ids).toContain('black-pill-f411ce');
    expect(ids).toContain('nucleo-f411re');
  });

  it('lists a whole family by name', () => {
    const matches = findByText('esp8266');
    expect(matches.map((m) => m.board.id)).toContain('wemos-d1-mini');
    expect(matches.every((m) => m.board.family === 'esp8266')).toBe(true);
  });

  it('returns nothing for a board it has never heard of', () => {
    expect(findByText('flux capacitor')).toEqual([]);
  });

  it('does not match on a stray short fragment', () => {
    expect(findByText('zz')).toEqual([]);
  });
});

describe('USB ids in the spellings tools print', () => {
  it.each([
    ['2341:0043'],
    ['0x2341:0x0043'],
    ['2341 0043'],
    ['VID_2341&PID_0043'],
    ['USB\\VID_2341&PID_0043&REV_0001'],
    ['vid 2341 pid 0043'],
  ])('reads %s', (text) => {
    expect(parseUsbQuery(text)).toEqual({ vid: '2341', pid: '0043' });
  });

  it('does not mistake a board name for an id', () => {
    expect(parseUsbQuery('nano 33 ble')).toBeUndefined();
    expect(parseUsbQuery('esp32')).toBeUndefined();
    expect(parseUsbQuery('teensy 4.1')).toBeUndefined();
  });
});

describe('matching a board from USB', () => {
  it('names the board when the id is the board’s own', () => {
    const [match] = findByUsb({ vid: '2341', pid: '0043' });
    expect(match?.board.id).toBe('arduino-uno');
    expect(match?.kind).toBe('usb');
  });

  it('ranks a board’s own id above boards that only share the bridge', () => {
    // 1a86:7523 is on the catalog's Uno as a bridge, never as its identity.
    const matches = findByUsb({ vid: '1a86', pid: '7523' });
    expect(matches.length).toBeGreaterThan(1);
    expect(matches.every((m) => m.kind === 'bridge')).toBe(true);
  });

  it('reaches both Due ports', () => {
    expect(findByUsb({ vid: '2341', pid: '003d' })[0]?.board.id).toBe('arduino-due');
    expect(findByUsb({ vid: '2341', pid: '003e' })[0]?.board.id).toBe('arduino-due');
  });

  it('offers every chip on USB-Serial-JTAG rather than picking one', () => {
    const families = findByUsb({ vid: '303a', pid: '1001' }).map((m) => m.board.family);
    expect(families).toEqual(expect.arrayContaining(['esp32-c3', 'esp32-c6', 'esp32-h2']));
  });

  it('takes a vendor id alone', () => {
    expect(findByUsb({ vid: '2886' }).length).toBeGreaterThan(3);
  });
});
