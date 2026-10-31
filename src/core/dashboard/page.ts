/**
 * The live telemetry dashboard's page: one self-contained HTML string.
 *
 * Users may be offline and the server sends a strict CSP, so everything the page
 * needs travels in this string: no dependency, no CDN, no webfont, and only the
 * one nonced script and the one nonced style. Channel names and log lines come
 * from a device and are untrusted, so the client only ever writes them through
 * textContent.
 *
 * The chart is shared with saved reports and lives in `./chart-lib.ts`,
 * `./chart-client.ts` and `./chart-view.ts`. What is here is the live layer on top:
 * the snapshot, the event stream, the connection chip, pause and the log. Like the
 * chart, it is written without template literals and in `String.raw`, so its
 * backslashes survive and nothing in it can interpolate by accident.
 *
 * The wire shapes this client speaks are in `./types.ts`.
 */

import { CHART_CLIENT } from './chart-client.js';
import { CHART_LIB } from './chart-lib.js';
import { CHART_MARKUP, CHART_STYLE, SPLIT_BUTTON, windowSelector } from './chart-view.js';

export { CHART_LIB };

/** Rows the page holds. The server sizes a snapshot by it, so it lives on this side once. */
export const MAX_ROWS = 200_000;

/** The live layer. Runs after `CHART_LIB` and `CHART_CLIENT` in the same script. */
// biome-ignore lint/complexity/noUselessStringRaw: the rule cannot know a later edit may add a backslash, which must reach the client intact.
const LIVE_CLIENT = String.raw`
(function () {
  'use strict';

  var MAX_ROWS = ${MAX_ROWS};
  var MAX_LOG_LINES = 2000;
  // A text-only stream can stay undetected forever, and that is not a fault.
  var WAITING_TEXT = 'Waiting for numeric data';
  var CHIPS = {
    connecting: 'Connecting',
    live: 'Live',
    paused: 'Paused',
    reconnecting: 'Reconnecting',
    suspended: 'Suspended (flashing)',
    closed: 'Session closed',
    error: 'Session error',
    disconnected: 'Disconnected'
  };

  function byId(id) {
    return document.getElementById(id);
  }

  var logEl = byId('log');
  var pauseButton = byId('pause');
  var heldEl = byId('held');
  var arrivedEl = byId('arrived');
  var lostEl = byId('lost');
  var trimmedEl = byId('trimmed');
  var chip = byId('chip');
  var chipIcon = byId('chip-icon');
  var chipLabel = byId('chip-label');
  var metaEl = byId('meta');

  var sessionState = 'open';
  var parser = '';
  var sampleRateHz = 0;
  var loaded = false;
  var loadFailed = false;
  var reconnecting = false;
  var serverGone = false;
  var stream = null;

  var paused = false;
  var arrivedWhilePaused = 0;
  var lostRecords = 0;
  var lineCursor = 0;

  var pendingLog = [];
  var logFrameQueued = false;

  var chart = createChart({
    sessionId: document.body.dataset.session || '',
    maxRows: MAX_ROWS,
    emptyText: WAITING_TEXT,
    message: function () {
      if (loadFailed) return 'Could not load this session. Reload to try again.';
      return loaded ? null : '';
    },
    isLive: function () {
      return !paused && !reconnecting && !serverGone && sessionState === 'open';
    },
    onDrawn: updateStats
  });

  function addSamples(samples) {
    chart.addSamples(samples);
    if (paused) arrivedWhilePaused += samples.length;
    updateButtons();
  }

  function queueLogFrame() {
    if (logFrameQueued) return;
    logFrameQueued = true;
    requestAnimationFrame(function () {
      logFrameQueued = false;
      flushLog();
    });
  }

  function queueLog(lines, nextCursor) {
    // A page behind the server's ring jumps to its oldest line without an error,
    // and the cursor moving further than the lines delivered is the only sign.
    // The batch's dropped count cannot say this: it counts telemetry records,
    // and lines are served from the ring whatever happened to those.
    var skipped = nextCursor - lineCursor - lines.length;
    lineCursor = nextCursor;
    if (skipped > 0) {
      pendingLog.push({ text: '[' + formatValue(skipped) + ' lines lost]', gap: true });
    }
    for (var i = 0; i < lines.length; i++) {
      pendingLog.push({ text: cleanLine(stripAnsi(lines[i])), gap: false });
    }
    // A hidden tab stops animation frames while events keep arriving.
    if (pendingLog.length > MAX_LOG_LINES) pendingLog.splice(0, pendingLog.length - MAX_LOG_LINES);
    if (pendingLog.length) queueLogFrame();
  }

  function flushLog() {
    var atBottom = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 4;
    var fragment = document.createDocumentFragment();
    pendingLog.forEach(function (entry) {
      var line = document.createElement('div');
      if (entry.gap) line.className = 'gap';
      line.textContent = entry.text;
      fragment.appendChild(line);
    });
    pendingLog = [];
    logEl.appendChild(fragment);
    var excess = logEl.childElementCount - MAX_LOG_LINES;
    if (excess > 0) {
      var heightBefore = logEl.scrollHeight;
      while (excess-- > 0) logEl.removeChild(logEl.firstChild);
      // Removing lines above the reader would otherwise slide the text under them.
      if (!atBottom) logEl.scrollTop -= heightBefore - logEl.scrollHeight;
    }
    if (atBottom) logEl.scrollTop = logEl.scrollHeight;
  }

  function setNote(element, text) {
    element.hidden = !text;
    element.textContent = text;
  }

  function updateStats() {
    heldEl.textContent = !loaded || loadFailed
      ? ''
      : chart.channelCount()
        ? formatValue(chart.sampleCount()) + ' samples held'
        : WAITING_TEXT;
    setNote(arrivedEl, paused ? formatValue(arrivedWhilePaused) + ' arrived since pause' : '');
    // Records, not samples: the count covers lines too and cannot be split.
    setNote(lostEl, lostRecords ? formatValue(lostRecords) + ' records dropped' : '');
    var trimmed = chart.trimmedRows();
    setNote(trimmedEl, trimmed ? formatValue(trimmed) + ' older rows trimmed' : '');
  }

  function updateButtons() {
    var terminal = sessionState === 'closed' || sessionState === 'error';
    pauseButton.disabled = !chart.hasData() || (terminal && !paused);
  }

  function renderChip() {
    var key = 'live';
    if (sessionState === 'closed') key = 'closed';
    else if (sessionState === 'error') key = 'error';
    else if (serverGone) key = 'disconnected';
    else if (!loaded) key = 'connecting';
    else if (reconnecting) key = 'reconnecting';
    else if (sessionState === 'suspended') key = 'suspended';
    else if (paused) key = 'paused';
    chip.dataset.state = key;
    chipLabel.textContent = CHIPS[key];
    chipIcon.setAttribute('href', '#icon-' + key);
  }

  function renderMeta() {
    var parts = [];
    if (parser) parts.push(parser);
    if (sampleRateHz > 0) parts.push(formatValue(sampleRateHz) + ' Hz');
    metaEl.textContent = parts.join(' · ');
  }

  function applyState(next) {
    sessionState = next.state;
    // The parser reads csv until detection locks, so it only means anything in a
    // message that also names channels.
    if (next.channels && next.channels.length) parser = next.parser;
    if (typeof next.sampleRateHz === 'number') sampleRateHz = next.sampleRateHz;
    (next.channels || []).forEach(function (name) {
      chart.addChannel(name);
    });
    chart.setUnits(next.units);
    renderMeta();
    renderChip();
    updateButtons();
    chart.redraw();
    if ((next.state === 'closed' || next.state === 'error') && stream) {
      stream.close();
      stream = null;
    }
  }

  function parseEvent(event) {
    try {
      return JSON.parse(event.data);
    } catch (_) {
      return null;
    }
  }

  // Delivery proves the stream works whatever the last error said, and open is not
  // the only way out of reconnecting: an event can be the first sign of recovery.
  function connectionAlive() {
    if (!reconnecting) return;
    reconnecting = false;
    renderChip();
    chart.redraw();
  }

  function connect(snapshot) {
    // The browser's own reconnect sends Last-Event-ID, which the server honours
    // over this query string, so this URL is built once and never again.
    stream = new EventSource(
      'events?since=' + encodeURIComponent(snapshot.cursor) +
        '&lineSince=' + encodeURIComponent(snapshot.lineCursor)
    );
    stream.addEventListener('batch', function (event) {
      connectionAlive();
      var batch = parseEvent(event);
      if (!batch) return;
      if (batch.dropped > 0) {
        lostRecords += batch.dropped;
        chart.addBreak();
      }
      addSamples(batch.samples || []);
      queueLog(batch.lines || [], batch.lineCursor);
    });
    stream.addEventListener('state', function (event) {
      connectionAlive();
      var change = parseEvent(event);
      if (change) applyState(change);
    });
    stream.onopen = function () {
      reconnecting = false;
      renderChip();
      chart.redraw();
    };
    stream.onerror = function () {
      // CLOSED means the browser has given up, for example on a 404 once the
      // server restarted. CONNECTING means it is already retrying by itself.
      if (stream && stream.readyState === EventSource.CLOSED) {
        serverGone = true;
        stream = null;
      } else {
        reconnecting = true;
      }
      renderChip();
      chart.redraw();
    };
  }

  function loadSnapshot() {
    fetch('snapshot', { cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) throw new Error('snapshot ' + response.status);
        return response.json();
      })
      .then(function (snapshot) {
        loaded = true;
        (snapshot.channels || []).forEach(function (name) {
          chart.addChannel(name);
        });
        lostRecords += snapshot.dropped || 0;
        addSamples(snapshot.samples || []);
        // The snapshot holds the ring as it stands, so nothing before it is a gap.
        lineCursor = snapshot.lineCursor - snapshot.lines.length;
        queueLog(snapshot.lines, snapshot.lineCursor);
        var terminal = snapshot.state === 'closed' || snapshot.state === 'error';
        applyState(snapshot);
        if (!terminal) connect(snapshot);
      })
      .catch(function () {
        loaded = true;
        loadFailed = true;
        serverGone = true;
        renderChip();
        chart.redraw();
      });
  }

  function setPaused(next) {
    paused = next;
    if (paused) arrivedWhilePaused = 0;
    chart.hold(paused);
    pauseButton.textContent = paused ? 'Resume' : 'Pause';
    updateButtons();
    renderChip();
  }

  pauseButton.addEventListener('click', function () {
    setPaused(!paused);
  });

  renderChip();
  loadSnapshot();
})();
`;

