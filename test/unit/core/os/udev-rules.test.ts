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
    ['DAPLink', '0d28', '0204'],
  ])('covers %s by exact id', (_name, vid, pid) => {
    expect(lines.some((l) => l.includes(`idVendor}=="${vid}"`) && new RegExp(pid).test(l))).toBe(
      true,
    );
  });

  it.each([
    ['J-Link', '1366'],
    ['Raspberry Pi Debug Probe and Pico BOOTSEL', '2e8a'],
    ['ESP USB-JTAG', '303a'],
    ['Nordic', '1915'],
  ])('covers %s by vendor', (_name, vid) => {
    expect(matching(`idVendor}=="${vid}"`).length).toBeGreaterThan(0);
  });

  it('limits Teensy to PJRC products, because 16c0 is a shared vendor id', () => {
    const [teensy] = matching('idVendor}=="16c0"');
    expect(teensy).toContain('idProduct}=="04[789ab]?"');
  });

  it('finds generic CMSIS-DAP probes by product string', () => {
    expect(matching('*CMSIS-DAP*')).toHaveLength(1);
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
