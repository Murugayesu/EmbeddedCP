/**
 * A saved telemetry report: one self-contained HTML file, the same chart over
 * embedded data, plus the session's facts, a summary table and the log.
 *
 * A saved file gets no server headers and can be opened anywhere, and almost all
 * of it is device or user text. So its policy travels in a meta tag that precedes
 * anything a device controls, and has no `connect-src`, so the file cannot phone
 * home. Every device string lives in one JSON block, escaped so that no sequence
 * can end the element, and the client writes it out through textContent. The HTML
 * around that block only ever holds this module's own text and numbers.
 *
 * The chart is shared with the live page: see `./chart-client.ts`.
 */

import { randomBytes } from 'node:crypto';
import { CHART_CLIENT } from './chart-client.js';
import { CHART_LIB } from './chart-lib.js';
import { CHART_MARKUP, CHART_STYLE, SPLIT_BUTTON, windowSelector } from './chart-view.js';
import type { ReportData } from './report-types.js';

/** The static layer. Runs after `CHART_LIB` and `CHART_CLIENT` in the same script. */
const REPORT_CLIENT = String.raw`
(function () {
  'use strict';

  var UNKNOWN = 'unknown';
  var EMPTY_TEXT = 'No numeric data in this report';

  function byId(id) {
    return document.getElementById(id);
  }

  var data = JSON.parse(byId('report-data').textContent);
  var facts = data.facts;

  var chart = createChart({
    sessionId: facts.sessionId,
    maxRows: 0,
    emptyText: EMPTY_TEXT,
    message: function () {
      return data.samples.length ? null : EMPTY_TEXT;
    },
    isLive: function () {
      return false;
    },
    onDrawn: function () {}
  });

  function addFact(term, detail) {
    var row = document.createElement('div');
    var name = document.createElement('dt');
    var value = document.createElement('dd');
    name.textContent = term;
    value.textContent = detail;
    row.appendChild(name);
    row.appendChild(value);
    byId('facts').appendChild(row);
  }

  function timeOf(ms) {
    return (typeof ms === 'number' && formatLocalTime(ms)) || UNKNOWN;
  }

  function durationOf(start, end) {
    if (typeof start !== 'number' || typeof end !== 'number') return UNKNOWN;
    return formatDuration(end - start) || UNKNOWN;
  }

  function addCell(row, tag, text) {
    var cell = document.createElement(tag);
    cell.textContent = text;
    row.appendChild(cell);
    return cell;
  }

  function fillSummary() {
    byId('summary-panel').hidden = !data.summary.length;
    data.summary.forEach(function (channel) {
      var row = document.createElement('tr');
      addCell(row, 'th', channel.name).scope = 'row';
      addCell(row, 'td', channel.unit || NO_VALUE);
      [channel.min, channel.max, channel.mean, channel.last, channel.count].forEach(function (value) {
        addCell(row, 'td', formatValue(value)).className = 'number';
      });
      byId('summary').appendChild(row);
    });
  }

  document.title = 'Telemetry report ' + facts.sessionId;
  addFact('Session', facts.sessionId);
  if (facts.label) addFact('Label', facts.label);
  addFact('Port', facts.port || UNKNOWN);
  addFact('Baud', typeof facts.baud === 'number' ? String(facts.baud) : UNKNOWN);
  addFact('Parser', facts.parser);
  addFact('Start', timeOf(facts.startedAt));
  addFact('End', timeOf(facts.endedAt));
  addFact('Duration', durationOf(facts.startedAt, facts.endedAt));

  data.channels.forEach(function (name) {
    chart.addChannel(name);
  });
  chart.setUnits(data.units);
  chart.addSamples(data.samples);
  byId('held').textContent = data.decimated
    ? formatValue(data.samples.length) + ' points of ' + formatValue(data.totalSamples) + ' samples'
    : formatValue(data.samples.length) + ' samples';

  fillSummary();
  // One text node, because a report can hold twenty thousand lines and nothing
  // here ever needs to remove one.
  byId('log').textContent = data.lines
    .map(function (line) {
      return cleanLine(stripAnsi(line));
    })
    .join('\n');
})();
`;

const REPORT_STYLE = `
body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 1280px;
  margin: 0 auto;
}
.report-head { display: flex; flex-direction: column; gap: 8px; }
.facts {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 8px 16px;
  margin: 0;
}
.facts div { min-width: 0; }
.facts dt { color: var(--secondary); font-size: 12px; }
.facts dd { margin: 0; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.banners { display: flex; flex-direction: column; gap: 8px; }
.banners:empty { display: none; }
.banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
}
.banner svg { flex: none; width: 14px; height: 14px; margin-top: 2px; fill: currentColor; }
.banner[data-status="critical"] svg { color: var(--critical); }
.banner[data-status="warning"] svg { color: var(--warning); }
.banner strong { font-weight: 600; }
.chart-panel { flex: none; }
.plot { height: 420px; }
.plot[data-panels="3"] { height: 520px; }
.plot[data-panels="4"] { height: 620px; }
.summary-panel { padding: 10px 12px; }
.summary-panel, .log-panel { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; }
.summary-panel h2 { margin-bottom: 6px; }
.table-scroll { overflow-x: auto; }
.table-scroll:focus-visible { outline: 2px solid var(--secondary); outline-offset: 2px; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { padding: 4px 8px; border-bottom: 1px solid var(--grid); text-align: left; white-space: nowrap; }
tbody tr:last-child th, tbody tr:last-child td { border-bottom: 0; }
thead th { color: var(--secondary); font-weight: 600; }
tbody th { font-weight: 400; max-width: 280px; overflow: hidden; text-overflow: ellipsis; }
.number { text-align: right; }
.log-panel { flex: none; }
.log { flex: none; max-height: 320px; }
.log:empty::before { content: "No non-numeric lines"; color: var(--muted); }
`;