const PAGE_STYLE = `
body {
  min-height: 100vh;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  min-width: 0;
}
.session, .meta { color: var(--secondary); min-width: 0; overflow-wrap: anywhere; }
.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  padding: 3px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  font-size: 12px;
  white-space: nowrap;
}
.chip svg { width: 12px; height: 12px; flex: none; fill: currentColor; color: var(--muted); }
.chip[data-state="live"] svg { color: var(--good); }
.chip[data-state="paused"] svg, .chip[data-state="suspended"] svg { color: var(--warning); }
.chip[data-state="reconnecting"] svg { color: var(--serious); }
.chip[data-state="closed"] svg, .chip[data-state="error"] svg,
.chip[data-state="disconnected"] svg { color: var(--critical); }
main { display: flex; flex-direction: column; gap: 12px; flex: 1; min-height: 0; min-width: 0; }
.chart-panel { flex: 3 1 0; min-height: 280px; }
.log-panel { flex: 2 1 0; min-height: 160px; }
.log:empty::before { content: "No non-numeric lines yet"; color: var(--muted); }
.log .gap { color: var(--secondary); font-style: italic; }
@media (min-width: 720px) and (min-height: 640px) {
  body { height: 100vh; height: 100dvh; }
}
@media (max-width: 719px) {
  .chart-panel { flex: none; }
  .log-panel { flex: none; height: 280px; }
}
`;

