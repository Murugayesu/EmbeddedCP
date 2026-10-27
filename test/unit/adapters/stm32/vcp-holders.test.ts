import { describe, expect, it } from 'vitest';
import {
  detectHolders,
  knownHolders,
  listerArgs,
  processNames,
} from '../../../../src/adapters/stm32/holders.js';
import { parseProbeList } from '../../../../src/adapters/stm32/parse.js';
import { probeKey, resolveVcp } from '../../../../src/adapters/stm32/vcp.js';
import { portKey } from '../../../../src/core/os/ports.js';
import { markResolved } from '../../../../src/core/process/runner.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { cliFixture, DONGLE_SN, NUCLEO_SN, stVcp } from './helpers.js';

const [nucleo, dongle] = parseProbeList(cliFixture('list-stlink-two-probes.synthetic.txt')).probes;

describe('resolveVcp', () => {
  it('pairs a probe with the VCP that reports the same USB serial, ignoring case', () => {
    const ports = [stVcp('COM7', NUCLEO_SN.toLowerCase()), stVcp('COM9', 'OTHER')];
    expect(resolveVcp(NUCLEO_SN, ports, 2, nucleo)).toEqual({ ports: ['COM7'], match: 'serial' });
  });

  it('holds both ports of a dual-VCP STLINK-V3', () => {
    const ports = [stVcp('COM11', NUCLEO_SN, '3754'), stVcp('COM12', NUCLEO_SN, '3754')];
    expect(resolveVcp(NUCLEO_SN, ports, 1).ports).toEqual(['COM11', 'COM12']);
  });

  it('pairs the only probe with the only ST-Link VCP when the serial is not reported', () => {
    // What the Windows PnP fallback yields: the VCP child carries no serial.
    expect(resolveVcp(NUCLEO_SN, [stVcp('COM7')], 1, nucleo)).toEqual({
      ports: ['COM7'],
      match: 'only-candidate',
    });
  });

  it('does not guess when two probes are attached', () => {
    expect(resolveVcp(NUCLEO_SN, [stVcp('COM7')], 2, nucleo)).toEqual({ ports: [], match: 'none' });
  });

  it('gives a standalone ST-Link/V2 dongle no VCP, since that probe type has none', () => {
    expect(resolveVcp(DONGLE_SN, [stVcp('COM7')], 1, dongle)).toEqual({ ports: [], match: 'none' });
  });

  it('ignores serial ports that are not ST-Link VCPs', () => {
    const ch340 = { ...stVcp('COM3', NUCLEO_SN), vendorId: '1a86', productId: '7523' };
    expect(resolveVcp(NUCLEO_SN, [ch340], 1, nucleo).ports).toEqual([]);
  });

  it('keys the probe lease apart from any COM port', () => {
    expect(portKey(probeKey(NUCLEO_SN))).toBe(`stlink:${NUCLEO_SN.toLowerCase()}`);
  });
});

describe('holders', () => {
  const tasklist = [
    '"System Idle Process","0","Services","0","8 K"',
    '"stm32cubeide.exe","4120","Console","1","912,004 K"',
    '"ST-LINK_gdbserver.exe","9932","Console","1","20,112 K"',
    '"stlinkserver.exe","3010","Services","0","5,000 K"',
  ].join('\r\n');

  it('reads image names from tasklist CSV and from ps', () => {
    expect(processNames(tasklist)).toContain('ST-LINK_gdbserver.exe');
    expect(processNames('/usr/local/bin/openocd\nlaunchd\n')).toEqual(['openocd', 'launchd']);
  });

  it('names the debug server before the IDE that started it', () => {
    expect(knownHolders(processNames(tasklist))).toEqual([
      'ST-LINK GDB server (an STM32CubeIDE debug session)',
      'STM32CubeIDE (only a problem while a debug session is running)',
      'ST-LINK server (shares the probe; another tool may hold it through the server)',
    ]);
  });

  it('asks tasklist for CSV without a header on Windows', async () => {
    expect(listerArgs('win32')).toEqual(['/FO', 'CSV', '/NH']);
    const runner = new FakeProcessRunner().on('tasklist').reply({ stdout: tasklist });
    const found = await detectHolders(
      runner,
      markResolved('C:\\Windows\\System32\\tasklist.exe'),
      'win32',
    );
    expect(found[0]).toContain('GDB server');
    expect(runner.lastArgs()).toEqual(['/FO', 'CSV', '/NH']);
  });

  it('never throws when the process list cannot be read', async () => {
    const runner = new FakeProcessRunner().default({ throws: new Error('boom') });
    expect(await detectHolders(runner, markResolved('/bin/ps'), 'darwin')).toEqual([]);
    expect(await detectHolders(runner, undefined, 'darwin')).toEqual([]);
  });
});
