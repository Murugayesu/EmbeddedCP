import { describe, expect, it } from 'vitest';
import { CHART_CLIENT } from '../../../../src/core/dashboard/chart-client.js';
import { CHART_LIB } from '../../../../src/core/dashboard/page.js';
import { renderReport } from '../../../../src/core/dashboard/report.js';
import type { ReportData } from '../../../../src/core/dashboard/report-types.js';

const BLOCK = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/;

function fixture(overrides: Partial<ReportData> = {}): ReportData {
  const samples = Array.from({ length: 50 }, (_, i) => ({
    t: 1_700_000_000_000 + i * 100,
    values: { temp: 21 + i / 10, pressure: i === 7 ? null : 101_325 + i },
  }));
  return {
    facts: {
      sessionId: 'session-1',
      label: 'bench run',
      port: '/dev/cu.usbserial-TEST',
      baud: 115_200,
      parser: 'labelled',
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_004_900,
    },
    channels: ['temp', 'pressure'],
    units: { temp: '°C', pressure: 'Pa' },
    samples,
    lines: ['boot ok', 'WARN sensor retry 1'],
    summary: [
      { name: 'temp', unit: '°C', min: 21, max: 25.9, mean: 23.45, last: 25.9, count: 50 },
      {
        name: 'pressure',
        unit: 'Pa',
        min: 101_325,
        max: 101_374,
        mean: 101_350,
        last: 101_374,
        count: 49,
      },
    ],
    dropped: 0,
    totalSamples: samples.length,
    decimated: false,
    linesOmitted: 0,
    ...overrides,
  };
}

function blockOf(html: string): string {
  const match = BLOCK.exec(html);
  if (!match?.[1]) throw new Error('no data block');
  return match[1];
}

function withoutBlock(html: string): string {
  return html.replace(BLOCK, '');
}

function bannersOf(html: string): string {
  return /<div class="banners">([\s\S]*?)<\/div>\n<section class="controls"/.exec(html)?.[1] ?? '';
}

function clientOf(html: string): string {
  const match = /<script nonce="[^"]*">([\s\S]*)<\/script>/.exec(html);
  if (!match?.[1]) throw new Error('no client script');
  return match[1];
}

function styleOf(html: string): string {
  const match = /<style nonce="[^"]*">([\s\S]*)<\/style>/.exec(html);
  if (!match?.[1]) throw new Error('no style');
  return match[1];
}

function hostileChannels(): ReportData {
  const HOSTILE = [
    '</script><script>alert(1)</script>',
    '<!--',
    '<img src=x onerror=alert(1)>',
    'split\u2028line\u2029here',
  ];
  const proto = '__proto__';
  const channels = [...HOSTILE, proto];
  const values = JSON.parse(`{"${proto}":7}`) as Record<string, number | null>;
  const units = JSON.parse(`{"${proto}":"</script>"}`) as Record<string, string>;
  for (const name of HOSTILE) {
    values[name] = 1;
    units[name] = name;
  }
  return {
    facts: {
      sessionId: HOSTILE[0] ?? '',
      label: HOSTILE[1] ?? '',
      port: HOSTILE[2] ?? '',
      baud: 9600,
      parser: 'json',
      startedAt: 1,
      endedAt: 2,
    },
    channels,
    units,
    samples: [{ t: 1, values }],
    lines: HOSTILE,
    summary: channels.map((name) => ({
      name,
      unit: units[name] ?? '',
      min: 1,
      max: 1,
      mean: 1,
      last: 1,
      count: 1,
    })),
    dropped: 2,
    totalSamples: 1,
    decimated: true,
    linesOmitted: 3,
  };
}

describe('the embedded data', () => {
  it('round-trips deep-equal to the input, with every sample present', () => {
    const data = fixture();
    const parsed = JSON.parse(blockOf(renderReport(data))) as ReportData;
    expect(parsed).toEqual(data);
    expect(parsed.samples).toHaveLength(data.samples.length);
  });

  it('round-trips hostile text exactly, because the file keeps the original strings', () => {
    const data = hostileChannels();
    expect(JSON.parse(blockOf(renderReport(data)))).toEqual(data);
  });

  it('keeps raw noise in the block, because cleaning a line is display only', () => {
    const line = `\u0000\u0001${'\uFFFD'.repeat(9)}\u001b[31mred\u001b[0m`;
    const parsed = JSON.parse(blockOf(renderReport(fixture({ lines: [line] })))) as ReportData;
    expect(parsed.lines).toEqual([line]);
  });

  it('is read with JSON.parse from textContent, not from script text', () => {
    expect(clientOf(renderReport(fixture()))).toContain(
      "JSON.parse(byId('report-data').textContent)",
    );
  });
});

