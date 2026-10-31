/**
 * Recording a session to disk, against a real session manager, hub and the
 * scripted serial backend.
 *
 * The properties that matter are the ones a long unattended run depends on:
 * nothing is lost to the hub's small buffer, every way a session can end yields
 * exactly one report, a failing disk never takes the session down, and a board
 * cannot turn the saved file into a spreadsheet exploit.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import type { ReportData } from '../../../../src/core/dashboard/report-types.js';
import { REPORT_MAX_SAMPLES } from '../../../../src/core/dashboard/report-types.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';
import { TelemetryHub } from '../../../../src/core/telemetry/hub.js';
import type { RecorderDeps } from '../../../../src/core/telemetry/recorder.js';
import { TelemetryRecorders } from '../../../../src/core/telemetry/recorders.js';
import {
  HEADER_BYTES,
  recordingStamp,
  reservedHeader,
  safeFileStem,
} from '../../../../src/core/telemetry/recording-file.js';
import type { TelemetryOptions, TelemetryUpdate } from '../../../../src/core/telemetry/types.js';
import { parseCsv } from '../../../helpers/csv-parse.js';

const PORT = '/dev/cu.usbserial-TEST';
const START = Date.UTC(2026, 10, 1, 3, 22, 45);
let tmp: string;
let dir: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'recorder-')));
  dir = path.join(tmp, 'rec');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function rig(
  opts: {
    capacity?: number;
    maxQueueBytes?: number;
    label?: string;
    forced?: boolean;
    idleTtlMs?: number;
  } = {},
) {
  let clock = START;
  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({
    config: ConfigSchema.parse({ serial: { idleTtlMs: opts.idleTtlMs ?? 10_000 } }),
    logger: silentLogger(),
    backends: [backend],
    now: () => clock,
    sleep: async () => {},
  });
  const hub = new TelemetryHub({
    sessions,
    logger: silentLogger(),
    now: () => clock,
    ...(opts.capacity !== undefined ? { capacity: opts.capacity } : {}),
  });
  const reports: ReportData[] = [];
  const recorders = new TelemetryRecorders({
    telemetry: hub,
    sessions,
    roots: [tmp],
    logger: silentLogger(),
    now: () => clock,
    ...(opts.maxQueueBytes !== undefined ? { maxQueueBytes: opts.maxQueueBytes } : {}),
    render: (data) => {
      reports.push(data);
      return '<!doctype html><p>report</p>';
    },
  });
  const info = await sessions.open(PORT, {
    baud: 115_200,
    ...(opts.label !== undefined ? { label: opts.label } : {}),
  });
  const id = info.sessionId;
  return {
    backend,
    sessions,
    hub,
    recorders,
    reports,
    id,
    emit: (text: string) => backend.latest().emit(text),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

type Rig = Awaited<ReturnType<typeof rig>>;

const AB: TelemetryOptions = { parser: 'csv', channelNames: ['a', 'b'] };

async function read(file: string): Promise<string> {
  return fs.readFile(file, 'utf8');
}

async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function files(): Promise<string[]> {
  return (await fs.readdir(dir)).sort();
}

/** The reserved header block, parsed, and every record after it. */
async function parts(file: string) {
  const text = await read(file);
  const header = parseCsv(text.slice(0, HEADER_BYTES))[0] ?? [];
  return { text, header, names: header.slice(0, -1), body: text.slice(HEADER_BYTES) };
}

async function rows(file: string): Promise<string[][]> {
  return parseCsv((await parts(file)).body);
}

async function begin(r: Rig, options = AB) {
  r.hub.start(r.id, options);
  return r.recorders.start(r.id, dir);
}

