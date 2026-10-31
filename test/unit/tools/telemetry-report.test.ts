/**
 * Board bytes all the way to a saved file, with nothing mocked but the port.
 *
 * The tool tests replace the renderer so they can read what it was given, and the
 * report tests hand it fixtures, so neither shows the two sides agree. Here real
 * lines pass through the session manager, the hub and the tools, and what is
 * checked is the file a person would open.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../src/core/config/schema.js';
import type { ReportData } from '../../../src/core/dashboard/report-types.js';
import { silentLogger } from '../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../src/core/serial/manager.js';
import { TelemetryHub, TelemetryRecorders } from '../../../src/core/telemetry/index.js';
import { createRegistrar } from '../../../src/mcp/registrar.js';
import { registerTelemetryTools } from '../../../src/tools/telemetry.js';
import { parseCsv } from '../../helpers/csv-parse.js';
import { createFakeServer } from '../../helpers/fake-mcp-server.js';

let root: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'telemetry-report-')));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function rig() {
  const logger = silentLogger();
  const config = ConfigSchema.parse({ projectRoots: [root] });
  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({ config, logger, backends: [backend] });
  const hub = new TelemetryHub({ sessions, logger });
  const recorders = new TelemetryRecorders({
    telemetry: hub,
    sessions,
    roots: [root],
    logger,
  });
  const fake = createFakeServer();
  registerTelemetryTools(createRegistrar({ server: fake.server, config, logger }), {
    telemetry: hub,
    config,
    sessions,
    recorders,
  });
  const { sessionId } = await sessions.open('/dev/cu.usbserial-TEST', {
    baud: 115_200,
    label: 'bench',
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = fake.tools.get(name);
    if (!tool) throw new Error(`${name} was not registered`);
    const result = await tool.call(args);
    return (result.structuredContent as { data: Record<string, unknown> }).data;
  };
  const text = async (name: string, args: Record<string, unknown>) => {
    const tool = fake.tools.get(name);
    if (!tool) throw new Error(`${name} was not registered`);
    const result = await tool.call(args);
    return {
      data: (result.structuredContent as { data: Record<string, unknown> }).data,
      text: result.content[0]?.text ?? '',
    };
  };
  const refusal = async (name: string, args: Record<string, unknown>) => {
    const result = await fake.tools.get(name)?.call(args);
    return (result?.structuredContent as { error?: { code: string } } | undefined)?.error?.code;
  };
  return {
    sessionId,
    hub,
    call,
    text,
    refusal,
    finish: async () => {
      await sessions.closeAll();
      await recorders.finishAll();
    },
    emit: (text: string) => backend.connections.at(-1)?.emit(text),
  };
}

/** Reads the data block as the page does, so a broken escape fails here too. */
function embedded(html: string): ReportData {
  const match = /<script type="application\/json" id="report-data"[^>]*>(.*?)<\/script>/s.exec(
    html,
  );
  if (!match?.[1]) throw new Error('the report has no data block');
  return JSON.parse(match[1]) as ReportData;
}

function externalUrls(html: string): string[] {
  return html.match(/(?:https?|ftp):\/\/[^\s"'<>)]+|(?:src|href)=["']\/\/[^"']+/gi) ?? [];
}

const LINES = [
  'booting </script><script>alert(1)</script>',
  'temp:21.5C,hum:40',
  'temp:21.6C,hum:41',
  'temp:nan,hum:42',
  'temp:21.8C,hum:43',
  'WARN <!-- sensor retry',
  'temp:21.9C,hum:44',
];

