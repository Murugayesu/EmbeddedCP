/**
 * Guessing which program holds a busy COM port.
 *
 * The process list is the only cheap evidence on Windows, so this is tested
 * for what it must never do as much as for what it finds: run off Windows,
 * run anything but tasklist.exe from SystemRoot, or turn its own failure into
 * a failure of the upload error it is decorating.
 */

import { describe, expect, it } from 'vitest';
import {
  findSuspectedPortHolders,
  isArduinoSerialMonitor,
  parseFuserPids,
  parseLsofFields,
  parseTasklistCsv,
  suspectsAmong,
} from '../../../../src/adapters/arduino/port-holder.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { win32Fixture } from './helpers.js';

const windows = buildOsInfo('win32', { env: { SystemRoot: 'C:\\Windows' } });

/** Hand-written from the lsof and fuser man pages; neither has been run [R]. */
describe('naming the holder on macOS and Linux [R]', () => {
  const device = '/dev/ttyACM0';

  it('reads lsof field output, taking the first command of each process', () => {
    expect(parseLsofFields('p4242\nfcwd\ncminicom\nf3\np4300\ncscreen\n')).toEqual([
      { image: 'minicom', pid: 4242 },
      { image: 'screen', pid: 4300 },
    ]);
  });

  it('reports what lsof finds as certain, with the device after a separator', async () => {
    const runner = new FakeProcessRunner().default({ stdout: 'p4242\ncserial-monitor\n' });
    const found = await findSuspectedPortHolders(buildOsInfo('linux'), runner, undefined, device);
    expect(runner.calls[0]?.args).toEqual(['-F', 'pc', '--', device]);
    expect(found).toEqual([
      {
        image: 'serial-monitor',
        pid: 4242,
        description: 'the Arduino IDE 2.x Serial Monitor or Serial Plotter',
        certain: true,
      },
    ]);
  });

  it('treats a clean exit with no output as nothing holding the port', async () => {
    const runner = new FakeProcessRunner().default({ code: 1 });
    expect(
      await findSuspectedPortHolders(buildOsInfo('darwin'), runner, undefined, device),
    ).toEqual([]);
    expect(runner.calls).toHaveLength(1);
  });

  it('tries the fixed lsof paths, then fuser on Linux, and never a bare name', async () => {
    const runner = new FakeProcessRunner()
      .on('/usr/sbin/lsof')
      .reply({ throws: new Error('ENOENT') })
      .on('/usr/bin/lsof')
      .reply({ throws: new Error('ENOENT') })
      .on('/bin/lsof')
      .reply({ throws: new Error('ENOENT') })
      .on('/sbin/lsof')
      .reply({ throws: new Error('ENOENT') })
      .default({ stdout: ' 4242  4300' });
    const found = await findSuspectedPortHolders(buildOsInfo('linux'), runner, undefined, device);
    expect(runner.calls.at(-1)?.command).toBe('/usr/bin/fuser');
    expect(found.map((f) => f.pid)).toEqual([4242, 4300]);
    expect(runner.calls.every((c) => c.command.startsWith('/'))).toBe(true);
  });

  it('does not reach for fuser on macOS, which has a different one', async () => {
    const runner = new FakeProcessRunner().default({ throws: new Error('ENOENT') });
    expect(
      await findSuspectedPortHolders(buildOsInfo('darwin'), runner, undefined, device),
    ).toEqual([]);
    expect(runner.calls.some((c) => c.command.endsWith('fuser'))).toBe(false);
  });

  it('parses fuser pids out of whatever spacing it uses', () => {
    expect(parseFuserPids('  4242  4300\n')).toEqual([4242, 4300]);
  });

  it('recognises the Serial Monitor under its name on every platform', () => {
    expect(isArduinoSerialMonitor('serial-monitor')).toBe(true);
    expect(isArduinoSerialMonitor('Serial-Monitor.exe')).toBe(true);
    expect(isArduinoSerialMonitor('minicom')).toBe(false);
  });
});

describe('parseTasklistCsv', () => {
  it('reads image and pid even when the memory column has locale digit grouping', () => {
    const rows = parseTasklistCsv(win32Fixture('tasklist-csv-ide-monitor.synthetic.csv'));
    expect(rows).toContainEqual({ image: 'explorer.exe', pid: 12456 });
    expect(rows).toContainEqual({ image: 'serial-monitor.exe', pid: 20816 });
    expect(rows).toHaveLength(5);
  });

  it('reads the real "no tasks" INFO line as no processes, not as a process', () => {
    expect(parseTasklistCsv(win32Fixture('tasklist-serial-monitor-absent.stdout.txt'))).toEqual([]);
  });
});

describe('suspectsAmong', () => {
  it('picks out the IDE Serial Monitor and ignores the IDE daemon, which does not hold the port', () => {
    const suspects = suspectsAmong(
      parseTasklistCsv(win32Fixture('tasklist-csv-ide-monitor.synthetic.csv')),
    );
    expect(suspects).toEqual([
      {
        image: 'serial-monitor.exe',
        pid: 20816,
        description: 'the Arduino IDE 2.x Serial Monitor or Serial Plotter',
      },
    ]);
  });
});

describe('findSuspectedPortHolders', () => {
  it('runs tasklist.exe from SystemRoot with a fixed argument vector', async () => {
    const runner = new FakeProcessRunner()
      .on('tasklist.exe')
      .reply({ stdout: win32Fixture('tasklist-csv-ide-monitor.synthetic.csv') });
    const suspects = await findSuspectedPortHolders(windows, runner);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.command).toBe('C:\\Windows\\System32\\tasklist.exe');
    expect(runner.calls[0]?.args).toEqual(['/FO', 'CSV', '/NH']);
    expect(suspects.map((s) => s.image)).toEqual(['serial-monitor.exe']);
  });

  it('runs nothing off Windows without a device path to ask about', async () => {
    const runner = new FakeProcessRunner();
    expect(await findSuspectedPortHolders(buildOsInfo('darwin'), runner)).toEqual([]);
    expect(await findSuspectedPortHolders(buildOsInfo('linux'), runner, undefined, 'COM3')).toEqual(
      [],
    );
    expect(runner.calls).toHaveLength(0);
  });

  it('returns nothing, rather than throwing, when tasklist fails or cannot start', async () => {
    const failing = new FakeProcessRunner().on('tasklist.exe').reply({ code: 1 });
    expect(await findSuspectedPortHolders(windows, failing)).toEqual([]);
    const throwing = new FakeProcessRunner()
      .on('tasklist.exe')
      .reply({ throws: new Error('spawn EACCES') });
    expect(await findSuspectedPortHolders(windows, throwing)).toEqual([]);
  });
});