describe('the file on its own', () => {
  const html = renderReport(fixture());
  const outside = withoutBlock(html);

  it('names no external URL anywhere', () => {
    expect(html).not.toMatch(/https?:|ftp:/i);
    expect(html).not.toMatch(/\/\/[a-z0-9.-]+\.[a-z]/i);
    expect(outside).not.toMatch(/(^|[^:'"\s])\/\/[a-z0-9]/i);
  });

  it('references nothing by src, and no url() in its style', () => {
    expect(outside).not.toMatch(/\bsrc\s*=/i);
    expect(styleOf(html)).not.toMatch(/url\(/i);
    expect(outside).not.toMatch(/@import|@font-face/i);
  });

  it('has no way to reach the network', () => {
    expect(html).not.toMatch(/\bfetch\(|EventSource|XMLHttpRequest|WebSocket|sendBeacon/);
  });

  it('carries no live controls', () => {
    expect(outside).not.toContain('id="pause"');
    expect(outside).not.toContain('id="chip"');
  });

  it('holds no absolute host path beyond what the data itself says', () => {
    const safe = renderReport(fixture({ facts: { sessionId: 's', parser: 'csv' } }));
    expect(safe).not.toMatch(/\/Users\/|\/home\/|[A-Z]:\\\\/);
  });

  it('declares inline CSS and JS with a nonce and nothing else', () => {
    expect(outside.match(/<style\b/g)).toHaveLength(1);
    expect(outside.match(/<script\b/g)).toHaveLength(1);
    expect(outside).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
    expect(outside).not.toMatch(/\sstyle\s*=\s*["']/i);
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it('has light and dark tokens, for the OS setting and for the data-theme stamp', () => {
    const style = styleOf(html);
    expect(style).toContain('--surface: #fcfcfb;');
    expect(style).toContain('--surface: #1a1a19;');
    expect(style).toContain('@media (prefers-color-scheme: dark)');
    expect(style).toContain(':root[data-theme="dark"]');
  });

  it('has CHART_LIB and client code that parse as JavaScript', () => {
    expect(() => new Function(CHART_LIB)).not.toThrow();
    expect(() => new Function(clientOf(html))).not.toThrow();
  });

  it('embeds the shared chart unchanged, so a chart fix cannot miss the report', () => {
    expect(html).toContain(CHART_LIB);
    expect(html).toContain(CHART_CLIENT);
  });

  it('cannot end or confuse its own elements', () => {
    const script = clientOf(html);
    expect(script).not.toMatch(/<\/script/i);
    expect(script).not.toContain('<!--');
    expect(styleOf(html)).not.toMatch(/<\/style/i);
  });

  it('labels the log so nobody takes it for the full serial output', () => {
    expect(outside).toContain('Log (non-numeric lines)');
  });

  it('cleans a log line for display, after stripping ANSI', () => {
    expect(clientOf(html)).toContain('cleanLine(stripAnsi(line))');
  });

  it('defaults to the whole run and offers the split toggle', () => {
    expect(outside).toContain('data-window="0" aria-pressed="true"');
    expect(outside).toContain('data-window="10000" aria-pressed="false"');
    expect(outside).toContain('id="split" aria-pressed="false"');
  });
});

describe('the policy', () => {
  const html = renderReport(fixture());

  it('is the first element in head, before any data', () => {
    const head = html.slice(html.indexOf('<head>') + '<head>'.length).trimStart();
    expect(head.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('report-data'));
  });

  it('forbids everything it does not need, connections above all', () => {
    const policy = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain('img-src data:');
    expect(policy).toContain("base-uri 'none'");
    expect(policy).toContain("form-action 'none'");
    expect(policy).not.toContain('connect-src');
    expect(policy).not.toContain('unsafe');
  });

  it('uses one nonce for script and style, fresh on every render', () => {
    const nonce = /script-src 'nonce-([^']+)'/.exec(html)?.[1] ?? '';
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(html).toContain(`style-src 'nonce-${nonce}'`);
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(renderReport(fixture())).not.toContain(nonce);
  });

  it('sends no referrer', () => {
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
  });
});

describe('hostile text', () => {
  const html = renderReport(hostileChannels());
  const outside = withoutBlock(html);

  it('cannot end the data block', () => {
    const block = blockOf(html);
    expect(block).not.toContain('<');
    expect(block).not.toContain('>');
    expect(block).not.toContain('&');
    expect(block).not.toContain('\u2028');
    expect(block).not.toContain('\u2029');
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    expect(html.match(/<script\b/g)).toHaveLength(2);
  });

  it('appears nowhere outside the block', () => {
    for (const text of ['alert(1)', 'onerror', '<img', 'split\u2028line', '__proto__']) {
      expect(outside).not.toContain(text);
    }
    expect(outside).not.toMatch(/<!--/);
  });

  it('leaves the document title fixed in the markup, for the client to fill', () => {
    expect(outside).toContain('<title>Telemetry report</title>');
  });

  it('keeps a __proto__ channel as an own key in the data', () => {
    const parsed = JSON.parse(blockOf(html)) as ReportData;
    expect(Object.keys(parsed.units)).toContain('__proto__');
    expect(Object.keys(parsed.samples[0]?.values ?? {})).toContain('__proto__');
  });

  it('never looks a channel up on a plain object', () => {
    const client = clientOf(html);
    expect(client).not.toMatch(/data\.units\[/);
    expect(client).toContain('Object.keys(map)');
  });
});

describe('banners', () => {
  const none = renderReport(fixture());

  it('stay away when nothing applies', () => {
    expect(withoutBlock(none)).not.toContain('class="banner"');
  });

  it('say how many records were lost, with an icon and a status', () => {
    const html = withoutBlock(renderReport(fixture({ dropped: 1234 })));
    expect(html).toContain('1,234 records were lost before they could be saved.');
    expect(html).toContain('data-status="critical"');
    expect(html).toContain('<use href="#icon-critical">');
    expect(html).toContain('<strong>Data lost.</strong>');
  });

  it('get a single lost record right', () => {
    const html = withoutBlock(renderReport(fixture({ dropped: 1 })));
    expect(html).toContain('1 record was lost before it could be saved.');
  });

  it('say the points are reduced, for how long a run, and that the CSV is complete', () => {
    const html = bannersOf(renderReport(fixture({ decimated: true, totalSamples: 1_500_000 })));
    expect(html).toContain('reduced points for a run of 1,500,000 samples');
    expect(html).toContain('summary table covers every sample');
    // An export of the buffer has no CSV beside it, so the file must not promise one.
    expect(html).not.toContain('CSV saved with this run');
    expect(html).not.toContain('records were lost');
    expect(html).not.toContain('left out');
  });

  it('say how many older lines are left out', () => {
    const html = withoutBlock(renderReport(fixture({ linesOmitted: 20_001 })));
    expect(html).toContain('20,001 older lines are left out of this report.');
  });

  it('stand above the chart', () => {
    const html = withoutBlock(renderReport(fixture({ dropped: 5 })));
    expect(html.indexOf('class="banner"')).toBeLessThan(html.indexOf('id="chart"'));
  });

  it('do not carry device text', () => {
    const html = withoutBlock(renderReport(hostileChannels()));
    expect(html.match(/class="banner"/g)).toHaveLength(3);
    expect(html).not.toContain('alert(1)');
  });
});

describe('the CSV button', () => {
  it('is offered when the file holds the raw run', () => {
    expect(renderReport(fixture())).toContain('id="csv"');
  });

  it('is left out when the points are synthetic, so reduced points cannot pass as raw', () => {
    const html = withoutBlock(renderReport(fixture({ decimated: true })));
    expect(html).not.toContain('id="csv"');
    expect(html).not.toContain('Download CSV');
  });
});

describe('unknown facts', () => {
  it('render without a port, baud or times, as a swept session has none', () => {
    const html = renderReport(fixture({ facts: { sessionId: 's', parser: 'csv' } }));
    const parsed = JSON.parse(blockOf(html)) as ReportData;
    expect(parsed.facts).toEqual({ sessionId: 's', parser: 'csv' });
    expect(clientOf(html)).toContain("var UNKNOWN = 'unknown'");
  });

  it('render an empty run without a sample', () => {
    const html = renderReport(fixture({ samples: [], channels: [], summary: [], lines: [] }));
    expect(() => new Function(clientOf(html))).not.toThrow();
    expect(blockOf(html)).toContain('"samples":[]');
  });
});