describe('telemetry_export to html', () => {
  it('writes a file that parses, embeds every sample and has no external URL', async () => {
    const r = await rig();
    await r.call('telemetry_start', { sessionId: r.sessionId });
    r.emit(`${LINES.join('\n')}\n`);
    const target = path.join(root, 'run.html');
    const data = await r.call('telemetry_export', {
      sessionId: r.sessionId,
      path: target,
      format: 'html',
      confirm: true,
    });
    const samples = await r.call('telemetry_read', { sessionId: r.sessionId });
    const html = await fs.readFile(target, 'utf8');
    const report = embedded(html);

    expect(data.format).toBe('html');
    expect(report.samples).toEqual(samples.samples);
    expect(report.samples.length).toBeGreaterThanOrEqual(4);
    expect(report.decimated).toBe(false);
    expect(report.facts).toMatchObject({
      port: '/dev/cu.usbserial-TEST',
      baud: 115_200,
      label: 'bench',
      parser: 'labelled',
    });
    expect(report.units.temp).toBe('C');
    expect(report.summary.find((c) => c.name === 'hum')?.max).toBe(44);
    expect(externalUrls(html)).toEqual([]);
    await r.finish();
  });

  it('keeps hostile board text inside the data block', async () => {
    const r = await rig();
    await r.call('telemetry_start', { sessionId: r.sessionId, parser: 'labelled' });
    r.emit(`temp:1\ntemp:2\n${LINES[0]}\n`);
    const target = path.join(root, 'hostile.html');
    await r.call('telemetry_export', {
      sessionId: r.sessionId,
      path: target,
      format: 'html',
      confirm: true,
    });
    const html = await fs.readFile(target, 'utf8');

    expect(html).not.toContain('<script>alert(1)');
    expect(embedded(html).lines).toContain(LINES[0]);
    await r.finish();
  });
});

describe('telemetry_export across its pages', () => {
  it('embeds every sample of a buffer larger than one page', async () => {
    const r = await rig();
    await r.call('telemetry_start', { sessionId: r.sessionId });
    const total = 6000;
    r.emit(Array.from({ length: total }, (_, i) => `${i},${i * 2}\n`).join(''));
    const expected = r.hub.read(r.sessionId).samples;
    const target = path.join(root, 'long.html');
    const data = await r.call('telemetry_export', {
      sessionId: r.sessionId,
      path: target,
      format: 'html',
      confirm: true,
    });

    expect(expected.length).toBeGreaterThan(4096);
    expect(data.samples).toBe(expected.length);
    expect(embedded(await fs.readFile(target, 'utf8')).samples).toEqual(expected);
    await r.finish();
  });
});

describe('what an export of a wrapped buffer says it lost', () => {
  const CAPACITY = 50;
  const TOTAL = 300;

  async function wrapped() {
    const r = await rig();
    await r.call('telemetry_start', {
      sessionId: r.sessionId,
      capacity: CAPACITY,
      channelNames: ['a', 'b'],
      parser: 'csv',
    });
    r.emit(Array.from({ length: TOTAL }, (_, i) => `${i},${i * 2}\n`).join(''));
    return r;
  }

  const save = (r: Awaited<ReturnType<typeof rig>>, name: string, extra = {}) =>
    r.text('telemetry_export', {
      sessionId: r.sessionId,
      path: path.join(root, name),
      format: name.endsWith('.html') ? 'html' : 'csv',
      confirm: true,
      ...extra,
    });

  it('reports the whole session in a plain html export, with the banner', async () => {
    const r = await wrapped();
    const { data, text } = await save(r, 'plain.html');
    const html = await fs.readFile(path.join(root, 'plain.html'), 'utf8');

    expect(data).toMatchObject({ dropped: TOTAL - CAPACITY, droppedFrom: 'session', samples: 50 });
    expect(embedded(html).dropped).toBe(TOTAL - CAPACITY);
    expect(html).toContain('Data lost');
    expect(html).toContain('250 records were lost');
    expect(text).toContain('250 record(s) of this session had been overwritten');
    await r.finish();
  });

  it('reports the whole session in a plain csv export', async () => {
    const r = await wrapped();
    const { data, text } = await save(r, 'plain.csv');

    expect(data).toMatchObject({ dropped: TOTAL - CAPACITY, droppedFrom: 'session', samples: 50 });
    expect(text).toContain('250 record(s) of this session had been overwritten');
    await r.finish();
  });

  it('reports only what follows the cursor when one is given', async () => {
    const r = await wrapped();
    const { data, text } = await save(r, 'from-100.csv', { sinceSample: 100 });

    expect(data).toMatchObject({ dropped: 150, droppedFrom: 'cursor' });
    expect(text).toContain('150 record(s) after sinceSample had been overwritten');
    await r.finish();
  });

  it('reports nothing for a cursor inside the buffer, whatever went before it', async () => {
    const r = await wrapped();
    const { data, text } = await save(r, 'recent.html', { sinceSample: 280 });
    const html = await fs.readFile(path.join(root, 'recent.html'), 'utf8');

    expect(data).toMatchObject({ dropped: 0, droppedFrom: 'cursor', samples: 20 });
    expect(embedded(html).dropped).toBe(0);
    expect(html).not.toContain('<strong>Data lost');
    expect(text).not.toContain('overwritten');
    await r.finish();
  });

  it('says nothing was lost when nothing was', async () => {
    const r = await rig();
    await r.call('telemetry_start', { sessionId: r.sessionId, parser: 'csv' });
    r.emit('1,2\n3,4\n5,6\n');
    const { data, text } = await save(r, 'whole.html');

    expect(data).toMatchObject({ dropped: 0, droppedFrom: 'session' });
    expect(text).not.toContain('overwritten');
    await r.finish();
  });
});