describe('what reaches the file', () => {
  it('records every record when far more pass than the hub buffer holds', async () => {
    const r = await rig({ capacity: 50 });
    const started = await begin(r);
    const total = 30_000;
    for (let chunk = 0; chunk < 30; chunk++) {
      let text = '';
      for (let i = 0; i < 1000; i++) text += `${chunk * 1000 + i},2\n`;
      r.emit(text);
    }
    const done = await r.recorders.stop(r.id);

    expect(r.hub.read(r.id).samples.length).toBeLessThanOrEqual(50);
    expect(done?.rows).toBe(total);
    const all = await rows(started.csv);
    expect(all).toHaveLength(total);
    expect(all[0]?.[2]).toBe('0');
    expect(all[total - 1]?.[2]).toBe(String(total - 1));
    expect(r.reports[0]?.totalSamples).toBe(total);
    expect(r.reports[0]?.samples).toHaveLength(total);
  });

  it('agrees between the csv rows and the report', async () => {
    const r = await rig({ label: 'bench' });
    const started = await begin(r);
    r.emit('1,10\n');
    r.emit('boot ok\n');
    r.emit('3,30\n');
    await r.recorders.stop(r.id);

    const { body, names } = await parts(started.csv);
    expect(names).toEqual(['t_ms', 'text', 'a', 'b']);
    expect(body).toBe(`${START},,1,10\n${START},boot ok\n${START},,3,30\n`);
    const report = r.reports[0];
    expect(report?.channels).toEqual(['a', 'b']);
    expect(report?.lines).toEqual(['boot ok']);
    expect(report?.decimated).toBe(false);
    expect(report?.summary).toEqual([
      { name: 'a', min: 1, max: 3, mean: 2, last: 3, count: 2 },
      { name: 'b', min: 10, max: 30, mean: 20, last: 30, count: 2 },
    ]);
    expect(report?.facts).toMatchObject({
      sessionId: r.id,
      label: 'bench',
      port: PORT,
      baud: 115_200,
      parser: 'csv',
      startedAt: START,
      endedAt: START,
    });
  });

  it('writes a null reading as an empty cell but keeps it a real null in the report', async () => {
    const r = await rig();
    const started = await begin(r, { parser: 'labelled' });
    r.emit('temp:21.5C hum:nan\n');
    r.emit('temp:22C hum:41\n');
    await r.recorders.stop(r.id);

    const { body, names } = await parts(started.csv);
    expect(names).toEqual(['t_ms', 'text', 'temp (C)', 'hum']);
    expect(body.split('\n')[0]).toBe(`${START},,21.5,`);
    const first = r.reports[0]?.samples[0];
    expect(first && Object.hasOwn(first.values, 'hum')).toBe(true);
    expect(first?.values.hum).toBeNull();
    expect(r.reports[0]?.summary[1]).toMatchObject({ name: 'hum', count: 1 });
  });

  it('writes lines that arrive before any sample, and names the channel as soon as it appears', async () => {
    const r = await rig();
    const started = await begin(r, { parser: 'labelled' });
    r.emit('booting\n');
    r.emit('a:1\n');
    await until(async () => (await parts(started.csv)).names.includes('a'));
    const all = await rows(started.csv);
    expect(all[0]?.[1]).toBe('booting');
    expect(all[1]).toEqual([String(START), '', '1']);
    await r.recorders.finishAll();
  });

  it('gives a run that never produced a channel a valid file and a report of its lines', async () => {
    const r = await rig();
    r.hub.start(r.id);
    const started = await r.recorders.start(r.id, dir);
    r.emit('hello\nworld\n');
    const done = await r.recorders.stop(r.id);
    const { body, names } = await parts(started.csv);
    expect(names).toEqual(['t_ms', 'text']);
    expect(body).toBe(`${START},hello\n${START},world\n`);
    expect(done?.report).toBeDefined();
    expect(r.reports[0]).toMatchObject({ channels: [], samples: [], lines: ['hello', 'world'] });
  });

  it('gives an empty run a header-only file and a report', async () => {
    const r = await rig();
    const started = await begin(r);
    const done = await r.recorders.stop(r.id);
    const { text, names } = await parts(started.csv);
    expect(text.length).toBe(HEADER_BYTES);
    expect(names).toEqual(['t_ms', 'text']);
    expect(done?.report).toBeDefined();
  });
});

