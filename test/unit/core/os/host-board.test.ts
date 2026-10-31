/**
 * Recognising a Raspberry Pi host, tested through hand-written fixtures only.
 * Nothing here has run on a Pi.
 */

import { describe, expect, it } from 'vitest';
import {
  detectHostBoard,
  detectUserUarts,
  readPiUartState,
} from '../../../../src/core/os/host-board.js';
import { realHostFs } from '../../../../src/core/os/host-fs.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { FakeHostFs, hostFs } from './fake-host-fs.js';

const linux = buildOsInfo('linux');

function modelFs(model: string): FakeHostFs {
  return new FakeHostFs({ files: { '/proc/device-tree/model': `${model}\0` } });
}

describe('the real filesystem', () => {
  it.each(['/dev/ttyUSB0', '/dev/serial0', '/sys/../dev/ttyACM0'])(
    'refuses to read %s',
    async (p) => {
      await expect(realHostFs.readFile(p)).rejects.toThrow(/Refusing to open a device node/);
    },
  );
});

describe('detectHostBoard', () => {
  it('reports the model and strips the device tree NUL', async () => {
    const board = await detectHostBoard(linux, await hostFs('host-pi4.json'));
    expect(board).toEqual({
      model: 'Raspberry Pi 4 Model B Rev 1.4',
      family: 'raspberry-pi',
      armv6: false,
    });
  });

  it('finds nothing on a PC, which has no device tree', async () => {
    expect(await detectHostBoard(linux, await hostFs('host-pc-phantom-ttys.json'))).toBeUndefined();
  });

  it('names another single-board computer without calling it a Pi', async () => {
    const board = await detectHostBoard(linux, modelFs('NVIDIA Jetson Nano Developer Kit'));
    expect(board?.family).toBe('other');
    expect(board?.armv6).toBe(false);
  });

  it('asks nothing on an operating system with no device tree', async () => {
    const fs = await hostFs('host-pi4.json');
    expect(await detectHostBoard(buildOsInfo('darwin'), fs)).toBeUndefined();
    expect(fs.reads).toEqual([]);
  });

  it.each([
    ['Raspberry Pi Zero W Rev 1.1', true],
    ['Raspberry Pi Zero Rev 1.3', true],
    ['Raspberry Pi Model B Rev 2', true],
    ['Raspberry Pi Model B Plus Rev 1.2', true],
    ['Raspberry Pi Model A Plus Rev 1.1', true],
    ['Raspberry Pi Compute Module Rev 1.0', true],
    ['Raspberry Pi Zero 2 W Rev 1.0', false],
    ['Raspberry Pi 2 Model B Rev 1.1', false],
    ['Raspberry Pi 3 Model B Plus Rev 1.3', false],
    ['Raspberry Pi 5 Model B Rev 1.0', false],
    ['Raspberry Pi Compute Module 4 Rev 1.0', false],
  ])('classifies %s as ARMv6: %s', async (model, armv6) => {
    expect((await detectHostBoard(linux, modelFs(model)))?.armv6).toBe(armv6);
  });
});

describe('detectUserUarts', () => {
  it('trusts /dev/serial0, which names the header on every model', async () => {
    const fs = await hostFs('host-pi4.json');
    const uarts = await detectUserUarts(await detectHostBoard(linux, fs), fs);
    expect(uarts).toHaveLength(1);
    expect(uarts[0]?.path).toBe('/dev/ttyS0');
    expect(uarts[0]?.alias).toBe('/dev/serial0');
  });

  it('never offers the Bluetooth UART, even with no alias to go on', async () => {
    const fs = await hostFs('host-pi-zero-no-serial0.json');
    const uarts = await detectUserUarts(await detectHostBoard(linux, fs), fs);
    expect(uarts.map((u) => u.path)).toEqual(['/dev/ttyS0']);
  });

  it('offers nothing on a PC, so phantom ports stay hidden', async () => {
    const fs = await hostFs('host-pc-phantom-ttys.json');
    expect(await detectUserUarts(await detectHostBoard(linux, fs), fs)).toEqual([]);
  });

  it('does not take a registered but empty port for hardware', async () => {
    const fs = new FakeHostFs({
      files: {
        '/proc/device-tree/model': 'Raspberry Pi 2 Model B Rev 1.1\0',
        '/sys/class/tty/ttyS0/type': '0\n',
      },
    });
    expect(await detectUserUarts(await detectHostBoard(linux, fs), fs)).toEqual([]);
  });
});

describe('readPiUartState', () => {
  it('sees a kernel console sitting on the UART', async () => {
    const state = await readPiUartState(await hostFs('host-pi4.json'));
    expect(state).toEqual({ enabled: true, console: 'serial0,115200' });
  });

  it('reads an absent alias as a UART that was never enabled', async () => {
    const state = await readPiUartState(await hostFs('host-pi-zero-no-serial0.json'));
    expect(state).toEqual({ enabled: false });
  });
});
