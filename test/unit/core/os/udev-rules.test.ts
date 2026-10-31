/**
 * Static checks of the udev rules. udev itself cannot run here, so this only
 * catches what can be seen in the text: broken control flow, a missing device, or
 * the two mistakes that would silently do the wrong thing.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const rulesPath = path.resolve(here, '../../../../packaging/linux/99-embedded-mcp.rules');

let lines: string[];

beforeAll(async () => {
  const text = await fs.readFile(rulesPath, 'utf8');
  lines = text.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#'));
});

const matching = (needle: string) => lines.filter((l) => l.includes(needle));

const rulesFor = (vid: string) => lines.filter((l) => l.includes(`ID_VENDOR_ID}=="${vid}"`));
const productIds = (rule: string) => (/ID_MODEL_ID\}=="([^"]*)"/.exec(rule)?.[1] ?? '').split('|');

// The hidraw table sits between its own label and the shared decision label.
const hidrawRules = () => {
  const from = lines.findIndex((l) => l.includes('LABEL="embedded_mcp_hidraw"'));
  const to = lines.findIndex((l) => l.includes('LABEL="embedded_mcp_decided"'));
  return lines.slice(from + 1, to);
};

describe('99-embedded-mcp.rules', () => {
  it('jumps only to a label that exists', () => {
    const labels = new Set(lines.flatMap((l) => /LABEL="([^"]+)"/.exec(l)?.[1] ?? []));
    const gotos = lines.flatMap((l) => /GOTO="([^"]+)"/.exec(l)?.[1] ?? []);
    expect(gotos.length).toBeGreaterThan(0);
    for (const target of gotos) expect(labels).toContain(target);
  });

  it('writes every rule as comma-separated key operator value pairs', () => {
    const pair = /^[A-Za-z_]+(?:\{[^}]+\})?(?:==|!=|\+=|=)"[^"]*"$/;
    for (const line of lines) {
      for (const part of line.split(/,\s+/)) expect(part).toMatch(pair);
    }
  });

  it.each([
    ['ST-Link V2', '0483', '3748'],
    ['ST-Link V2-1', '0483', '374b'],
    ['STLINK-V3', '0483', '374e'],
    ['STM32 DFU', '0483', 'df11'],
    ['J-Link', '1366', '0101'],
    ['J-Link OB on an nRF52 DK', '1366', '1015'],
    ['DAPLink', '0d28', '0204'],
    ['Pico BOOTSEL (RP2040)', '2e8a', '0003'],
    ['Pico BOOTSEL (RP2350)', '2e8a', '000f'],
    ['Raspberry Pi Debug Probe', '2e8a', '000c'],
    ['Espressif USB-Serial-JTAG', '303a', '1001'],
    ['nRF52840 Dongle bootloader', '1915', '521f'],
    ['Teensy HalfKay', '16c0', '0478'],
  ])('covers %s by exact vendor and product id', (_name, vid, pid) => {
    expect(rulesFor(vid).some((r) => productIds(r).includes(pid))).toBe(true);
  });

  it('matches every device by vendor and product together, never by vendor alone', () => {
    const vendorRules = lines.filter((l) => l.includes('ID_VENDOR_ID}=='));
    expect(vendorRules.length).toBeGreaterThan(0);
    for (const rule of vendorRules) expect(rule).toContain('ENV{ID_MODEL_ID}==');
  });

  it('uses no wildcard in any vendor or product match', () => {
    for (const rule of lines.filter((l) => /ID_(VENDOR|MODEL)_ID\}==/.test(l))) {
      for (const value of [...rule.matchAll(/ID_(?:VENDOR|MODEL)_ID\}=="([^"]*)"/g)]) {
        expect(value[1]).toMatch(/^[0-9a-f]{4}(\|[0-9a-f]{4})*$/);
      }
    }
  });

  it('never matches on a product string, so a lookalike probe name gains nothing', () => {
    expect(lines.filter((l) => /ATTRS?\{product\}|CMSIS-DAP/.test(l))).toEqual([]);
  });

  it('never reads ids from ATTRS, which would match a hub the device sits behind', () => {
    expect(lines.filter((l) => /ATTRS\{(idVendor|idProduct)\}/.test(l))).toEqual([]);
  });

  it('gives hidraw only to the named debug probes, each with vendor and product', () => {
    const hidraw = hidrawRules();
    expect(hidraw.length).toBeGreaterThan(0);
    for (const rule of hidraw) {
      expect(rule).toMatch(/ENV\{ID_VENDOR_ID\}=="[0-9a-f]{4}"/);
      expect(rule).toMatch(/ENV\{ID_MODEL_ID\}=="[0-9a-f|]+"/);
    }
    const vendors = hidraw.map((r) => /ID_VENDOR_ID\}=="([0-9a-f]{4})"/.exec(r)?.[1]);
    expect(vendors.sort()).toEqual(['0483', '0d28', '1366']);
  });

  it.each([
    ['ST-Link', '0483', '3748'],
    ['J-Link', '1366', '0101'],
    ['DAPLink', '0d28', '0204'],
  ])('keeps hidraw for %s', (_name, vid, pid) => {
    const rule = hidrawRules().find((r) => r.includes(`ID_VENDOR_ID}=="${vid}"`));
    expect(rule && productIds(rule)).toContain(pid);
  });

  it.each([
    ['Pico', '2e8a'],
    ['Espressif', '303a'],
    ['Nordic', '1915'],
    ['Teensy', '16c0'],
  ])('gives %s no hidraw access, since its HID devices may be a keyboard', (_name, vid) => {
    expect(hidrawRules().filter((r) => r.includes(`ID_VENDOR_ID}=="${vid}"`))).toEqual([]);
  });

  it('limits Teensy to serial and bootloader modes of PJRC, because 16c0 is a shared vendor id', () => {
    const [teensy] = rulesFor('16c0');
    const ids = teensy ? productIds(teensy) : [];
    expect(ids).toContain('0478');
    expect(ids).not.toContain('04d0');
    expect(ids).not.toContain('0482');
  });

  it('reads ids with the usb_id builtin and only on a usb_device, not on interfaces', () => {
    expect(matching('IMPORT{builtin}="usb_id"')).toHaveLength(1);
    expect(matching('DEVTYPE}!="usb_device"')).toHaveLength(1);
  });

  it('acts on uaccess itself, since a 99- file runs after 73-seat-late.rules', () => {
    expect(matching('TAG+="uaccess"')).toHaveLength(1);
    expect(matching('RUN{builtin}+="uaccess"')).toHaveLength(1);
  });

  it('never takes a tty away from the group that owns it', () => {
    const [grouped, ...others] = matching('GROUP=');
    expect(others).toEqual([]);
    expect(grouped).toContain('SUBSYSTEM=="usb|hidraw"');
  });

  it('tells ModemManager to leave these devices alone', () => {
    expect(matching('ID_MM_DEVICE_IGNORE')).toHaveLength(1);
  });
});