describe('the reserved header', () => {
  it('stays a fixed size across channel and unit changes and always names every channel so far', async () => {
    const r = await rig();
    const started = await begin(r, { parser: 'labelled' });
    const headerBytes = async () => (await fs.readFile(started.csv)).subarray(0, HEADER_BYTES);

    r.emit('a:1\n');
    await until(async () => (await parts(started.csv)).names.includes('a'));
    r.emit('b:2 a:3\n');
    await until(async () => (await parts(started.csv)).names.includes('b'));
    r.emit('a:4C b:5\n');
    await until(async () => (await parts(started.csv)).names.includes('a (C)'));

    const bytes = await headerBytes();
    expect(bytes.length).toBe(HEADER_BYTES);
    expect(bytes.at(-1)).toBe(0x0a);
    expect(bytes.subarray(0, -1).includes(0x0a)).toBe(false);
    // The first row starts exactly where the header block ends, whatever the header said before.
    expect((await parts(started.csv)).body.startsWith(`${START},,1\n`)).toBe(true);
    await r.recorders.finishAll();
  });

  it('parses as clean channel names plus one empty final column, and rows align', async () => {
    const r = await rig();
    const started = await begin(r, { parser: 'labelled' });
    r.emit('a:1\nb:2 a:3\n');
    await r.recorders.stop(r.id);

    const { header, names, body } = await parts(started.csv);
    expect(names).toEqual(['t_ms', 'text', 'a', 'b']);
    // The way pandas or a spreadsheet sees it: no real name is padded.
    for (const name of names) expect(name).toBe(name.trim());
    const last = header.at(-1) ?? 'x';
    expect(last.length).toBeGreaterThan(0);
    expect(last.trim()).toBe('');
    const table = parseCsv(body);
    for (const row of table) expect(row.length).toBeLessThanOrEqual(names.length);
    expect(table[1]?.[names.indexOf('b')]).toBe('2');
    expect(table[1]?.[names.indexOf('a')]).toBe('3');
  });

  it('keeps recording into the unnamed columns, with a warning, when the names cannot fit', async () => {
    let push: (update: TelemetryUpdate) => void = () => undefined;
    const telemetry = {
      subscribe: (_id: string, cb: (update: TelemetryUpdate) => void) => {
        push = cb;
        return () => undefined;
      },
      status: () => ({ channels: [] }),
      touch: () => undefined,
    } as unknown as RecorderDeps['telemetry'];
    const recorders = new TelemetryRecorders({
      telemetry,
      sessions: { list: () => [] } as unknown as RecorderDeps['sessions'],
      roots: [tmp],
      logger: silentLogger(),
      now: () => START,
      render: () => '<html></html>',
    });
    const started = await recorders.start('fake', dir);
    const update = (channels: string[]): TelemetryUpdate => ({
      sessionId: 'fake',
      cursor: 1,
      channels,
      samples: [{ t: START, values: Object.fromEntries(channels.map((c, i) => [c, i])) }],
      lines: [],
      parser: 'csv',
      state: 'open',
    });
    push(update(['a']));
    await until(async () => (await parts(started.csv)).names.includes('a'));
    const huge = ['a', ...Array.from({ length: 64 }, (_, i) => `c${i}`.padEnd(200, 'x'))];
    push(update(huge));
    const done = await recorders.stop('fake');

    const { names, body } = await parts(started.csv);
    // Columns are positional, so the leading names that fit stay right.
    expect(names.slice(0, 3)).toEqual(['t_ms', 'text', 'a']);
    expect(names.length).toBeGreaterThan(3);
    expect(names.length).toBeLessThan(2 + huge.length);
    expect(names[3]).toBe(huge[1]);
    expect(parseCsv(body)).toHaveLength(2);
    expect(parseCsv(body)[1]).toHaveLength(2 + huge.length);
    expect(done?.warnings.join(' ')).toContain('did not fit');
    expect(done?.error).toBeUndefined();
    expect(done?.report).toBeDefined();
  });

  it('has room for the most channels of the longest names, with units', () => {
    const names = Array.from({ length: 64 }, (_, i) => `${i}`.padStart(2, '0').padEnd(64, 'n'));
    const units = Object.fromEntries(names.map((n) => [n, 'u'.repeat(12)]));
    const header = reservedHeader(names, units);
    expect(header.named).toBe(64);
    expect(Buffer.byteLength(header.text)).toBe(HEADER_BYTES);
  });

  it('still writes a header when even the first names do not fit', async () => {
    const huge = Array.from({ length: 64 }, (_, i) => `c${i}`.padEnd(200, 'x'));
    const telemetry = {
      subscribe: () => () => undefined,
      status: () => ({ channels: huge }),
      touch: () => undefined,
    } as unknown as RecorderDeps['telemetry'];
    const recorders = new TelemetryRecorders({
      telemetry,
      sessions: { list: () => [] } as unknown as RecorderDeps['sessions'],
      roots: [tmp],
      logger: silentLogger(),
      render: () => '<html></html>',
    });
    const started = await recorders.start('fake', dir);
    const done = await recorders.stop('fake');
    const file = await fs.readFile(started.csv);

    expect(file.subarray(0, 10).toString()).toBe('t_ms,text,');
    expect(file.includes(0)).toBe(false);
    expect(file.length).toBe(HEADER_BYTES);
    expect(done?.warnings.join(' ')).toContain('did not fit');
  });
});