describe('paths the client cannot see the base of', () => {
  it('refuses a relative recordTo and creates nothing', async () => {
    const r = await rig();
    const code = await r.refusal('telemetry_start', {
      sessionId: r.sessionId,
      recordTo: 'runs',
      confirm: true,
    });

    expect(code).toBe('INVALID_ARGUMENT');
    expect(await fs.readdir(root)).toEqual([]);
    await r.finish();
  });

  it('refuses a relative export path in either format', async () => {
    const r = await rig();
    await r.call('telemetry_start', { sessionId: r.sessionId });
    r.emit('1,2\n3,4\n5,6\n');
    for (const [file, format] of [
      ['out.csv', 'csv'],
      ['out.html', 'html'],
    ]) {
      const code = await r.refusal('telemetry_export', {
        sessionId: r.sessionId,
        path: file,
        format,
        confirm: true,
      });
      expect(code).toBe('INVALID_ARGUMENT');
    }
    await r.finish();
  });
});

describe('a recording', () => {
  it('leaves a report that agrees with its CSV row for row', async () => {
    const r = await rig();
    const started = await r.call('telemetry_start', {
      sessionId: r.sessionId,
      recordTo: path.join(root, 'runs'),
      confirm: true,
    });
    expect(started.recording).toBeDefined();
    r.emit(`${LINES.join('\n')}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = await r.call('telemetry_stop', { sessionId: r.sessionId });
    const { csv, report: reportPath } = stopped.recording as { csv: string; report: string };

    const rows = parseCsv(await fs.readFile(csv, 'utf8'));
    const html = await fs.readFile(reportPath, 'utf8');
    const report = embedded(html);
    const header = rows[0] ?? [];
    const sampleRows = rows.slice(1).filter((row) => row[1] === '');

    expect(header.slice(0, 2)).toEqual(['t_ms', 'text']);
    expect(report.samples).toHaveLength(sampleRows.length);
    const temp = header.findIndex((cell) => cell.startsWith('temp'));
    expect(report.samples.map((s) => s.values.temp ?? null)).toEqual(
      sampleRows.map((row) => (row[temp] ? Number(row[temp]) : null)),
    );
    // The report keeps the gap the CSV can only show as an empty cell.
    expect(report.samples.some((s) => s.values.temp === null)).toBe(true);
    expect(path.dirname(reportPath)).toBe(path.dirname(csv));
    expect(externalUrls(html)).toEqual([]);
    await r.finish();
  });
});