const ICONS = `<svg class="sprite" aria-hidden="true">
<symbol id="icon-critical" viewBox="0 0 12 12"><path d="M6 .5 11.5 11H.5zM5.3 4.5v3.3h1.4V4.5zm0 4.1v1.3h1.4V8.6z" fill-rule="evenodd"/></symbol>
<symbol id="icon-warning" viewBox="0 0 12 12"><path d="M6 .5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM5.3 3h1.4v4H5.3zm0 4.8h1.4v1.4H5.3z" fill-rule="evenodd"/></symbol>
</svg>`;

/** A count in the file's own words, never the viewer's or the host's locale. */
function count(value: number): string {
  return value.toLocaleString('en-US');
}

function banner(status: 'critical' | 'warning', label: string, text: string): string {
  return `<div class="banner" data-status="${status}">
<svg aria-hidden="true"><use href="#icon-${status}"></use></svg>
<div><strong>${label}.</strong> ${text}</div>
</div>`;
}

/** Only ever counts and fixed wording, so nothing here needs escaping. */
function banners(data: ReportData): string {
  const shown: string[] = [];
  if (data.dropped > 0) {
    const text =
      data.dropped === 1
        ? '1 record was lost before it could be saved.'
        : `${count(data.dropped)} records were lost before they could be saved.`;
    shown.push(banner('critical', 'Data lost', text));
  }
  if (data.decimated) {
    const text = `The chart shows reduced points for a run of ${count(data.totalSamples)} samples, not raw readings. The summary table covers every sample.`;
    shown.push(banner('warning', 'Reduced points', text));
  }
  if (data.linesOmitted > 0) {
    const text =
      data.linesOmitted === 1
        ? '1 older line is left out of this report.'
        : `${count(data.linesOmitted)} older lines are left out of this report.`;
    shown.push(banner('warning', 'Lines left out', text));
  }
  return shown.join('\n');
}

const JSON_ESCAPES = /[<>&\u2028\u2029]/g;

/**
 * JSON that stays inert inside a script element. All five characters only occur
 * inside JSON strings, where the \u form means the same thing to `JSON.parse`, and
 * without `<` the text cannot spell `</script>` or `<!--`.
 */
function embedJson(value: unknown): string {
  return JSON.stringify(value).replace(
    JSON_ESCAPES,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export function renderReport(data: ReportData): string {
  // Hex, not base64: a nonce is the one random thing in the file, and base64 can
  // spell `//`, which a scan for protocol-relative URLs must be able to trust.
  const nonce = randomBytes(16).toString('hex');
  const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none'`;
  // A report of reduced points has no raw run to give, so it offers no download.
  const csvButton = data.decimated
    ? ''
    : '<button type="button" id="csv" disabled>Download CSV</button>';
  return `<!doctype html>
<html lang="en">
<head>
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Telemetry report</title>
<link rel="icon" href="data:,">
<style nonce="${nonce}">${CHART_STYLE}${REPORT_STYLE}</style>
</head>
<body>
${ICONS}
<header class="report-head">
<h1>Telemetry report</h1>
<dl class="facts" id="facts"></dl>
</header>
<div class="banners">${banners(data)}</div>
<section class="controls" aria-label="Chart controls">
${windowSelector(0)}
${SPLIT_BUTTON}
${csvButton}
<span class="stat" id="held"></span>
</section>
${CHART_MARKUP}
<section class="summary-panel" id="summary-panel" aria-label="Channel summary">
<h2>Channel summary</h2>
<div class="table-scroll" role="region" aria-label="Channel summary table" tabindex="0">
<table>
<thead><tr><th scope="col">Channel</th><th scope="col">Unit</th><th scope="col" class="number">Min</th><th scope="col" class="number">Max</th><th scope="col" class="number">Mean</th><th scope="col" class="number">Last</th><th scope="col" class="number">Count</th></tr></thead>
<tbody id="summary"></tbody>
</table>
</div>
</section>
<section class="log-panel" aria-label="Log of non-numeric lines">
<h2>Log (non-numeric lines)</h2>
<div class="log" id="log" role="log" aria-live="off" aria-label="Log of non-numeric serial lines" tabindex="0"></div>
</section>
<script type="application/json" id="report-data">${embedJson(data)}</script>
<script nonce="${nonce}">${CHART_LIB}${CHART_CLIENT}${REPORT_CLIENT}</script>
</body>
</html>
`;
}
