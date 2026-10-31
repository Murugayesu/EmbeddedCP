import { describe, expect, it } from 'vitest';
import { BOARD_CATALOG } from '../../../../src/core/boards/catalog.js';
import { installSteps } from '../../../../src/core/boards/install.js';
import { planFor } from '../../../../src/core/boards/plan.js';
import type { BoardEntry } from '../../../../src/core/boards/types.js';
import type { AdapterId } from '../../../../src/core/config/schema.js';
import type { PlatformId } from '../../../../src/core/os/platform.js';

const board = (id: string): BoardEntry => {
  const found = BOARD_CATALOG.find((b) => b.id === id);
  if (!found) throw new Error(`no board ${id}`);
  return found;
};

const PLATFORMS: PlatformId[] = ['win32', 'darwin', 'linux'];
const PATHS: AdapterId[] = [
  'arduino',
  'espidf',
  'stm32',
  'platformio',
  'pico',
  'micropython',
  'probe',
  'rpi',
];

describe('the steps a plan lays out', () => {
  it('fills in the values the catalog knows', () => {
    const steps = planFor(board('arduino-nano-every'), 'win32').steps;
    expect(steps.find((s) => s.tool === 'arduino_compile')?.args?.fqbn).toBe(
      'arduino:megaavr:nona4809',
    );
    expect(steps.find((s) => s.tool === 'arduino_install_core')?.args?.core).toBe(
      'arduino:megaavr',
    );
  });

  it('sets the ESP-IDF target before building', () => {
    const tools = planFor(board('esp32-c3-devkitm'), 'linux').steps.map((s) => s.tool);
    expect(tools.indexOf('esp_set_target')).toBeLessThan(tools.indexOf('esp_build'));
    expect(planFor(board('esp32-c3-devkitm'), 'linux').steps[1]?.args?.target).toBe('esp32c3');
  });

  it('never lets a device write run without a port listed first', () => {
    // A port left to auto-detection overwrote a real board in this project.
    for (const entry of BOARD_CATALOG) {
      const steps = planFor(entry, 'linux').steps;
      steps.forEach((step, index) => {
        if (!step.needs?.includes('port')) return;
        const before = steps.slice(0, index).map((s) => s.tool);
        expect(before, `${entry.id}: ${step.tool}`).toContain('port_list');
      });
    }
  });

  it('never presents a port as already known', () => {
    for (const entry of BOARD_CATALOG) {
      for (const step of planFor(entry, 'win32').steps) {
        expect(step.args?.port, `${entry.id}: ${step.tool}`).toBeUndefined();
      }
    }
  });

  it('admits it when no flash path exists, instead of inventing one', () => {
    const plan = planFor(board('nrf52840-dongle'), 'win32');
    expect(plan.flashMethods).toEqual([]);
    expect(plan.steps.map((s) => s.tool)).toEqual(['port_list']);
    expect(plan.notes.join(' ')).toMatch(/does not drive/);
  });

  it('tells a Blue Pill owner about the separate probe', () => {
    const plan = planFor(board('blue-pill'), 'win32');
    expect(plan.steps[0]?.tool).toBe('stm32_list_probes');
    expect(plan.notes.join(' ')).toMatch(/ST-Link dongle/);
  });
});

describe('what to install', () => {
  it('has something to say for every path on every operating system', () => {
    for (const platform of PLATFORMS) {
      for (const path of PATHS) {
        expect(installSteps(path, platform).length, `${path} on ${platform}`).toBeGreaterThan(0);
      }
    }
  });

  it('uses each platform’s own package manager', () => {
    expect(installSteps('arduino', 'win32')[0]?.command).toBe('winget install ArduinoSA.CLI');
    expect(installSteps('arduino', 'darwin')[0]?.command).toBe('brew install arduino-cli');
    expect(installSteps('pico', 'linux')[0]?.command).toBe('sudo apt install picotool');
    expect(installSteps('platformio', 'linux')[0]?.command).toBe('pipx install platformio');
  });

  it('adds serial permissions on Linux only', () => {
    const grants = (p: PlatformId) =>
      installSteps('arduino', p).some((s) => s.command?.includes('dialout'));
    expect(grants('linux')).toBe(true);
    expect(grants('win32')).toBe(false);
    expect(grants('darwin')).toBe(false);
  });

  it('never invents a winget package for tools that have none', () => {
    // `winget search` finds no picotool or probe-rs.
    expect(installSteps('pico', 'win32')[0]?.command).toBeUndefined();
    expect(installSteps('probe', 'win32')[0]?.command).not.toMatch(/winget/);
  });

  it('passes the Board Manager URL along with a third-party core', () => {
    const plan = planFor(board('wemos-d1-mini'), 'win32');
    expect(plan.build.arduino?.boardManagerUrl).toBe(
      'https://arduino.esp8266.com/stable/package_esp8266com_index.json',
    );
    expect(plan.install.some((s) => s.what.includes('esp8266:esp8266'))).toBe(true);
  });

  it('asks for no extra URL with a core in the default index', () => {
    expect(planFor(board('arduino-uno'), 'win32').build.arduino?.boardManagerUrl).toBeUndefined();
  });
});

describe('verification status', () => {
  const level = (id: string) => planFor(board(id), 'win32').verification.level;

  it('claims hardware proof only for the three boards actually flashed', () => {
    const proven = BOARD_CATALOG.filter(
      (b) => planFor(b, 'win32').verification.level === 'hardware',
    );
    expect(proven.map((b) => b.id).sort()).toEqual(['arduino-uno', 'xiao-esp32c3', 'xiao-rp2040']);
  });

  it('does not let another board inherit the UNO’s upload', () => {
    expect(level('arduino-nano')).toBe('compiled');
    expect(level('arduino-mega')).toBe('compiled');
    expect(level('arduino-pro-mini')).toBe('unproven');
  });

  it('does not let a board inherit a compile done for another in its family', () => {
    expect(level('mkr1000')).toBe('compiled');
    expect(level('mkrzero')).toBe('unproven');
    expect(level('feather-m0')).toBe('unproven');
    expect(level('blue-pill')).toBe('compiled');
    expect(level('blue-pill-cb')).toBe('unproven');
  });

  it('counts an ESP-IDF build for every board on that chip, since it builds per chip', () => {
    expect(level('esp32-c3-devkitm')).toBe('compiled');
    expect(level('esp32-h2-devkitm')).toBe('compiled');
  });

  it('does not let another C3 board inherit the XIAO ESP32-C3 upload', () => {
    expect(level('xiao-esp32c3')).toBe('hardware');
    expect(level('esp32-c3-devkitm')).toBe('compiled');
  });

  it('marks boards nobody has built as unproven', () => {
    expect(level('nrf52840-dk')).toBe('unproven');
    expect(level('rpi-4')).toBe('unproven');
    expect(level('nucleo-h743zi')).toBe('unproven');
  });

  it('says which target the compile was for, and that nothing was flashed', () => {
    const evidence = planFor(board('arduino-nano'), 'win32').verification.evidence;
    expect(evidence).toContain('arduino:avr:nano');
    expect(evidence).toContain('Nothing was flashed');
  });
});
