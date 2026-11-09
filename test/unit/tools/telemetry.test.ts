/**
 * The telemetry tools as a client sees them.
 *
 * The hub and parser have their own tests; these cover the layer above: the wire
 * keys a dashboard-adjacent client depends on, a text block that stands alone for
 * a client without structured output, a read that stays inside the result cap,
 * and an export that cannot be turned into a file-overwriting primitive.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigSchema } from '../../../src/core/config/schema.js';
import type { ReportData } from '../../../src/core/dashboard/report-types.js';
import { EmbeddedError } from '../../../src/core/errors.js';
import { silentLogger } from '../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../src/core/serial/manager.js';
import type { TelemetryReadResult } from '../../../src/core/telemetry/index.js';
import {
  samplesToCsv,
  TelemetryHub,
  TelemetryRecorders,
} from '../../../src/core/telemetry/index.js';
import { createRegistrar, MAX_TOOL_NAME_LENGTH } from '../../../src/mcp/registrar.js';
import { registerSerialTools } from '../../../src/tools/serial.js';
import { registerTelemetryTools } from '../../../src/tools/telemetry.js';
import { makeDirLink } from '../../helpers/dir-link.js';
import { createFakeServer } from '../../helpers/fake-mcp-server.js';

// The page itself is tested with the renderer; here the data it is handed is what matters.
vi.mock('../../../src/core/dashboard/report.js', () => ({
  renderReport: (data: unknown) =>
    `<!doctype html><script type="application/json">${JSON.stringify(data)}</script>`,
}));

function reportData(html: string): ReportData {
  const match = /<script type="application\/json">(.*)<\/script>/s.exec(html);
  return JSON.parse(match?.[1] ?? 'null') as ReportData;
}

const PORT = '/dev/cu.usbserial-TEST';
const NAMES = ['telemetry_start', 'telemetry_read', 'telemetry_stop', 'telemetry_export'];

let tmp: string;
let root: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'telemetry-tools-')));
  root = path.join(tmp, 'root');
  await fs.mkdir(root);
});

const liveRecorders: TelemetryRecorders[] = [];

afterEach(async () => {
  // A recording left running holds an open file, which the temp folder removal would race.
  await Promise.all(liveRecorders.splice(0).map((r) => r.finishAll()));
  await fs.rm(tmp, { recursive: true, force: true });
});

function setup(overrides: Record<string, unknown> = {}, withHub = true) {
  const config = ConfigSchema.parse({ projectRoots: [root], ...overrides });
  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({
    config,
    logger: silentLogger(),
    backends: [backend],
  });
  const telemetry = new TelemetryHub({ sessions, logger: silentLogger(), capacity: 10_000 });
  const recorders = new TelemetryRecorders({
    telemetry,
    sessions,
    roots: config.projectRoots,
    logger: silentLogger(),
  });
  liveRecorders.push(recorders);
  const fake = createFakeServer();
  const reg = createRegistrar({ server: fake.server, config, logger: silentLogger() });
  registerSerialTools(
    reg,
    withHub ? { sessions, config, telemetry, recorders } : { sessions, config },
  );
  registerTelemetryTools(reg, { telemetry, config, sessions, recorders });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = fake.tools.get(name);
    if (!tool) throw new Error(`${name} was not registered`);
    return tool.call(args);
  };
  const data = <T>(result: { structuredContent?: Record<string, unknown> }): T =>
    (result.structuredContent as { data: T }).data;
  const errorCode = (result: { structuredContent?: Record<string, unknown> }): string | undefined =>
    (result.structuredContent as { error?: { code: string } } | undefined)?.error?.code;
  const text = (result: { content: Array<{ text?: string }> }): string =>
    result.content[0]?.text ?? '';

  const open = async (args: Record<string, unknown> = {}): Promise<string> => {
    const result = await call('serial_open', { port: PORT, ...args });
    return data<{ session: { sessionId: string } }>(result).session.sessionId;
  };

  return { backend, sessions, telemetry, recorders, fake, call, data, errorCode, text, open };
}

const CSV = 'temp,hum\n21.5,40\n22.0,41\n22.3,42\n20.1,43\n';

describe('registration', () => {
  it('registers the four telemetry tools with names inside the client limit', () => {
    const { fake } = setup();
    for (const name of NAMES) {
      expect(fake.tools.has(name)).toBe(true);
      expect(name.length).toBeLessThanOrEqual(MAX_TOOL_NAME_LENGTH);
      expect(name).toMatch(/^[a-z0-9_]+$/);
    }
  });

  it('treats start, read and stop as non-prompting and export as a confirmed write', () => {
    const { fake } = setup();
    const ann = (n: string) => fake.tools.get(n)?.config.annotations;
    expect(ann('telemetry_start')).toMatchObject({ readOnlyHint: false, idempotentHint: true });
    expect(ann('telemetry_start')?.destructiveHint).toBe(false);
    expect(ann('telemetry_read')?.readOnlyHint).toBe(true);
    expect(ann('telemetry_stop')).toMatchObject({ readOnlyHint: false, idempotentHint: true });
    expect(ann('telemetry_stop')?.destructiveHint).toBe(false);
    expect(ann('telemetry_export')).toMatchObject({
      destructiveHint: true,
      idempotentHint: false,
    });
  });

  it('keeps anyOf, oneOf and allOf out of every input schema root', () => {
    const { fake } = setup();
    for (const name of NAMES) {
      const schema = JSON.stringify(fake.tools.get(name)?.config.inputSchema ?? {});
      expect(schema).not.toMatch(/"(anyOf|oneOf|allOf)"/);
    }
  });

  it('says in the start description that parsing does not backfill and serial_read is unaffected', () => {
    const { fake } = setup();
    const description = fake.tools.get('telemetry_start')?.config.description ?? '';
    expect(description).toContain('does not backfill');
    expect(description).toContain('serial_read is unaffected');
  });
});

describe('telemetry_start and telemetry_read', () => {
  it('returns exactly the wire keys the contract defines', async () => {
    const { call, data, backend, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    backend.latest().emit(CSV);

    const read = data<TelemetryReadResult>(await call('telemetry_read', { sessionId }));
    const optional = new Set(['sampleRateHz', 'lines', 'capacity', 'windowStartT', 'windowEndT']);
    const required = ['sessionId', 'cursor', 'channels', 'samples', 'dropped', 'parser', 'state'];
    for (const key of required) expect(Object.keys(read)).toContain(key);
    for (const key of Object.keys(read)) {
      expect([...required, ...optional]).toContain(key);
    }
    expect(read.channels).toEqual(['temp', 'hum']);
  });

  it('carries the data in the text block for a client without structured output', async () => {
    const { call, text, backend, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    backend.latest().emit(CSV);

    const summary = text(await call('telemetry_read', { sessionId }));
    expect(summary).toContain(`Session ${sessionId}`);
    expect(summary).toMatch(/next cursor \d+/);
    expect(summary).toMatch(/temp: last \S+, min \S+, max \S+/);
    expect(summary).toContain('t,temp,hum');
    expect(summary).not.toContain('"samples"');
  });

  it('explains an empty read before any shape has been detected', async () => {
    const { call, text, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });

    const summary = text(await call('telemetry_read', { sessionId }));
    expect(summary).toContain('Nothing new.');
    expect(summary).toContain('serial_read');
  });

  it('keeps a read inside maxResultChars and pagination reaches every sample and line once', async () => {
    const { call, data, text, backend, open } = setup({ limits: { maxResultChars: 1000 } });
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    const rows: string[] = ['a,b'];
    for (let i = 0; i < 300; i++) {
      rows.push(`${i},${i * 2}`);
      if (i % 10 === 0) rows.push(`note ${i}`);
    }
    backend.latest().emit(`${rows.join('\n')}\n`);

    const values: number[] = [];
    const notes: string[] = [];
    let cursor = 0;
    for (let page = 0; page < 2000; page++) {
      const result = await call('telemetry_read', { sessionId, sinceSample: cursor });
      const read = data<TelemetryReadResult>(result);
      expect(text(result).length).toBeLessThanOrEqual(1000);
      expect(JSON.stringify([read.samples, read.lines ?? []]).length).toBeLessThanOrEqual(1000);
      if (read.cursor === cursor) break;
      for (const sample of read.samples) values.push(sample.values.a ?? Number.NaN);
      notes.push(...(read.lines ?? []));
      cursor = read.cursor;
    }
    expect(values).toEqual(Array.from({ length: 300 }, (_, i) => i));
    // The header line is kept as a log line, which is the hub's decision, not this test's.
    expect(notes.filter((n) => n.startsWith('note'))).toEqual(
      Array.from({ length: 30 }, (_, i) => `note ${i * 10}`),
    );
  });

  it('shows text-only output through log lines when no shape exists', async () => {
    const { call, text, backend, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    backend.latest().emit('booting\nready\n');

    const summary = text(await call('telemetry_read', { sessionId }));
    expect(summary).toContain('log: booting');
    expect(summary).toContain('serial_read');
  });

  it('applies a forced parser and channel names', async () => {
    const { call, data, backend, open } = setup();
    const sessionId = await open();
    const started = await call('telemetry_start', {
      sessionId,
      parser: 'csv',
      channelNames: ['left', 'right'],
    });
    expect(data<{ parser?: string; forced: boolean }>(started)).toMatchObject({
      parser: 'csv',
      forced: true,
    });
    backend.latest().emit('1,2\n3,4\n5,6\n');

    const read = data<TelemetryReadResult>(await call('telemetry_read', { sessionId }));
    expect(read.channels).toEqual(['left', 'right']);
  });

  it('reports a stopped run with its cursor, and keeps the buffer readable', async () => {
    const { call, data, text, backend, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    backend.latest().emit(CSV);

    const stopped = await call('telemetry_stop', { sessionId });
    expect(text(stopped)).toContain('stopped');
    expect(text(stopped)).toContain('temp, hum');
    expect(text(stopped)).toContain('exportable');
    const read = data<TelemetryReadResult>(await call('telemetry_read', { sessionId }));
    expect(read.samples.length).toBeGreaterThan(0);
  });

  it('returns TELEMETRY_NOT_STARTED as a readable result, not a throw', async () => {
    const { call, errorCode, text, open } = setup();
    const sessionId = await open();
    const result = await call('telemetry_read', { sessionId });
    expect(result.isError).toBe(true);
    expect(errorCode(result)).toBe('TELEMETRY_NOT_STARTED');
    expect(text(result)).toContain('TELEMETRY_NOT_STARTED');
  });

  it('returns SESSION_NOT_FOUND as a readable result for an unknown session', async () => {
    const { call, errorCode } = setup();
    const result = await call('telemetry_start', { sessionId: 'nope' });
    expect(result.isError).toBe(true);
    expect(errorCode(result)).toBe('SESSION_NOT_FOUND');
  });
});

describe('channels named after inherited properties', () => {
  it('prints an empty cell, not a function, for a `constructor` channel a sample lacks', async () => {
    const { backend, call, open, text } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId, parser: 'labelled' });
    backend.latest().emit('constructor:1\na:2\n');
    const summary = text(await call('telemetry_read', { sessionId }));
    expect(summary).not.toContain('function');
    expect(summary).toContain('constructor: last 1, min 1, max 1');
  });
});

describe('units in tool output', () => {
  const UNIT_LINES = 'temp:21.5C hum:40%\ntemp:20.1C hum:41%\ntemp:22.3C hum:42%\n';

  it('shows the unit in each channel summary line and keeps the row header plain', async () => {
    const { call, text, backend, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    backend.latest().emit(UNIT_LINES);
    const summary = text(await call('telemetry_read', { sessionId }));
    expect(summary).toContain('temp: last 22.3 C, min 20.1 C, max 22.3 C');
    expect(summary).toContain('hum: last 42 %, min 40 %, max 42 %');
    expect(summary).toContain('t,temp,hum');
  });

  it('carries units on the wire only when a unit was printed', async () => {
    const { call, data, backend, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    backend.latest().emit(UNIT_LINES);
    const read = data<TelemetryReadResult>(await call('telemetry_read', { sessionId }));
    expect(read.units).toEqual({ temp: 'C', hum: '%' });
  });

  it('puts the unit in the exported header cell', async () => {
    const { call, backend, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    backend.latest().emit(UNIT_LINES);
    const file = path.join(root, 'units.csv');
    await call('telemetry_export', { sessionId, path: file, confirm: true });
    const header = (await fs.readFile(file, 'utf8')).split('\n')[0];
    expect(header).toBe('t_ms,temp (C),hum (%)');
  });

  it('describes trailing units in the start description', () => {
    const { fake } = setup();
    const description = fake.tools.get('telemetry_start')?.config.description ?? '';
    expect(description).toContain('21.5C');
    expect(description).toContain('12.5 ms');
  });
});

describe('capacity', () => {
  it('sets it on telemetry_start and reports it with the retained window', async () => {
    const { backend, call, data, open, text } = setup();
    const sessionId = await open();
    const started = await call('telemetry_start', { sessionId, capacity: 50_000 });
    expect(text(started)).toContain('capacity 50000 records');
    backend.latest().emit(CSV);

    const result = await call('telemetry_read', { sessionId });
    const read = data<TelemetryReadResult>(result);
    expect(read.capacity).toBe(50_000);
    expect(read.windowStartT).toBeGreaterThan(0);
    expect(read.windowEndT).toBeGreaterThanOrEqual(read.windowStartT ?? 0);
    expect(text(result)).toContain('capacity 50000 records');
    expect(text(result)).toContain(new Date(read.windowEndT ?? 0).toISOString());
  });

  it('defaults to 10000 records', async () => {
    const { call, data, open } = setup();
    const sessionId = await open();
    expect(data<{ capacity: number }>(await call('telemetry_start', { sessionId })).capacity).toBe(
      10_000,
    );
  });

  it.each([0, -1, 1.5, 1_000_001])('refuses a capacity of %d', async (capacity) => {
    const { call, errorCode, open } = setup();
    const sessionId = await open();
    const result = await call('telemetry_start', { sessionId, capacity }).catch(() => undefined);
    // Rejected by the schema or by the hub; either way it is not applied.
    if (result) expect(errorCode(result) ?? 'INVALID_ARGUMENT').toBe('INVALID_ARGUMENT');
    const status = await call('telemetry_start', { sessionId });
    expect((status.structuredContent as { data?: { capacity?: number } }).data?.capacity).toBe(
      10_000,
    );
  });

  it('sets it from serial_open, from the first line', async () => {
    const { backend, call, data } = setup();
    const opened = await call('serial_open', {
      port: PORT,
      telemetry: true,
      telemetryCapacity: 2,
    });
    const sessionId = data<{ session: { sessionId: string } }>(opened).session.sessionId;
    backend.latest().emit('1,2\n3,4\n5,6\n7,8\n');
    const read = data<TelemetryReadResult>(await call('telemetry_read', { sessionId }));
    expect(read.capacity).toBe(2);
    expect(read.samples.map((s) => s.values.ch0)).toEqual([5, 7]);
  });

  it('refuses telemetryCapacity without telemetry, before opening anything', async () => {
    const { backend, call, errorCode } = setup();
    const result = await call('serial_open', { port: PORT, telemetryCapacity: 100 });
    expect(errorCode(result)).toBe('INVALID_ARGUMENT');
    expect(backend.connections).toHaveLength(0);
  });

  it('shows it in a dry run, and opens nothing', async () => {
    const { backend, call, data } = setup();
    const plan = data<{ dryRun: { telemetryCapacity?: number } }>(
      await call('serial_open', {
        port: PORT,
        telemetry: true,
        telemetryCapacity: 100,
        dryRun: true,
      }),
    );
    expect(plan.dryRun.telemetryCapacity).toBe(100);
    expect(backend.connections).toHaveLength(0);
  });
});

describe('telemetry_stop', () => {
  it('keeps the buffer readable unless asked to free it', async () => {
    const { backend, call, data, open, text } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    backend.latest().emit(CSV);
    const stopped = await call('telemetry_stop', { sessionId });
    expect(text(stopped)).toContain('stays readable');
    expect(
      data<TelemetryReadResult>(await call('telemetry_read', { sessionId })).samples,
    ).toHaveLength(4);
  });

  it('frees the buffer on release, and says what a reader lost', async () => {
    const { backend, call, data, open, text } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    backend.latest().emit(CSV);
    const cursor = data<TelemetryReadResult>(await call('telemetry_read', { sessionId })).cursor;

    const stopped = await call('telemetry_stop', { sessionId, release: true });
    expect(text(stopped)).toContain('freed');
    const read = data<TelemetryReadResult>(
      await call('telemetry_read', { sessionId, sinceSample: 0 }),
    );
    expect(read.samples).toEqual([]);
    expect(read.channels).toEqual([]);
    expect(read.dropped).toBe(cursor);
    expect(read.cursor).toBe(cursor);
    expect(read.windowStartT).toBeUndefined();
  });
});

describe('telemetry_export', () => {
  it('writes a run longer than one page, once each and in order', async () => {
    const { backend, call, data, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId, parser: 'csv', channelNames: ['n'] });
    const total = 10_000;
    const lines: string[] = [];
    for (let i = 0; i < total; i++) lines.push(i === 5000 ? 'a note\n' : `${i}\n`);
    backend.latest().emit(lines.join(''));

    const file = path.join(root, 'long.csv');
    const out = data<{ samples: number; bytes: number }>(
      await call('telemetry_export', { sessionId, path: file, confirm: true }),
    );
    const csv = await fs.readFile(file, 'utf8');
    const rows = csv.trimEnd().split('\n');
    expect(rows[0]).toBe('t_ms,n');
    expect(rows.filter((r) => r.startsWith('t_ms'))).toHaveLength(1);
    const values = rows.slice(1).map((r) => Number(r.split(',')[1]));
    const expected = Array.from({ length: total }, (_, i) => i).filter((i) => i !== 5000);
    expect(values).toEqual(expected);
    expect(out.samples).toBe(total - 1);
    expect(out.bytes).toBe(Buffer.byteLength(csv));
  });

  it('finishes the file and says so when the session goes away part way', async () => {
    const { backend, call, data, open, telemetry, text } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId, parser: 'csv', channelNames: ['n'] });
    backend.latest().emit(`${Array.from({ length: 6000 }, (_, i) => `${i}\n`).join('')}`);

    const real = telemetry.retained.bind(telemetry);
    let pages = 0;
    const retained = vi.spyOn(telemetry, 'retained').mockImplementation((...args) => {
      if (++pages === 2) {
        throw new EmbeddedError('SESSION_NOT_FOUND', 'gone');
      }
      return real(...args);
    });

    const file = path.join(root, 'cut.csv');
    const result = await call('telemetry_export', { sessionId, path: file, confirm: true });
    retained.mockRestore();

    const out = data<{ samples: number; truncated?: boolean }>(result);
    expect(out.truncated).toBe(true);
    expect(out.samples).toBe(4096);
    expect(text(result)).toContain('stops early');
    const rows = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
    expect(rows).toHaveLength(4097);
  });

  it('reports a failure that is not the session going away', async () => {
    const { backend, call, errorCode, open, telemetry } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId, parser: 'csv', channelNames: ['n'] });
    backend.latest().emit(`${Array.from({ length: 6000 }, (_, i) => `${i}\n`).join('')}`);
    const real = telemetry.retained.bind(telemetry);
    let pages = 0;
    const retained = vi.spyOn(telemetry, 'retained').mockImplementation((...args) => {
      if (++pages === 2) throw new EmbeddedError('INVALID_ARGUMENT', 'something else');
      return real(...args);
    });
    const result = await call('telemetry_export', {
      sessionId,
      path: path.join(root, 'bad.csv'),
      confirm: true,
    });
    retained.mockRestore();
    expect(errorCode(result)).toBe('INVALID_ARGUMENT');
  });

  it('carries on past a whole page of text in the middle of a run', async () => {
    const { backend, call, data, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId, parser: 'csv', channelNames: ['n'] });
    backend.latest().emit(`1\n${'note\n'.repeat(9000)}2\n`);
    const file = path.join(root, 'gap.csv');
    const out = data<{ samples: number }>(
      await call('telemetry_export', { sessionId, path: file, confirm: true }),
    );
    expect(out.samples).toBe(2);
    expect((await fs.readFile(file, 'utf8')).trimEnd().split('\n')).toHaveLength(3);
  });

  it('finds samples behind a first page of nothing but text', async () => {
    const { backend, call, data, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId, parser: 'csv', channelNames: ['n'] });
    backend.latest().emit(`${'note\n'.repeat(5000)}7\n`);
    const out = data<{ samples: number }>(
      await call('telemetry_export', {
        sessionId,
        path: path.join(root, 'late.csv'),
        confirm: true,
      }),
    );
    expect(out.samples).toBe(1);
  });

  async function withSamples() {
    const ctx = setup();
    const sessionId = await ctx.open();
    await ctx.call('telemetry_start', { sessionId });
    ctx.backend.latest().emit(CSV);
    return { ...ctx, sessionId };
  }

  it('needs confirm: true before it writes anything', async () => {
    const { call, errorCode, sessionId } = await withSamples();
    const file = path.join(root, 'out.csv');
    const result = await call('telemetry_export', { sessionId, path: file });
    expect(errorCode(result)).toBe('CONFIRMATION_REQUIRED');
    await expect(fs.stat(file)).rejects.toThrow();
  });

  it('writes the retained samples as CSV under a project root', async () => {
    const { call, data, telemetry, sessionId } = await withSamples();
    const file = path.join(root, 'nested', 'run.csv');
    const result = await call('telemetry_export', { sessionId, path: file, confirm: true });

    const out = data<{ path: string; samples: number; channels: string[]; bytes: number }>(result);
    const written = await fs.readFile(out.path, 'utf8');
    const retained = telemetry.retained(sessionId);
    expect(out.path).toBe(file);
    expect(out.channels).toEqual(['temp', 'hum']);
    expect(out.samples).toBe(retained.samples.length);
    expect(out.bytes).toBe(Buffer.byteLength(written));
    expect(written.split('\n')[0]).toContain('temp');
    expect(written).toContain('21.5');
  });

  it('refuses a path outside every project root', async () => {
    const { call, errorCode, sessionId } = await withSamples();
    const file = path.join(tmp, 'outside.csv');
    const result = await call('telemetry_export', { sessionId, path: file, confirm: true });
    expect(errorCode(result)).toBe('PATH_NOT_ALLOWED');
    await expect(fs.stat(file)).rejects.toThrow();
  });

  it('refuses a path that does not end in .csv, so a source file cannot be targeted', async () => {
    const { call, errorCode, sessionId } = await withSamples();
    const file = path.join(root, 'main.ino');
    await fs.writeFile(file, 'void setup() {}');
    const result = await call('telemetry_export', { sessionId, path: file, confirm: true });
    expect(errorCode(result)).toBe('INVALID_ARGUMENT');
    expect(await fs.readFile(file, 'utf8')).toBe('void setup() {}');
  });

  it('accepts an upper-case .CSV extension', async () => {
    const { call, errorCode, sessionId } = await withSamples();
    const result = await call('telemetry_export', {
      sessionId,
      path: path.join(root, 'UP.CSV'),
      confirm: true,
    });
    expect(errorCode(result)).toBeUndefined();
  });

  it('refuses when no project roots are configured', async () => {
    const ctx = setup({ projectRoots: [] });
    const sessionId = await ctx.open();
    await ctx.call('telemetry_start', { sessionId });
    ctx.backend.latest().emit(CSV);
    const result = await ctx.call('telemetry_export', {
      sessionId,
      path: path.join(root, 'a.csv'),
      confirm: true,
    });
    expect(ctx.errorCode(result)).toBe('NO_ALLOWED_ROOTS');
  });

  it('refuses to overwrite an existing file and leaves it unmodified', async () => {
    const { call, errorCode, sessionId } = await withSamples();
    const file = path.join(root, 'keep.csv');
    await fs.writeFile(file, 'precious');
    const result = await call('telemetry_export', { sessionId, path: file, confirm: true });
    expect(errorCode(result)).toBe('INVALID_ARGUMENT');
    expect(await fs.readFile(file, 'utf8')).toBe('precious');
  });

  it('refuses to export an empty buffer', async () => {
    const { call, errorCode, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId });
    const file = path.join(root, 'empty.csv');
    const result = await call('telemetry_export', { sessionId, path: file, confirm: true });
    expect(errorCode(result)).toBe('INVALID_ARGUMENT');
    await expect(fs.stat(file)).rejects.toThrow();
  });

  it('refuses a link inside the root that points outside it', async () => {
    const { call, errorCode, sessionId } = await withSamples();
    const outside = path.join(tmp, 'elsewhere');
    await fs.mkdir(outside);
    await makeDirLink(outside, path.join(root, 'link'));
    const result = await call('telemetry_export', {
      sessionId,
      path: path.join(root, 'link', 'out.csv'),
      confirm: true,
    });
    expect(errorCode(result)).toBe('PATH_NOT_ALLOWED');
    expect(await fs.readdir(outside)).toEqual([]);
  });
});

describe('serial_open telemetry flag', () => {
  it('captures the first line when telemetry is true', async () => {
    const { call, data, text, backend, open } = setup();
    const result = await call('serial_open', { port: PORT, telemetry: true });
    expect(text(result)).toContain('Telemetry is running');
    const sessionId = data<{ session: { sessionId: string } }>(result).session.sessionId;
    backend.latest().emit(CSV);

    const read = data<TelemetryReadResult>(await call('telemetry_read', { sessionId }));
    expect(read.channels).toEqual(['temp', 'hum']);
    expect(open).toBeDefined();
  });

  it('opens nothing on a dry run and plans telemetry', async () => {
    const { call, data, backend } = setup();
    const result = await call('serial_open', { port: PORT, telemetry: true, dryRun: true });
    expect(backend.connections).toHaveLength(0);
    expect(data<{ dryRun: { telemetry?: boolean } }>(result).dryRun.telemetry).toBe(true);
  });

  it('refuses before opening when there is no hub', async () => {
    const { call, errorCode, backend } = setup({}, false);
    const result = await call('serial_open', { port: PORT, telemetry: true });
    expect(errorCode(result)).toBe('INVALID_ARGUMENT');
    expect(backend.connections).toHaveLength(0);
  });

  it('leaves serial_open output unchanged when the flag is absent', async () => {
    const { call, data } = setup();
    const result = await call('serial_open', { port: PORT });
    expect(Object.keys(data<object>(result)).sort()).toEqual([
      'resetLikely',
      'resetReason',
      'session',
    ]);
  });

  it('leaves serial_read results unchanged while telemetry runs', async () => {
    const plain = setup();
    const withTelemetry = setup();
    const a = await plain.open();
    const b = await withTelemetry.open({ telemetry: true });
    plain.backend.latest().emit(CSV);
    withTelemetry.backend.latest().emit(CSV);

    // Each session also stamps its own open time, and two opens can fall a millisecond apart.
    const strip = (r: unknown, id: string) =>
      JSON.stringify(r)
        .replaceAll(id, 'ID')
        .replace(/"at":\d+/g, '"at":0');
    const readA = plain.data<object>(await plain.call('serial_read', { sessionId: a }));
    const readB = withTelemetry.data<object>(
      await withTelemetry.call('serial_read', { sessionId: b }),
    );
    expect(strip(readB, b)).toBe(strip(readA, a));
  });
});

describe('recording from telemetry_start', () => {
  const rec = () => path.join(root, 'runs');
  type Recording = { csv: string; report?: string; warnings: string[]; error?: string };
  type Started = { recording?: Recording; forced: boolean };

  it('runs without confirm when recordTo is absent, even under the strictest policy', async () => {
    const { call, errorCode, open } = setup({ safety: { confirm: 'always' } });
    const sessionId = await open({ confirm: true });
    expect(errorCode(await call('telemetry_start', { sessionId }))).toBeUndefined();
  });

  it('refuses recordTo without confirm and creates nothing', async () => {
    const { call, errorCode, open } = setup();
    const sessionId = await open();
    const result = await call('telemetry_start', { sessionId, recordTo: rec() });
    expect(errorCode(result)).toBe('CONFIRMATION_REQUIRED');
    await expect(fs.stat(rec())).rejects.toThrow();
  });

  it('keeps its annotations honest while offering confirm in the schema', () => {
    const { fake } = setup();
    const tool = fake.tools.get('telemetry_start');
    expect(tool?.config.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(JSON.stringify(tool?.config.inputSchema)).toContain('confirm');
    expect(tool?.config.description).toContain('credentials');
  });

  it('refuses a folder outside every project root and creates nothing', async () => {
    const { call, errorCode, open } = setup();
    const sessionId = await open();
    const outside = path.join(tmp, 'outside');
    const result = await call('telemetry_start', { sessionId, recordTo: outside, confirm: true });
    expect(errorCode(result)).toBe('PATH_NOT_ALLOWED');
    await expect(fs.stat(outside)).rejects.toThrow();
  });

  it('records, returns the csv path, and telemetry_stop returns both paths in the text', async () => {
    const { call, data, text, backend, open } = setup();
    const sessionId = await open();
    const started = await call('telemetry_start', {
      sessionId,
      recordTo: rec(),
      confirm: true,
    });
    const csv = data<Started>(started).recording?.csv ?? '';
    expect(csv.startsWith(rec())).toBe(true);
    expect(text(started)).toContain(csv);
    backend.latest().emit(CSV);

    const stopped = await call('telemetry_stop', { sessionId });
    const recording = data<{ recording?: Recording }>(stopped).recording;
    expect(recording?.csv).toBe(csv);
    expect(text(stopped)).toContain(csv);
    expect(text(stopped)).toContain(recording?.report ?? 'missing');
    expect(await fs.readFile(csv, 'utf8')).toContain('t_ms,text,temp,hum');
    expect(reportData(await fs.readFile(recording?.report ?? '', 'utf8')).totalSamples).toBe(4);
  });

  it('does not reset a parser the user forced when a recording starts on a running session', async () => {
    const { call, data, open } = setup();
    const sessionId = await open();
    await call('telemetry_start', { sessionId, parser: 'json' });
    const result = await call('telemetry_start', { sessionId, recordTo: rec(), confirm: true });
    expect(data<Started>(result)).toMatchObject({ forced: true, parser: 'json' });
  });

  it('returns the existing path for the same folder and refuses a different one', async () => {
    const { call, data, errorCode, open } = setup();
    const sessionId = await open();
    const args = { sessionId, recordTo: rec(), confirm: true };
    const first = data<Started>(await call('telemetry_start', args));
    const second = data<Started>(await call('telemetry_start', args));
    expect(second.recording?.csv).toBe(first.recording?.csv);
    const other = await call('telemetry_start', {
      ...args,
      recordTo: path.join(root, 'elsewhere'),
    });
    expect(errorCode(other)).toBe('INVALID_ARGUMENT');
    await expect(fs.stat(path.join(root, 'elsewhere'))).rejects.toThrow();
  });

  it('puts a recording failure in the next telemetry_read and in telemetry_stop', async () => {
    const { call, data, text, backend, open } = setup();
    const sessionId = await open();
    const real = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await real(...args);
      (handle as { write: unknown }).write = async () => {
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      };
      return handle;
    }) as typeof fs.open);
    await call('telemetry_start', { sessionId, recordTo: rec(), confirm: true });
    backend.latest().emit(CSV);
    await new Promise((r) => setTimeout(r, 50));

    const read = await call('telemetry_read', { sessionId });
    expect(data<{ warnings?: string[] }>(read).warnings?.join(' ')).toContain('ENOSPC');
    expect(text(read)).toContain('WARNING');
    const stopped = await call('telemetry_stop', { sessionId });
    expect(data<{ recording?: Recording }>(stopped).recording?.error).toContain('ENOSPC');
    expect(text(stopped)).toContain('WARNING');
    vi.restoreAllMocks();
  });
});

describe('serial_open recordTo', () => {
  const rec = () => path.join(root, 'runs');

  it('is invalid without telemetry: true, and opens nothing', async () => {
    const { call, errorCode, backend } = setup();
    const result = await call('serial_open', { port: PORT, recordTo: rec(), confirm: true });
    expect(errorCode(result)).toBe('INVALID_ARGUMENT');
    expect(backend.connections).toHaveLength(0);
  });

  it('needs confirm and opens nothing without it', async () => {
    const { call, errorCode, backend } = setup();
    const result = await call('serial_open', { port: PORT, telemetry: true, recordTo: rec() });
    expect(errorCode(result)).toBe('CONFIRMATION_REQUIRED');
    expect(backend.connections).toHaveLength(0);
    await expect(fs.stat(rec())).rejects.toThrow();
  });

  it('needs no confirm without recordTo', async () => {
    const { call, errorCode } = setup();
    expect(errorCode(await call('serial_open', { port: PORT, telemetry: true }))).toBeUndefined();
  });

  it('creates nothing on a dry run and reports the folder', async () => {
    const { call, data, backend } = setup();
    const result = await call('serial_open', {
      port: PORT,
      telemetry: true,
      recordTo: rec(),
      dryRun: true,
    });
    expect(backend.connections).toHaveLength(0);
    expect(data<{ dryRun: { recordTo?: string } }>(result).dryRun.recordTo).toBe(rec());
    await expect(fs.stat(rec())).rejects.toThrow();
  });

  it('records from the first line and returns the csv path', async () => {
    const { call, data, text, backend } = setup();
    const result = await call('serial_open', {
      port: PORT,
      telemetry: true,
      recordTo: rec(),
      confirm: true,
    });
    const opened = data<{ session: { sessionId: string }; recording?: { csv: string } }>(result);
    expect(text(result)).toContain(opened.recording?.csv ?? 'missing');
    backend.latest().emit(`boot banner\n${CSV}`);
    const stopped = await call('telemetry_stop', { sessionId: opened.session.sessionId });
    const csv = data<{ recording?: { csv: string } }>(stopped).recording?.csv ?? '';
    expect(await fs.readFile(csv, 'utf8')).toContain('boot banner');
  });
});

describe('telemetry_export formats', () => {
  async function withSamples() {
    const ctx = setup();
    const sessionId = await ctx.open();
    await ctx.call('telemetry_start', { sessionId });
    ctx.backend.latest().emit(`note one\n${CSV}`);
    return { ...ctx, sessionId };
  }

  it('keeps the csv byte-identical whether or not format is given', async () => {
    const { call, telemetry, sessionId } = await withSamples();
    const plain = path.join(root, 'plain.csv');
    const explicit = path.join(root, 'explicit.csv');
    await call('telemetry_export', { sessionId, path: plain, confirm: true });
    await call('telemetry_export', { sessionId, path: explicit, format: 'csv', confirm: true });
    const retained = telemetry.retained(sessionId);
    const expected = samplesToCsv(retained.samples, retained.channels, retained.units);
    expect(await fs.readFile(plain, 'utf8')).toBe(expected);
    expect(await fs.readFile(explicit, 'utf8')).toBe(expected);
  });

  it('writes a report page that embeds every retained sample, its lines and the session facts', async () => {
    const { call, data, telemetry, sessionId } = await withSamples();
    const file = path.join(root, 'run.html');
    const result = await call('telemetry_export', {
      sessionId,
      path: file,
      format: 'html',
      confirm: true,
    });
    expect(data<{ format: string }>(result).format).toBe('html');
    const html = await fs.readFile(file, 'utf8');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    const report = reportData(html);
    expect(report.samples).toHaveLength(telemetry.retained(sessionId).samples.length);
    expect(report.decimated).toBe(false);
    expect(report.lines).toContain('note one');
    expect(report.summary.map((c) => c.name)).toEqual(['temp', 'hum']);
    expect(report.facts).toMatchObject({ sessionId, port: PORT, baud: 115_200 });
  });

  it('refuses an extension that does not match the format, so no source file is a target', async () => {
    const { call, errorCode, sessionId } = await withSamples();
    const source = path.join(root, 'main.ino');
    await fs.writeFile(source, 'void setup() {}');
    for (const [format, name] of [
      ['html', 'run.csv'],
      ['csv', 'run.html'],
      ['html', 'main.ino'],
    ] as const) {
      const result = await call('telemetry_export', {
        sessionId,
        path: path.join(root, name),
        format,
        confirm: true,
      });
      expect(errorCode(result)).toBe('INVALID_ARGUMENT');
    }
    expect(await fs.readdir(root)).toEqual(['main.ino']);
  });

  it('refuses to overwrite an existing html file', async () => {
    const { call, errorCode, sessionId } = await withSamples();
    const file = path.join(root, 'keep.html');
    await fs.writeFile(file, 'precious');
    const result = await call('telemetry_export', {
      sessionId,
      path: file,
      format: 'html',
      confirm: true,
    });
    expect(errorCode(result)).toBe('INVALID_ARGUMENT');
    expect(await fs.readFile(file, 'utf8')).toBe('precious');
  });

  it('warns in the description that saved files can contain credentials', () => {
    const { fake } = setup();
    expect(fake.tools.get('telemetry_export')?.config.description).toContain('credentials');
  });
});