describe('a killed run', () => {
  it('has every row and every channel named on disk, without any finish', async () => {
    const r = await rig();
    const started = await begin(r, { parser: 'labelled' });
    r.emit('a:1\n');
    r.emit('note\n');
    r.emit('b:2 a:3\n');
    await until(async () => parseCsv((await parts(started.csv)).body).length >= 3);

    const { names } = await parts(started.csv);
    expect(names).toEqual(['t_ms', 'text', 'a', 'b']);
    expect(await rows(started.csv)).toEqual([
      [String(START), '', '1'],
      [String(START), 'note'],
      [String(START), '', '3', '2'],
    ]);
    await r.recorders.finishAll();
  });
});

describe('the recording path after creation', () => {
  it('keeps writing to the moved file when it is renamed mid-run, and creates nothing at the old path', async () => {
    const r = await rig();
    const started = await begin(r);
    r.emit('1,2\n');
    await until(async () => (await fs.stat(started.csv)).size > HEADER_BYTES);
    const moved = path.join(dir, 'moved.csv');
    await fs.rename(started.csv, moved);
    r.emit('3,4\n5,6\n');
    const done = await r.recorders.stop(r.id);

    expect(parseCsv((await parts(moved)).body).map((row) => row[2])).toEqual(['1', '3', '5']);
    await expect(fs.stat(started.csv)).rejects.toThrow();
    expect(done?.error).toBeUndefined();
  });

  it('leaves a different file put at the path mid-run untouched', async () => {
    const r = await rig();
    const started = await begin(r);
    r.emit('1,2\n');
    await until(async () => (await fs.stat(started.csv)).size > HEADER_BYTES);
    const moved = path.join(dir, 'moved.csv');
    await fs.rename(started.csv, moved);
    await fs.writeFile(started.csv, 'someone else');
    r.emit('3,4\n');
    await r.recorders.stop(r.id);

    expect(await read(started.csv)).toBe('someone else');
    expect(parseCsv((await parts(moved)).body)).toHaveLength(2);
  });

  it('never opens, renames, reads or stats the recording path after creating it', async () => {
    const r = await rig();
    const started = await begin(r);
    const spies = {
      open: vi.spyOn(fs, 'open'),
      rename: vi.spyOn(fs, 'rename'),
      readFile: vi.spyOn(fs, 'readFile'),
      stat: vi.spyOn(fs, 'stat'),
      realpath: vi.spyOn(fs, 'realpath'),
      rm: vi.spyOn(fs, 'rm'),
      unlink: vi.spyOn(fs, 'unlink'),
    };
    r.hub.start(r.id, { parser: 'labelled' });
    r.emit('a:1\nb:2 a:3\nnote\n');
    await r.recorders.stop(r.id);

    expect(spies.rename).not.toHaveBeenCalled();
    for (const [name, spy] of Object.entries(spies)) {
      const touched = spy.mock.calls.filter((call) => String(call[0]) === started.csv);
      expect(touched, name).toEqual([]);
    }
  });
});

