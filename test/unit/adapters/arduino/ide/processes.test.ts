/**
 * Telling from the Windows process list whether the IDE is running, what its
 * window shows, and whether its Serial Monitor is holding a port. Parsed from
 * `tasklist` output recorded with Arduino IDE 2.3.10.
 */

import { describe, expect, it } from 'vitest';
import {
  ideTasklistArgv,
  inspectIdeProcesses,
  parseIdeWindowTitle,
  parseVerboseTasklist,
  splitCsvRow,
} from '../../../../../src/adapters/arduino/ide/processes.js';
import { parseSketchYamlDefaults } from '../../../../../src/adapters/arduino/ide/sketch-yaml.js';
import { buildOsInfo } from '../../../../../src/core/os/platform.js';
import { markResolved } from '../../../../../src/core/process/runner.js';
import type { LocatedTool } from '../../../../../src/core/toolchain/locator.js';
import { FakeProcessRunner } from '../../../../helpers/fake-runner.js';
import { ideFixture, ideRunner } from './helpers.js';

const win = buildOsInfo('win32', { env: { SystemRoot: 'C:\\Windows' } });
const TASKLIST = 'C:\\Windows\\System32\\tasklist.exe';

/** A locator double: the real one stats the disk, which a win32 path on another host cannot pass. */
function stubLocator(found: boolean) {
  return {
    locate: async (): Promise<LocatedTool | undefined> =>
      found
        ? {
            id: 'windows-tasklist',
            path: markResolved(TASKLIST),
            source: 'well-known',
            probedAt: 0,
          }
        : undefined,
  };
}

describe('tasklist CSV', () => {
  it('keeps commas inside quoted fields, as in locale-grouped memory sizes', () => {
    expect(splitCsvRow('"Arduino IDE.exe","45748","Console","1","1,68,868 K"')).toEqual([
      'Arduino IDE.exe',
      '45748',
      'Console',
      '1',
      '1,68,868 K',
    ]);
  });

  it('unescapes doubled quotes and rejects malformed rows', () => {
    expect(splitCsvRow('"a ""b""","c"')).toEqual(['a "b"', 'c']);
    expect(splitCsvRow('INFO: No tasks are running which match the specified criteria.')).toBe(
      undefined,
    );
    expect(splitCsvRow('"unterminated')).toBeUndefined();
  });

  it('reads every IDE process and the one window title from the recorded output', () => {
    const rows = parseVerboseTasklist(ideFixture('tasklist-v-ide-running.stdout.csv'));
    expect(rows).toHaveLength(11);
    const titled = rows.filter((r) => r.windowTitle);
    expect(titled).toEqual([
      { pid: 45748, windowTitle: 'demo_display_uno | Arduino IDE 2.3.10' },
    ]);
  });

  it('treats the INFO line for "no match" as no processes, not as a row', () => {
    expect(parseVerboseTasklist(ideFixture('tasklist-v-no-match.stdout.txt'))).toEqual([]);
  });

  it('asks tasklist itself to filter by the IDE image name', () => {
    expect(ideTasklistArgv()).toEqual([
      '/V',
      '/FO',
      'CSV',
      '/NH',
      '/FI',
      'IMAGENAME eq Arduino IDE.exe',
    ]);
  });
});

describe('IDE window titles', () => {
  it('splits the recorded title into sketch name and IDE version', () => {
    expect(parseIdeWindowTitle(1, 'demo_display_2 | Arduino IDE 2.3.10')).toEqual({
      pid: 1,
      title: 'demo_display_2 | Arduino IDE 2.3.10',
      sketchName: 'demo_display_2',
      ideVersion: '2.3.10',
      dirtyMarker: false,
    });
  });

  it('recognises a leading unsaved-changes marker', () => {
    expect(parseIdeWindowTitle(1, '● blink | Arduino IDE 2.3.10')?.dirtyMarker).toBe(true);
    expect(parseIdeWindowTitle(1, '● blink | Arduino IDE 2.3.10')?.sketchName).toBe('blink');
  });

  it('does not mistake other windows for the IDE', () => {
    expect(parseIdeWindowTitle(1, 'N/A')).toBeUndefined();
    expect(parseIdeWindowTitle(1, 'Arduino IDE')).toBeUndefined();
    expect(parseIdeWindowTitle(1, 'Serial Monitor')).toBeUndefined();
  });
});

describe('inspectIdeProcesses', () => {
  it('reports the running IDE, its sketch and a running Serial Monitor', async () => {
    const runner = ideRunner({
      ide: ideFixture('tasklist-v-ide-running.stdout.csv'),
      all: ideFixture('tasklist-v-serial-monitor-running.stdout.csv'),
    });
    const report = await inspectIdeProcesses(win, runner, stubLocator(true));
    expect(report.running).toBe(true);
    expect(report.processCount).toBe(11);
    expect(report.windows.map((w) => w.sketchName)).toEqual(['demo_display_uno']);
    expect(report.serialMonitorRunning).toBe(true);
    expect(report.portHolders[0]).toMatchObject({ image: 'serial-monitor.exe', pid: 27896 });
    expect(runner.calls.map((c) => [c.command, c.args])).toEqual([
      [TASKLIST, ideTasklistArgv()],
      [TASKLIST, ['/FO', 'CSV', '/NH']],
    ]);
  });

  it('reports a closed IDE and no monitor as definite negatives', async () => {
    const report = await inspectIdeProcesses(win, ideRunner(), stubLocator(true));
    expect(report.running).toBe(false);
    expect(report.serialMonitorRunning).toBe(false);
    expect(report.windows).toEqual([]);
  });

  it('says "unknown" rather than "not running" when tasklist fails', async () => {
    const runner = new FakeProcessRunner().default({ throws: new Error('boom') });
    const report = await inspectIdeProcesses(win, runner, stubLocator(true));
    expect(report.running).toBe('unknown');
    expect(report.serialMonitorRunning).toBe('unknown');
    expect(report.notes.length).toBe(2);
  });

  it('says "unknown" when tasklist cannot be found, without running anything', async () => {
    const runner = new FakeProcessRunner();
    const report = await inspectIdeProcesses(win, runner, stubLocator(false));
    expect(report.running).toBe('unknown');
    expect(runner.calls).toEqual([]);
  });

  it('does not inspect processes off Windows', async () => {
    const runner = new FakeProcessRunner();
    const report = await inspectIdeProcesses(buildOsInfo('darwin'), runner, stubLocator(true));
    expect(report.running).toBe('unknown');
    expect(runner.calls).toEqual([]);
  });
});

describe('sketch.yaml defaults', () => {
  it('reads exactly what arduino-cli 1.5.1 board attach wrote', () => {
    expect(parseSketchYamlDefaults(ideFixture('board-attach.sketch.yaml'))).toEqual({
      default_fqbn: 'arduino:avr:uno',
      default_port: 'COM99',
      default_protocol: 'serial',
    });
  });

  it('ignores profile keys, comments and quotes, and keeps CRLF files working', () => {
    const text = [
      'profiles:',
      '  uno:',
      '    fqbn: arduino:avr:mega',
      'default_profile: uno',
      'default_fqbn: "esp32:esp32:esp32"  ',
      'default_port: COM7 # the left USB socket',
      '',
    ].join('\r\n');
    expect(parseSketchYamlDefaults(text)).toEqual({
      default_profile: 'uno',
      default_fqbn: 'esp32:esp32:esp32',
      default_port: 'COM7',
    });
  });
});
