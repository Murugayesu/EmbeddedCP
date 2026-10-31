/**
 * `board_find` as a client sees it: through the registrar, on each platform.
 *
 * Other platforms are tested by injecting an `OsInfo`, so what a Linux or macOS
 * user is told can be checked from any host.
 */

import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../src/core/config/schema.js';
import { silentLogger } from '../../../src/core/logging.js';
import { buildOsInfo, type PlatformId } from '../../../src/core/os/platform.js';
import { createRegistrar } from '../../../src/mcp/registrar.js';
import { registerBoardTools } from '../../../src/tools/boards.js';
import { createFakeServer } from '../../helpers/fake-mcp-server.js';

interface Plan {
  id: string;
  matchedBy: string;
  recommendedPath: string;
  build: { arduino?: { fqbn: string }; espIdfTarget?: string };
  steps: Array<{ tool: string }>;
  install: Array<{ what: string; command?: string }>;
  verification: { level: string };
}

interface Data {
  matches: Plan[];
  total: number;
  ambiguous?: boolean;
  usb?: {
    vid: string;
    pid?: string;
    chip?: string;
    expectsSerialPort: boolean;
    driver?: { url: string };
  };
  nextTool: { tool: string };
  safety: string;
  hint?: string;
}

interface Result {
  structuredContent?: Record<string, unknown>;
  content?: Array<{ text?: string }>;
}

function setup(platform: PlatformId = 'win32') {
  const config = ConfigSchema.parse({});
  const fake = createFakeServer();
  const reg = createRegistrar({ server: fake.server, config, logger: silentLogger() });
  registerBoardTools(reg, { os: buildOsInfo(platform) });
  const call = async (args: Record<string, unknown>): Promise<Result> => {
    const tool = fake.tools.get('board_find');
    if (!tool) throw new Error('board_find was not registered');
    return tool.call(args);
  };
  const data = (r: Result) => (r.structuredContent as unknown as { data: Data }).data;
  const code = (r: Result) => (r.structuredContent as { error?: { code: string } })?.error?.code;
  const text = (r: Result) => (r.content ?? []).map((c) => c.text ?? '').join('\n');
  return { fake, call, data, code, text };
}

describe('registration', () => {
  it('registers one read-only tool', () => {
    const { fake } = setup();
    expect([...fake.tools.keys()]).toEqual(['board_find']);
  });
});

describe('looking up by name', () => {
  it('answers with the build target and the next tool', async () => {
    const { call, data } = setup();
    const out = data(await call({ query: 'nano every' }));
    expect(out.matches[0]?.id).toBe('arduino-nano-every');
    expect(out.matches[0]?.build.arduino?.fqbn).toBe('arduino:megaavr:nona4809');
    expect(out.nextTool.tool).toBe('arduino_list_cores');
  });

  it('names the recommended path for each family', async () => {
    const { call, data } = setup();
    const path = async (query: string) => data(await call({ query })).matches[0]?.recommendedPath;
    expect(await path('esp32-c3')).toBe('espidf');
    expect(await path('blue pill')).toBe('stm32');
    expect(await path('pico w')).toBe('pico');
    expect(await path('pi 4')).toBe('rpi');
    expect(await path('nrf52840 dk')).toBe('probe');
  });

  it('limits the number of results but reports the total', async () => {
    const { call, data } = setup();
    const out = data(await call({ query: 'teensy', limit: 2 }));
    expect(out.matches).toHaveLength(2);
    expect(out.total).toBeGreaterThan(2);
  });

  it('says how far each path has been verified', async () => {
    const { call, data } = setup();
    expect(data(await call({ query: 'uno' })).matches[0]?.verification.level).toBe('hardware');
    expect(data(await call({ query: 'esp32-c3' })).matches[0]?.verification.level).toBe('compiled');
  });

  it('puts the explicit-port rule in the summary the model reads', async () => {
    const { call, text } = setup();
    expect(text(await call({ query: 'uno' }))).toMatch(/Never rely on auto-detection/);
  });

  it('treats an unknown board as an answer, not an error', async () => {
    const { call, data, code } = setup();
    const result = await call({ query: 'flux capacitor' });
    expect(code(result)).toBeUndefined();
    expect(data(result).matches).toEqual([]);
    expect(data(result).hint).toMatch(/arduino_search_boards/);
    expect(data(result).nextTool.tool).toBe('arduino_search_boards');
  });
});

describe('looking up by USB id', () => {
  it('accepts the pair as text', async () => {
    const { call, data } = setup();
    const out = data(await call({ query: 'VID_2341&PID_0043' }));
    expect(out.matches[0]?.id).toBe('arduino-uno');
    expect(out.usb?.chip).toBe('Arduino Uno');
  });

  it('accepts separate fields, in any case, with or without 0x', async () => {
    const { call, data } = setup();
    const out = data(await call({ vid: '0x2E8A', pid: '000F' }));
    expect(out.usb?.vid).toBe('2e8a');
    expect(out.usb?.expectsSerialPort).toBe(false);
    expect(out.matches.map((m) => m.id)).toContain('pico-2');
  });

  it('warns that a bridge chip does not identify a board', async () => {
    const { call, data, text } = setup();
    const result = await call({ query: '1a86:7523' });
    expect(data(result).ambiguous).toBe(true);
    expect(text(result)).toMatch(/does not identify the board/);
  });

  it('gives the Windows driver for a bridge on Windows only', async () => {
    const win = setup('win32');
    const linux = setup('linux');
    const windowsAnswer = win.data(await win.call({ query: '1a86:7523' }));
    const linuxAnswer = linux.data(await linux.call({ query: '1a86:7523' }));
    expect(windowsAnswer.usb?.driver?.url).toMatch(/wch-ic\.com/);
    expect(linuxAnswer.usb?.driver).toBeUndefined();
  });

  it('describes a known probe that is not a board', async () => {
    const { call, data } = setup();
    const out = data(await call({ query: '0483:3748' }));
    expect(out.usb?.chip).toBe('ST-Link/V2');
    expect(out.usb?.expectsSerialPort).toBe(false);
  });

  it('reports a device it cannot place without failing', async () => {
    const { call, data, code } = setup();
    const result = await call({ query: 'ffff:ffff' });
    expect(code(result)).toBeUndefined();
    expect(data(result).matches).toEqual([]);
  });
});

describe('install advice for the host', () => {
  it.each([
    ['win32', 'winget install ArduinoSA.CLI'],
    ['darwin', 'brew install arduino-cli'],
  ] as const)('gives %s its own command', async (platform, command) => {
    const { call, data } = setup(platform);
    const out = data(await call({ query: 'uno' }));
    expect(out.matches[0]?.install.map((s) => s.command)).toContain(command);
  });

  it('gives Linux the serial group as well', async () => {
    const { call, data } = setup('linux');
    const out = data(await call({ query: 'uno' }));
    expect(out.matches[0]?.install.some((s) => s.command?.includes('dialout'))).toBe(true);
  });
});

describe('bad input', () => {
  it('refuses an empty request', async () => {
    const { call, code } = setup();
    expect(code(await call({}))).toBe('INVALID_ARGUMENT');
    expect(code(await call({ query: '   ' }))).toBe('INVALID_ARGUMENT');
  });

  it('refuses a product id with no vendor id', async () => {
    const { call, code } = setup();
    expect(code(await call({ pid: '0043' }))).toBe('INVALID_ARGUMENT');
  });
});