describe('file names', () => {
  it('names the file from the label and a start time with no colons', async () => {
    const r = await rig({ label: 'bench 1' });
    const started = await begin(r);
    expect(path.basename(started.csv)).toBe('bench_1-20261101T032245Z.csv');
    expect(recordingStamp(START)).toBe('20261101T032245Z');
    await r.recorders.finishAll();
  });

  it('reduces a hostile label to characters that are legal on Windows and stay in the folder', async () => {
    const r = await rig({ label: '..\\..\\etc/passwd:*?"<>|' });
    const started = await begin(r);
    expect(path.dirname(started.csv)).toBe(dir);
    expect(path.basename(started.csv)).toMatch(/^[A-Za-z0-9_-]+-\d{8}T\d{6}Z\.csv$/);
    await r.recorders.finishAll();
  });

  it('never yields an empty stem and bounds a long one', () => {
    expect(safeFileStem('', 'session-3')).toBe('session-3');
    expect(safeFileStem('???', 'session-3')).toBe('session-3');
    expect(safeFileStem(undefined, '')).toBe('session');
    expect(safeFileStem('x'.repeat(500), 's').length).toBeLessThanOrEqual(40);
  });

  it('does not overwrite an existing file and takes the next free name', async () => {
    const r = await rig();
    await fs.mkdir(dir, { recursive: true });
    const taken = path.join(dir, `${r.id}-${recordingStamp(START)}.csv`);
    await fs.writeFile(taken, 'precious');
    const started = await begin(r);
    expect(started.csv).toBe(taken.replace('.csv', '-2.csv'));
    await r.recorders.finishAll();
    expect(await read(taken)).toBe('precious');
  });

  it('does not overwrite an earlier recording of the same session started in the same second', async () => {
    const r = await rig();
    const first = await begin(r);
    r.emit('1,2\n');
    await r.recorders.stop(r.id);
    const firstText = await read(first.csv);
    const second = await r.recorders.start(r.id, dir);
    await r.recorders.stop(r.id);
    expect(second.csv).not.toBe(first.csv);
    expect(await read(first.csv)).toBe(firstText);
    expect(await files()).toHaveLength(4);
  });
});

describe('text from the board', () => {
  const HOSTILE = [
    "=cmd|' /C calc'!A0",
    '+1+1',
    '-2+3 volts',
    '@SUM(1,2)',
    '\tindented',
    'say "hi", then, leave',
    '"quoted"',
    'a,b,c',
  ];

  it('defuses formula leaders in the csv and round-trips quotes and commas', async () => {
    const r = await rig();
    r.hub.start(r.id, { parser: 'labelled' });
    const started = await r.recorders.start(r.id, dir);
    r.emit(`${HOSTILE.join('\n')}\n`);
    await r.recorders.stop(r.id);

    const { body } = await parts(started.csv);
    for (const record of body.split('\n').filter((x) => x !== '')) {
      const cell = record.split(',')[1] ?? '';
      expect(cell).not.toMatch(/^[=+\-@\t]/);
    }
    const text = parseCsv(body).map((row) => row[1]);
    expect(text).toEqual(HOSTILE.map((line) => (/^[=+\-@\t]/.test(line) ? `'${line}` : line)));
  });

  it('keeps the original text in the report, without the csv guard', async () => {
    const r = await rig();
    r.hub.start(r.id, { parser: 'labelled' });
    await r.recorders.start(r.id, dir);
    r.emit(`${HOSTILE.join('\n')}\n`);
    await r.recorders.stop(r.id);
    expect(r.reports[0]?.lines).toEqual(HOSTILE);
  });
});

