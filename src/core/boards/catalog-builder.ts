/**
 * The small builder both board files share, so an entry only states what is
 * particular to that board.
 */

import type { ArduinoTarget, BoardEntry, BoardFamily, PlatformIoTarget } from './types.js';

export interface BoardSpec {
  aliases: string[];
  arduino?: ArduinoTarget;
  pio?: PlatformIoTarget;
  flash: BoardEntry['flash'];
  recommended: BoardEntry['recommended'];
  usb?: string[];
  bridges?: string[];
  notes?: string[];
}

export function board(
  id: string,
  name: string,
  family: BoardFamily,
  mcu: string,
  s: BoardSpec,
): BoardEntry {
  return {
    id,
    name,
    aliases: s.aliases,
    family,
    mcu,
    ...(s.arduino ? { arduino: s.arduino } : {}),
    ...(s.pio ? { platformio: s.pio } : {}),
    flash: s.flash,
    recommended: s.recommended,
    ...(s.usb ? { usb: s.usb } : {}),
    ...(s.bridges ? { bridges: s.bridges } : {}),
    ...(s.notes ? { notes: s.notes } : {}),
  };
}

export const fqbn = (core: string, name: string): ArduinoTarget => ({
  fqbn: `${core}:${name}`,
  core,
});
export const sam = (id: string): PlatformIoTarget => ({ board: id, platform: 'atmelsam' });
export const nrf = (id: string): PlatformIoTarget => ({ board: id, platform: 'nordicnrf52' });
