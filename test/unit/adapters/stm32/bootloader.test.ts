/**
 * USB DFU and the UART bootloader, the route for boards with no ST-Link. The port
 * strings and "nothing there" output are real captures; a populated device, a
 * successful jump and every flash here are `[R]`, driven by a fake runner.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bootloaderLink,
  eraseArgv,
  flashArgv,
  infoArgv,
  loadAddress,
  resetArgv,
} from '../../../../src/adapters/stm32/argv.js';
import { classifyFailure, failureError } from '../../../../src/adapters/stm32/errors.js';
import { parseDeviceInfo, parseDfuList } from '../../../../src/adapters/stm32/parse.js';
import { isEmbeddedError } from '../../../../src/core/errors.js';
import { normalElf } from '../../core/firmware/builders.js';
import type { HarnessOptions } from './helpers.js';
import {
  baseRunner,
  call,
  cliCalls,
  cliFixture,
  createHarness,
  FakeEnumerator,
  NUCLEO_SN,
  stubBinary,
  tempDir,
} from './helpers.js';

let root: string;
let cliPath: string;
let elf: string;
let bin: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-stm32-boot-');
  cliPath = await stubBinary(root, 'STM32_Programmer_CLI');
  elf = path.join(root, 'app.elf');
  bin = path.join(root, 'app.bin');
  await fs.writeFile(elf, normalElf());
  await fs.writeFile(bin, 'BIN');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function harness(options: HarnessOptions = {}) {
  return createHarness({
    cliPath,
    projectRoots: [root],
    enumerator: new FakeEnumerator([]),
    ...options,
  });
}

function code(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return isEmbeddedError(err) ? err.code : 'not-embedded';
  }
}

describe('port names', () => {
  it('reads usb1 as DFU and normalises its case', () => {
    expect(bootloaderLink('USB1')).toEqual({ kind: 'usb', port: 'usb1' });
    expect(bootloaderLink('usb2', { serial: 'ABCD1234' })).toEqual({
      kind: 'usb',
      port: 'usb2',
      serial: 'ABCD1234',
    });
  });

  it('reads COM and /dev names as UART on any host', () => {
    expect(bootloaderLink('COM5')).toEqual({ kind: 'uart', port: 'COM5' });
    expect(bootloaderLink('/dev/ttyUSB0', { baudRate: 57600 })).toEqual({
      kind: 'uart',
      port: '/dev/ttyUSB0',
      baudRate: 57600,
    });
    expect(bootloaderLink('/dev/tty.usbserial-0001').kind).toBe('uart');
  });

  it.each([
    'SWD',
    'JTAG',
    'JLINK',
    'SPI',
    'usb0',
    'COM0',
    '-rst',
    'COM5 br=9600',
    'usb1 -e all',
    '/dev/../etc/passwd',
    'port=COM5',
    '',
  ])('refuses %j', (port) => {
    expect(code(() => bootloaderLink(port))).toBe('INVALID_ARGUMENT');
  });

  it('refuses a rate the ROM bootloader cannot detect, and one on a USB port', () => {
    expect(code(() => bootloaderLink('COM5', { baudRate: 921600 }))).toBe('INVALID_ARGUMENT');
    expect(code(() => bootloaderLink('usb1', { baudRate: 115200 }))).toBe('INVALID_ARGUMENT');
  });

  it('refuses a probe serial on a UART port, which names its device already', () => {
    expect(code(() => bootloaderLink('COM5', { serial: 'ABCD1234' }))).toBe('INVALID_ARGUMENT');
  });
});

describe('argument vectors', () => {
  const usb = { bootloader: { kind: 'usb', port: 'usb1' } } as const;
  const uart = { bootloader: { kind: 'uart', port: 'COM5', baudRate: 57600 } } as const;

  it('connects with the syntax the real CLI help documents', () => {
    expect(infoArgv(usb, { optionBytes: false })).toEqual(['-c', 'port=usb1']);
    expect(infoArgv(uart, { optionBytes: false })).toEqual(['-c', 'port=COM5', 'br=57600']);
    expect(
      infoArgv(
        { bootloader: { kind: 'usb', port: 'usb1', serial: 'ABCD1234' } },
        { optionBytes: false },
      ),
    ).toEqual(['-c', 'port=usb1', 'sn=ABCD1234']);
  });

  it('jumps to the firmware instead of a debug reset', () => {
    expect(
      flashArgv({ connect: usb, file: 'a.elf', ext: '.elf', verify: true, reset: 'software' }),
    ).toEqual(['-c', 'port=usb1', '-q', '-d', 'a.elf', '-v', '-g', '0x08000000']);
    expect(
      flashArgv({
        connect: uart,
        file: 'a.bin',
        ext: '.bin',
        address: '0x08004000',
        verify: false,
        reset: 'software',
      }),
    ).toEqual([
      '-c',
      'port=COM5',
      'br=57600',
      '-q',
      '-d',
      'a.bin',
      '0x08004000',
      '-g',
      '0x08004000',
    ]);
    expect(resetArgv(usb, 'software')).toEqual(['-c', 'port=usb1', '-g', '0x08000000']);
    expect(
      flashArgv({ connect: usb, file: 'a.elf', ext: '.elf', verify: false, reset: 'none' }),
    ).toEqual(['-c', 'port=usb1', '-q', '-d', 'a.elf']);
  });

  it('refuses a hardware reset, which needs an ST-Link wired to NRST', () => {
    expect(code(() => resetArgv(usb, 'hardware'))).toBe('INVALID_ARGUMENT');
    expect(
      code(() =>
        flashArgv({ connect: usb, file: 'a.elf', ext: '.elf', verify: true, reset: 'hardware' }),
      ),
    ).toBe('INVALID_ARGUMENT');
  });

  it('refuses SWD-only options rather than dropping them silently', () => {
    expect(code(() => eraseArgv({ ...usb, frequencyKHz: 1000 }, { kind: 'all' }))).toBe(
      'INVALID_ARGUMENT',
    );
    expect(code(() => eraseArgv({ ...usb, mode: 'underReset' }, { kind: 'all' }))).toBe(
      'INVALID_ARGUMENT',
    );
    expect(code(() => eraseArgv({ ...uart, accessPort: 3 }, { kind: 'all' }))).toBe(
      'INVALID_ARGUMENT',
    );
  });
});

describe('SWD options', () => {
  it('passes the access port of a second core', () => {
    expect(infoArgv({ accessPort: 3, mode: 'hotplug' }, { optionBytes: false })).toEqual([
      '-c',
      'port=SWD',
      'ap=3',
      'mode=HOTPLUG',
    ]);
  });

  it('maps every connection mode the CLI help lists', () => {
    expect(infoArgv({ mode: 'powerDown' }, { optionBytes: false })).toContain('mode=POWERDOWN');
    expect(infoArgv({ mode: 'hwResetPulse' }, { optionBytes: false })).toContain('mode=HWRSTPULSE');
  });

  it('refuses an access port that is out of range', () => {
    expect(code(() => infoArgv({ accessPort: 16 }, { optionBytes: false }))).toBe(
      'INVALID_ARGUMENT',
    );
    expect(code(() => infoArgv({ accessPort: -1 }, { optionBytes: false }))).toBe(
      'INVALID_ARGUMENT',
    );
  });
});

describe('a .bin may only go to internal flash', () => {
  it.each(['0x08000000', '0x08004000', '0x0C000000', '0x10040000'])('accepts %s', (address) => {
    expect(loadAddress('.bin', address)).toBe(address);
  });

  it.each([
    ['F4 option bytes', '0x1FFFC000'],
    ['F4 flash option register', '0x40023C14'],
    ['OTP', '0x1FFF7800'],
    ['SRAM', '0x20000000'],
    ['zero', '0x00000000'],
  ])('refuses %s, so a raw image cannot reach option bytes', (_name, address) => {
    expect(code(() => loadAddress('.bin', address))).toBe('ADDRESS_INVALID');
  });

  it('refuses external memory by name, because it needs a loader', () => {
    expect(code(() => loadAddress('.bin', '0x90000000'))).toBe('NEVER_ALLOWED');
    expect(code(() => loadAddress('.bin', '0x70000000'))).toBe('NEVER_ALLOWED');
  });
});

describe('failures from a bootloader', () => {
  it('explains a real "nothing in DFU mode" answer', () => {
    const stdout = cliFixture('connect-usb1-no-dfu.stdout.txt');
    const failure = classifyFailure(stdout);
    expect(failure.kind).toBe('no-dfu-device');
    const err = failureError(failure, {
      operation: 'connect',
      stdout,
      stderr: '',
      exitCode: 1,
      args: [],
    });
    expect(err.code).toBe('BOOT_MODE');
    const steps = err.remediation?.join(' ') ?? '';
    expect(steps).toContain('BOOT0');
    expect(steps).toContain('STM32Bootloader.bat');
    expect(steps).toContain('no USB DFU in ROM');
  });

  it('explains a real serial port that cannot be opened', () => {
    const stdout = cliFixture('connect-com250-absent.stdout.txt');
    const failure = classifyFailure(stdout);
    expect(failure.kind).toBe('serial-port');
    expect(
      failureError(failure, { operation: 'connect', stdout, stderr: '', exitCode: 1, args: [] })
        .code,
    ).toBe('PORT_OPEN_FAILED');
  });

  it('explains a chip that is not in boot mode', () => {
    const stdout = cliFixture('connect-uart-no-answer.synthetic.txt');
    const failure = classifyFailure(stdout);
    expect(failure.kind).toBe('bootloader-silent');
    const err = failureError(failure, {
      operation: 'connect',
      stdout,
      stderr: '',
      exitCode: 1,
      args: [],
    });
    expect(err.code).toBe('BOOT_MODE');
    expect(err.remediation?.join(' ')).toContain('PA9');
  });

  it('classifies an image that needs a loader', () => {
    expect(classifyFailure('Error: no external loader selected').kind).toBe(
      'needs-external-loader',
    );
  });
});

describe('parsing', () => {
  it('reads an empty DFU listing from the real capture', () => {
    expect(parseDfuList(cliFixture('list-usb-no-dfu.stdout.txt'))).toEqual([]);
  });

  it('reads a chip in DFU mode', () => {
    expect(parseDfuList(cliFixture('list-usb-one-device.synthetic.txt'))).toEqual([
      {
        port: 'usb1',
        productId: 'DFU in FS Mode',
        serial: '207A34735431',
        firmware: '0x011a',
        deviceId: '0x0431',
      },
    ]);
  });

  it('reads the UART bootloader spelling of the device id', () => {
    expect(parseDeviceInfo(cliFixture('connect-uart-f103.synthetic.txt')).deviceId).toBe('0x410');
  });
});

describe('the tools', () => {
  it('flashes over DFU without listing or needing any ST-Link', async () => {
    const runner = baseRunner(cliFixture('list-stlink-no-probe.stdout.txt'))
      .on('STM32_Programmer_CLI', ['-c', 'port=usb1'])
      .reply({ stdout: 'File download complete' });
    const h = harness({ runner });
    const { envelope, summary } = await call(h, 'stm32_flash', { file: elf, port: 'usb1' });
    expect(envelope.ok).toBe(true);
    expect(cliCalls(h, '-l')).toEqual([]);
    expect(h.ports.calls).toMatchObject([{ port: 'dfu:usb1', purpose: 'flash', released: true }]);
    expect(summary).toContain('USB DFU usb1');
  });

  it('holds the UART port as a flash lease, so a monitor on it is suspended', async () => {
    const runner = baseRunner().on('STM32_Programmer_CLI', ['-c']).reply({ stdout: 'done' });
    const h = harness({ runner });
    await call(h, 'stm32_flash', { file: elf, port: 'COM5', baudRate: 57600 });
    expect(h.ports.calls).toMatchObject([
      { port: 'COM5', purpose: 'flash', options: { suspendSessions: true }, released: true },
    ]);
  });

  it('suspends a monitor on the port for a read, because the CLI needs the port itself', async () => {
    const runner = baseRunner()
      .on('STM32_Programmer_CLI', ['-c'])
      .reply({ stdout: cliFixture('connect-uart-f103.synthetic.txt') });
    const h = harness({ runner });
    const { envelope } = await call(h, 'stm32_info', { port: 'COM5', optionBytes: false });
    expect(envelope.ok).toBe(true);
    expect(h.ports.calls[0]).toMatchObject({ port: 'COM5', purpose: 'flash' });
    expect(envelope.data?.family).toMatchObject({ series: 'STM32F1' });
  });

  it('shows the plan in a dry run with no lease, and reminds about BOOT0', async () => {
    const h = harness();
    const { envelope, summary } = await call(h, 'stm32_flash', {
      file: bin,
      address: '0x08000000',
      port: 'usb1',
      dryRun: true,
    });
    expect(envelope.data?.args).toEqual([
      '-c',
      'port=usb1',
      '-q',
      '-d',
      bin,
      '0x08000000',
      '-v',
      '-g',
      '0x08000000',
    ]);
    expect(h.ports.calls).toEqual([]);
    expect(summary).toContain('BOOT0');
  });

  it('refuses baudRate with no port, and a probe with a UART port', async () => {
    const h = harness();
    const a = await call(h, 'stm32_flash', { file: elf, baudRate: 9600, dryRun: true });
    expect(a.envelope.error?.code).toBe('INVALID_ARGUMENT');
    const b = await call(h, 'stm32_flash', {
      file: elf,
      port: 'COM5',
      probe: NUCLEO_SN,
      dryRun: true,
    });
    expect(b.envelope.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('skips the sector check over a port, since UART answers one session per reset', async () => {
    const runner = baseRunner().on('STM32_Programmer_CLI', ['-c']).reply({ stdout: 'erased' });
    const h = harness({ runner });
    const { envelope } = await call(h, 'stm32_erase', {
      sectors: [1],
      port: 'COM5',
      confirm: true,
    });
    expect(envelope.ok).toBe(true);
    expect(cliCalls(h, '-c')).toEqual([['-c', 'port=COM5', '-q', '-e', '1']]);
  });

  it('lists chips in DFU mode alongside ST-Links', async () => {
    const runner = baseRunner(cliFixture('list-stlink-no-probe.stdout.txt'))
      .on('STM32_Programmer_CLI', ['-l', 'usb'])
      .reply({ stdout: cliFixture('list-usb-one-device.synthetic.txt') });
    const h = harness({ runner });
    const { envelope, summary } = await call(h, 'stm32_list_probes');
    expect(envelope.data?.dfuDevices).toMatchObject([{ port: 'usb1', deviceId: '0x0431' }]);
    expect(summary).toContain('use port: "usb1"');
  });

  it('still answers when the DFU scan itself fails', async () => {
    const runner = baseRunner()
      .on('STM32_Programmer_CLI', ['-l', 'usb'])
      .reply({ code: 1, stdout: 'Error: something went wrong' });
    const h = harness({ runner });
    const { envelope } = await call(h, 'stm32_list_probes');
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.dfuDevices).toEqual([]);
  });
});