describe('how a recording ends', () => {
  const ENDS: Array<[string, (r: Rig) => Promise<unknown>]> = [
    ['telemetry_stop', (r) => r.recorders.stop(r.id)],
    ['serial_close', (r) => r.sessions.close(r.id)],
    [
      'an idle sweep',
      async (r) => {
        r.advance(20_000);
        await r.sessions.sweepIdle();
      },
    ],
    ['a disconnect', async (r) => r.backend.latest().disconnect()],
    ['closeAll', (r) => r.sessions.closeAll()],
    ['host shutdown', (r) => r.recorders.finishAll()],
  ];

  it.each(ENDS)('finishes with exactly one report on %s', async (_name, end) => {
    const r = await rig();
    const started = await begin(r);
    r.emit('1,2\nhello\n3,4\n');
    await end(r);
    await r.recorders.finishAll();
    await r.recorders.stop(r.id);

    expect(r.reports).toHaveLength(1);
    expect((await files()).filter((f) => f.endsWith('.html'))).toHaveLength(1);
    expect(r.recorders.status(r.id)?.report).toBe(started.csv.replace('.csv', '.html'));
    expect(r.reports[0]?.totalSamples).toBe(2);
  });

  it.each([
    ['serial_close', (r: Rig) => r.sessions.close(r.id), 'closed'],
    [
      'an idle sweep',
      async (r: Rig) => {
        r.advance(20_000);
        await r.sessions.sweepIdle();
      },
      'closed',
    ],
    ['a disconnect', async (r: Rig) => r.backend.latest().disconnect(), 'error'],
    ['closeAll', (r: Rig) => r.sessions.closeAll(), 'closed'],
  ] as const)('tells subscribers about %s before the hub drops them', async (_n, end, state) => {
    const r = await rig();
    r.hub.start(r.id, AB);
    const seen: TelemetryUpdate[] = [];
    r.hub.subscribe(r.id, (u) => seen.push(u));
    await end(r);
    expect(seen.some((u) => u.state === state)).toBe(true);
  });

  it('produces one report when stop races a session close', async () => {
    const r = await rig();
    await begin(r);
    r.emit('1,2\n');
    const [, stopped] = await Promise.all([r.sessions.close(r.id), r.recorders.stop(r.id)]);
    const again = await r.recorders.stop(r.id);
    expect(r.reports).toHaveLength(1);
    expect(again?.report).toBe(stopped?.report);
  });

  it('records nothing after the session has closed', async () => {
    const r = await rig();
    const started = await begin(r);
    r.emit('1,2\n');
    await r.sessions.close(r.id);
    await r.recorders.finishAll();
    expect(await rows(started.csv)).toHaveLength(1);
  });
});