const ICONS = `<svg class="sprite" aria-hidden="true">
<symbol id="icon-connecting" viewBox="0 0 12 12"><circle cx="6" cy="6" r="2"/></symbol>
<symbol id="icon-live" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5"/></symbol>
<symbol id="icon-paused" viewBox="0 0 12 12"><rect x="2" y="1" width="3" height="10"/><rect x="7" y="1" width="3" height="10"/></symbol>
<symbol id="icon-reconnecting" viewBox="0 0 12 12"><path d="M6 1a5 5 0 1 0 5 5H9.2A3.2 3.2 0 1 1 6 2.8V5l3.5-3L6-1z"/></symbol>
<symbol id="icon-suspended" viewBox="0 0 12 12"><path d="M7 0 2 7h3l-1 5 5-7H6z"/></symbol>
<symbol id="icon-closed" viewBox="0 0 12 12"><rect x="1.5" y="1.5" width="9" height="9"/></symbol>
<symbol id="icon-error" viewBox="0 0 12 12"><path d="M6 .5 11.5 11H.5zM5.3 4.5v3.3h1.4V4.5zm0 4.1v1.3h1.4V8.6z" fill-rule="evenodd"/></symbol>
<symbol id="icon-disconnected" viewBox="0 0 12 12"><path d="M2 .6 6 4.6 10 .6 11.4 2 7.4 6l4 4L10 11.4l-4-4-4 4L.6 10l4-4-4-4z"/></symbol>
</svg>`;

/** Device and URL text can reach attributes and titles, so all five characters go. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderPage(options: { nonce: string; sessionId: string }): string {
  const nonce = escapeHtml(options.nonce);
  const sessionId = escapeHtml(options.sessionId);
  // The session id reaches the script through a data attribute rather than script
  // text, so hostile input never has to be made safe for a script context.
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Telemetry ${sessionId}</title>
<link rel="icon" href="data:,">
<style nonce="${nonce}">${CHART_STYLE}${PAGE_STYLE}</style>
</head>
<body data-session="${sessionId}">
${ICONS}
<header class="top">
<h1>Telemetry</h1>
<span class="session">${sessionId}</span>
<span class="meta" id="meta"></span>
<span class="chip" id="chip" data-state="connecting" role="status">
<svg aria-hidden="true"><use id="chip-icon" href="#icon-connecting"></use></svg>
<span id="chip-label">Connecting</span>
</span>
</header>
<section class="controls" aria-label="Chart controls">
<button type="button" id="pause" disabled>Pause</button>
${windowSelector(10_000)}
${SPLIT_BUTTON}
<button type="button" id="csv" disabled>Download CSV</button>
<span class="stat" id="held"></span>
<span class="stat" id="arrived" hidden></span>
<span class="stat note" id="lost" hidden></span>
<span class="stat note" id="trimmed" hidden></span>
</section>
<main>
${CHART_MARKUP}
<section class="log-panel" aria-label="Log of non-numeric lines">
<h2>Log (non-numeric lines)</h2>
<div class="log" id="log" role="log" aria-live="off" aria-label="Log of non-numeric serial lines" tabindex="0"></div>
</section>
</main>
<script nonce="${nonce}">${CHART_LIB}${CHART_CLIENT}${LIVE_CLIENT}</script>
</body>
</html>
`;
}
