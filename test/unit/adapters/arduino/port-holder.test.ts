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
  parseTasklistCsv,
  suspectsAmong,
} from '../../../../src/adapters/arduino/port-holder.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { win32Fixture } from './helpers.js';

const windows = buildOsInfo('win32', { env: { SystemRoot: 'C:\\Windows' } });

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

  it('does not run anything off Windows', async () => {
    const runner = new FakeProcessRunner();
    expect(await findSuspectedPortHolders(buildOsInfo('darwin'), runner)).toEqual([]);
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