describe('failures', () => {
  function failWrites(code: string) {
    const real = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await real(...args);
      (handle as { write: unknown }).write = async () => {
        throw Object.assign(new Error('no space left on device'), { code });
      };
      return handle;
    }) as typeof fs.open);
  }

  function watchRejections() {
    const seen: unknown[] = [];
    const listener = (reason: unknown) => seen.push(reason);
    process.on('unhandledRejection', listener);
    return {
      seen,
      stop: () => process.off('unhandledRejection', listener),
    };
  }

  it('ends the recording on a full disk, keeps the session open and reports it', async () => {
    const watch = watchRejections();
    const r = await rig();
    failWrites('ENOSPC');
    await begin(r);
    r.emit('1,2\n');
    await until(() => r.recorders.status(r.id)?.state === 'failed');
    r.emit('3,4\n');
    await new Promise((res) => setTimeout(res, 30));

    expect(r.sessions.list()[0]?.state).toBe('open');
    expect(r.hub.read(r.id).samples).toHaveLength(2);
    const status = r.recorders.status(r.id);
    expect(status?.error).toContain('ENOSPC');
    expect(r.recorders.warnings(r.id).join(' ')).toContain('still open');
    const done = await r.recorders.stop(r.id);
    expect(done?.report).toBeUndefined();
    expect(done?.error).toContain('ENOSPC');
    expect(r.reports).toHaveLength(0);
    watch.stop();
    expect(watch.seen).toEqual([]);
  });

  it('survives its folder being removed mid-run without recreating the csv, and the session stays open', async (ctx) => {
    const watch = watchRejections();
    const r = await rig();
    const started = await begin(r);
    r.emit('1,2\n');
    await until(async () => (await fs.stat(started.csv)).size > HEADER_BYTES);
    try {
      await fs.rm(dir, { recursive: true });
    } catch {
      // A platform that refuses to remove a folder holding an open file has nothing to test.
      ctx.skip();
    }
    r.emit('3,4\n');
    const done = await r.recorders.stop(r.id);

    expect(r.sessions.list()[0]?.state).toBe('open');
    expect(done?.error).toBeUndefined();
    await expect(fs.stat(started.csv)).rejects.toThrow();
    watch.stop();
    expect(watch.seen).toEqual([]);
  });

  it('counts records lost to a full queue and carries the count into the report', async () => {
    const r = await rig({ maxQueueBytes: 400 });
    const started = await begin(r);
    let text = '';
    for (let i = 0; i < 1000; i++) text += `${i},2\n`;
    r.emit(text);
    const done = await r.recorders.stop(r.id);

    expect(done?.dropped).toBeGreaterThan(0);
    expect(done?.rows).toBeGreaterThan(0);
    expect((done?.rows ?? 0) + (done?.dropped ?? 0)).toBe(1000);
    expect((await rows(started.csv)).length).toBe(done?.rows);
    expect(r.reports[0]?.dropped).toBe(done?.dropped);
    expect(done?.warnings.join(' ')).toContain('could not keep up');
  });

  it('refuses a second folder for a session that is recording, and a same-folder start is a no-op', async () => {
    const r = await rig();
    const first = await begin(r);
    const again = await r.recorders.start(r.id, dir);
    expect(again.csv).toBe(first.csv);
    await expect(r.recorders.start(r.id, path.join(tmp, 'other'))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(fs.stat(path.join(tmp, 'other'))).rejects.toThrow();
    expect(r.recorders.list()).toHaveLength(1);
    await r.recorders.finishAll();
  });
});

describe('a long run', () => {
  it('embeds min and max per bucket so a one-sample spike survives, within the embed limit', async () => {
    const r = await rig();
    r.hub.start(r.id, { parser: 'csv', channelNames: ['v'] });
    await r.recorders.start(r.id, dir);
    const total = REPORT_MAX_SAMPLES + 50_000;
    const spikeAt = 123_457;
    const dipAt = 201_001;
    for (let base = 0; base < total; base += 5000) {
      let text = '';
      for (let i = base; i < Math.min(base + 5000, total); i++) {
        text += `${i === spikeAt ? 9999 : i === dipAt ? -9999 : 1}\n`;
      }
      r.emit(text);
    }
    await r.recorders.stop(r.id);

    const report = r.reports[0];
    expect(report?.decimated).toBe(true);
    expect(report?.totalSamples).toBe(total);
    expect(report?.samples.length).toBeLessThanOrEqual(REPORT_MAX_SAMPLES);
    const embedded = (report?.samples ?? []).map((s) => s.values.v);
    expect(embedded).toContain(9999);
    expect(embedded).toContain(-9999);
    expect(report?.summary[0]).toMatchObject({ min: -9999, max: 9999, count: total });
    const mean = (total - 2 + 9999 - 9999) / total;
    expect(report?.summary[0]?.mean).toBeCloseTo(mean, 9);
  }, 60_000);
});

describe('a recording that failed before its session ended', () => {
  it('still finishes when the session closes, with no stop call', async () => {
    const r = await rig();
    const real = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await real(...args);
      const write = handle.write.bind(handle);
      let calls = 0;
      (handle as { write: unknown }).write = async (...rest: unknown[]) => {
        calls += 1;
        // The header goes through; the first row hits a full disk.
        if (calls > 1) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        return (write as (...a: unknown[]) => unknown)(...rest);
      };
      return handle;
    }) as typeof fs.open);
    r.hub.start(r.id);
    await r.recorders.start(r.id, dir);
    r.emit('1,2\n3,4\n5,6\n');
    await vi.waitFor(() => expect(r.recorders.status(r.id)?.state).toBe('failed'));

    await r.sessions.close(r.id);
    await vi.waitFor(() =>
      expect(r.recorders.warnings(r.id).join(' ')).toContain('No report was written'),
    );
    const held = (r.recorders as unknown as { all: Array<{ report?: unknown; done?: boolean }> })
      .all;
    expect(held[0]?.report).toBeUndefined();
    expect(held[0]?.done).toBe(true);
  });
});

describe('what a finished recording leaves behind', () => {
  it('releases its samples, since a server keeps finished recordings listed', async () => {
    const r = await rig();
    r.hub.start(r.id);
    await r.recorders.start(r.id, dir);
    r.emit('a:1\na:2\na:3\n');
    await r.recorders.stop(r.id);
    const held = (r.recorders as unknown as { all: Array<{ report?: unknown }> }).all;
    expect(held).toHaveLength(1);
    expect(held[0]?.report).toBeUndefined();
    expect(r.reports).toHaveLength(1);
  });
});

describe('a stop that arrives while the file is being created', () => {
  it('finishes the recording rather than leaving it running out of reach', async () => {
    const r = await rig();
    r.hub.start(r.id);
    const starting = r.recorders.start(r.id, dir);
    const stopped = await r.recorders.stop(r.id);
    await starting;
    expect(stopped?.state).toBe('finished');
    expect(r.recorders.active(r.id)).toBeUndefined();
    expect(r.reports).toHaveLength(1);
  });
});

describe('a recording nobody is reading', () => {
  const MINUTE = 60_000;
  // The real window, driven by an injected clock, with the sweep run by hand as the
  // timer would. Nothing here reads the session, which is the whole point.
  const IDLE = 10 * MINUTE;

  it('outlasts the idle window while the board is talking, then ends when it stops', async () => {
    const r = await rig({ idleTtlMs: IDLE });
    r.hub.start(r.id);
    await r.recorders.start(r.id, dir);
    const seen: Record<number, unknown> = {};

    for (let second = 30; second <= 15 * 60; second += 30) {
      r.advance(30_000);
      r.emit(`a:${second}\nb:${second}\n`);
      await r.sessions.sweepIdle();
      if (second % (5 * 60) === 0) {
        seen[second / 60] = [r.sessions.list()[0]?.state, r.recorders.status(r.id)?.state];
      }
    }
    expect(seen).toEqual({
      5: ['open', 'recording'],
      10: ['open', 'recording'],
      15: ['open', 'recording'],
    });

    r.advance(IDLE + MINUTE);
    await r.sessions.sweepIdle();
    await until(() => r.recorders.status(r.id)?.state === 'finished');
    expect(r.recorders.status(r.id)?.report).toBeDefined();
    expect(r.reports).toHaveLength(1);
  });

  it('still lets a silent board be swept, and writes the report', async () => {
    const r = await rig({ idleTtlMs: IDLE });
    r.hub.start(r.id);
    await r.recorders.start(r.id, dir);
    r.emit('a:1\nb:1\na:2\nb:2\n');
    await until(async () => (r.recorders.status(r.id)?.rows ?? 0) > 0);

    r.advance(IDLE + MINUTE);
    await r.sessions.sweepIdle();
    await until(() => r.recorders.status(r.id)?.state === 'finished');
    expect(r.recorders.status(r.id)?.report).toBeDefined();
    expect(r.reports).toHaveLength(1);
  });

  it('survives its session being gone when it tries to keep it open', async () => {
    const r = await rig();
    r.hub.start(r.id);
    await r.recorders.start(r.id, dir);
    r.hub.touch = () => {
      throw new Error('no such session');
    };
    r.emit('a:1\nb:1\n');
    await until(async () => (r.recorders.status(r.id)?.rows ?? 0) > 0);
    expect(r.recorders.status(r.id)?.state).toBe('recording');
    await r.recorders.stop(r.id);
  });
});
