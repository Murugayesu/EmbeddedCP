/**
 * The telemetry dashboard's page: one self-contained HTML string.
 *
 * Users may be offline and the server sends a strict CSP, so everything the page
 * needs travels in this string: no dependency, no CDN, no webfont, and only the
 * one nonced script and the one nonced style. Channel names and log lines come
 * from a device and are untrusted, so the client only ever writes them through
 * textContent, and holds channels in a Map so a channel called `__proto__` works.
 *
 * `CHART_LIB` is exported apart from the DOM code because the chart's arithmetic
 * is where the bugs are, and a test can run pure functions without a browser. The
 * client is written without template literals and in `String.raw`, so its
 * backslashes survive and nothing in it can interpolate by accident.
 *
 * The wire shapes this client speaks are in `./types.ts`.
 */

/** Rows the page holds. The server sizes a snapshot by it, so it lives on this side once. */
export const MAX_ROWS = 200_000;

/** Pure chart functions. No DOM access: tests run these with `new Function`. */
export const CHART_LIB = String.raw`
var NO_VALUE = '—';
var TIME_STEPS_MS = [
  100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 900000,
  1800000, 3600000, 7200000, 21600000, 43200000, 86400000
];
var MIN_TIME_TICK_GAP_PX = 64;
// The sample came from a line that did not carry this channel, which is what a
// board printing one reading per line produces. That is no reading, not a bad
// one: NaN means the board reported nan or records were lost, and lifts the pen.
// Infinity because columns stay packed doubles and stored readings are finite.
var MISSING = Infinity;
var READING_LOOKBACK = 64;

function lowerBound(values, target, from, to) {
  var lo = from === undefined ? 0 : from;
  var hi = to === undefined ? values.length : to;
  while (lo < hi) {
    var mid = (lo + hi) >>> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function niceStep(rough) {
  var magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
  var ratio = rough / magnitude;
  var nice = ratio <= 1 ? 1 : ratio <= 2 ? 2 : ratio <= 2.5 ? 2.5 : ratio <= 5 ? 5 : 10;
  return nice * magnitude;
}

function niceTicks(min, max, count) {
  if (!isFinite(min) || !isFinite(max)) return [];
  var lo = Math.min(min, max);
  var hi = Math.max(min, max);
  var wanted = count >= 2 ? Math.floor(count) : 5;
  if (lo === hi) {
    var flatPad = Math.abs(lo) * 0.1 || 1;
    lo -= flatPad;
    hi += flatPad;
  }
  var span = hi - lo;
  if (!isFinite(span)) return [lo, hi];
  var step = niceStep(span / wanted);
  // Below the resolution of a double the ticks would all round to one value.
  if (lo + step === lo || hi + step === hi) return [lo, hi];
  var first = Math.floor(lo / step);
  var last = Math.ceil(hi / step);
  // Multiplying a binary step leaves 0.30000000000000004; printing the ticks
  // would show that, and the domain edges would inherit it.
  var places = Math.max(0, Math.ceil(-Math.log10(step)) + 1);
  var ticks = [];
  for (var k = first; k <= last; k++) {
    var tick = k * step;
    ticks.push(places > 20 ? tick : Number(tick.toFixed(places)));
  }
  return ticks;
}

function autoRange(columns, start, end) {
  var lo = Infinity;
  var hi = -Infinity;
  for (var c = 0; c < columns.length; c++) {
    var column = columns[c];
    var stop = Math.min(end, column.length);
    for (var i = start; i < stop; i++) {
      var value = column[i];
      if (value === MISSING) continue;
      if (value < lo) lo = value;
      if (value > hi) hi = value;
    }
  }
  if (lo > hi) return { min: 0, max: 1 };
  if (lo === hi) {
    var flatPad = Math.abs(lo) * 0.1 || 1;
    return { min: lo - flatPad, max: hi + flatPad };
  }
  var pad = (hi - lo) * 0.08;
  if (!isFinite(pad)) return { min: lo, max: hi };
  // Padding must not invent a sign the data never had: an all-positive signal
  // resting on the axis would otherwise grow a negative tick.
  return {
    min: lo >= 0 ? Math.max(0, lo - pad) : lo - pad,
    max: hi <= 0 ? Math.min(0, hi + pad) : hi + pad
  };
}

// Returns line points in pixels and data units, with NaN marking a pen lift.
// Each column keeps first, min, max and last, so a one-sample spike survives and
// the line joins neighbouring columns where it really crossed. Output stays
// bounded by the column count even when NaN alternates with data, which a
// sensor failing every other reading does: a sub-path per NaN would hand the
// canvas one path per row and lose the point of decimating.
function decimate(times, values, start, end, t0, t1, width) {
  var xs = [];
  var ys = [];
  var span = t1 - t0;
  var scale = span > 0 ? width / span : 0;
  var column = null;
  var first = -1;
  var last = -1;
  var low = -1;
  var high = -1;
  var gapBefore = false;
  var gapInside = false;
  var gapPending = false;

  function emit(i) {
    xs.push((times[i] - t0) * scale);
    ys.push(values[i]);
  }
  function lift() {
    if (ys.length && ys[ys.length - 1] === ys[ys.length - 1]) {
      xs.push(NaN);
      ys.push(NaN);
    }
  }
  function flush() {
    if (first < 0) {
      if (gapBefore) lift();
    } else {
      var a = Math.min(low, high);
      var b = Math.max(low, high);
      if (gapBefore) lift();
      if (gapInside) {
        emit(first);
        lift();
        emit(a);
        if (b > a) emit(b);
        lift();
        emit(last);
      } else {
        emit(first);
        if (a > first) emit(a);
        if (b > a) emit(b);
        if (last > b) emit(last);
      }
      if (gapPending) lift();
    }
    first = last = low = high = -1;
    gapBefore = gapInside = gapPending = false;
  }

  for (var i = start; i < end; i++) {
    var value = values[i];
    if (value === MISSING) continue;
    var c = Math.floor((times[i] - t0) * scale);
    if (c !== column) {
      flush();
      column = c;
    }
    if (value !== value) {
      if (first < 0) gapBefore = true;
      else gapPending = true;
    } else if (first < 0) {
      first = last = low = high = i;
    } else {
      if (gapPending) {
        gapInside = true;
        gapPending = false;
      }
      last = i;
      if (value < values[low]) low = i;
      if (value > values[high]) high = i;
    }
  }
  flush();
  return { x: xs, y: ys };
}

// Pool-adjacent-violators: a colliding pair settles around the mean of where its
// labels want to be, so the group stays near its lines rather than sliding one
// way. Positions are label centres.
function layoutLabels(positions, spacing, top, bottom) {
  var order = positions.map(function (_, i) { return i; }).sort(function (a, b) {
    return positions[a] - positions[b];
  });
  var blocks = [];
  order.forEach(function (index) {
    var block = { start: positions[index], items: [index] };
    while (blocks.length) {
      var prev = blocks[blocks.length - 1];
      if (prev.start + prev.items.length * spacing <= block.start) break;
      blocks.pop();
      var count = prev.items.length + block.items.length;
      var shifted = block.start - prev.items.length * spacing;
      block = {
        start: (prev.start * prev.items.length + shifted * block.items.length) / count,
        items: prev.items.concat(block.items)
      };
    }
    blocks.push(block);
  });
  var floor = top;
  blocks.forEach(function (block) {
    block.start = Math.max(block.start, floor);
    floor = block.start + block.items.length * spacing;
  });
  var ceiling = bottom + spacing;
  for (var b = blocks.length - 1; b >= 0; b--) {
    var current = blocks[b];
    current.start = Math.min(current.start, ceiling - current.items.length * spacing);
    ceiling = current.start;
  }
  var placed = new Array(positions.length);
  blocks.forEach(function (block) {
    block.items.forEach(function (index, k) {
      placed[index] = block.start + k * spacing;
    });
  });
  return placed;
}

// The reading in force at a row: the row's own, or the last one before it when
// the row came from a line that did not carry this channel.
function readingAt(column, row) {
  for (var i = row; i >= 0 && row - i < READING_LOOKBACK; i--) {
    if (column[i] !== MISSING) return column[i];
  }
  return NaN;
}

function groupThousands(text) {
  var parts = text.split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+$)/g, ',');
  return parts.join('.');
}

function placesFor(step) {
  for (var places = 0; places <= 12; places++) {
    var scaled = step * Math.pow(10, places);
    if (Math.abs(scaled - Math.round(scaled)) < 1e-9 * Math.max(1, scaled)) return places;
  }
  return 12;
}

// With a step the value is one tick of an axis and takes that axis's precision.
// Without one it is a reading: fractions round to six significant digits, but a
// large integer stays exact, because rounding a counter would misreport it.
function formatValue(value, step) {
  if (typeof value !== 'number' || !isFinite(value)) return NO_VALUE;
  if (value === 0) return '0';
  if (step > 0) {
    var tickPlaces = placesFor(step);
    return tickPlaces > 6 ? value.toExponential(1) : groupThousands(value.toFixed(tickPlaces));
  }
  var abs = Math.abs(value);
  if (abs >= 1e15 || abs < 1e-4) return value.toExponential(2);
  var places = Math.max(0, 5 - Math.floor(Math.log10(abs)));
  return groupThousands(String(Number(value.toFixed(places))));
}

function formatTicks(ticks) {
  if (ticks.length < 2) return ticks.map(function (tick) { return formatValue(tick); });
  var step = Math.abs(ticks[1] - ticks[0]);
  var top = 0;
  ticks.forEach(function (tick) { top = Math.max(top, Math.abs(tick)); });
  if (top >= 1e13) return ticks.map(function (tick) { return formatValue(tick); });
  var unit = top >= 1e9 ? 1e9 : top >= 1e6 ? 1e6 : top >= 1e4 ? 1e3 : 1;
  var suffix = unit === 1e9 ? 'B' : unit === 1e6 ? 'M' : unit === 1e3 ? 'K' : '';
  // Compacting a narrow band around a large value would print 1,000.0005K.
  if (step < unit / 100) {
    unit = 1;
    suffix = '';
  }
  return ticks.map(function (tick) {
    return formatValue(tick / unit, step / unit) + (tick === 0 ? '' : suffix);
  });
}

function agoLabel(offsetMs, stepMs) {
  if (offsetMs === 0) return 'now';
  if (stepMs < 60000) return '-' + Number((offsetMs / 1000).toFixed(1)) + ' s';
  if (stepMs < 3600000) return '-' + offsetMs / 60000 + ' min';
  return '-' + offsetMs / 3600000 + ' h';
}

function timeTicks(spanMs, width) {
  if (!(spanMs > 0) || !(width > 0)) return [{ offset: 0, label: 'now' }];
  var step = TIME_STEPS_MS[TIME_STEPS_MS.length - 1];
  for (var s = 0; s < TIME_STEPS_MS.length; s++) {
    if ((TIME_STEPS_MS[s] / spanMs) * width >= MIN_TIME_TICK_GAP_PX) {
      step = TIME_STEPS_MS[s];
      break;
    }
  }
  while ((step / spanMs) * width < MIN_TIME_TICK_GAP_PX) step *= 2;
  var ticks = [];
  for (var k = 0; k * step <= spanMs; k++) {
    ticks.push({ offset: k * step, label: agoLabel(k * step, step) });
  }
  return ticks;
}

function padNumber(value, width) {
  var text = String(value);
  while (text.length < width) text = '0' + text;
  return text;
}

function formatClock(ms) {
  var date = new Date(ms);
  if (isNaN(date.getTime())) return '';
  return (
    padNumber(date.getHours(), 2) + ':' + padNumber(date.getMinutes(), 2) + ':' +
    padNumber(date.getSeconds(), 2) + '.' + padNumber(date.getMilliseconds(), 3)
  );
}

// Numbers stay unquoted and unprefixed: -3.2 is a value, not a formula, and
// prefixing it would turn the column into text. Only strings can carry a formula,
// and a device chooses its channel names.
function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return isFinite(value) ? String(value) : '';
  var text = String(value);
  if (/^[=+\-@\t\r\n]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function isoTime(ms) {
  var date = new Date(ms);
  return isNaN(date.getTime()) ? '' : date.toISOString();
}

// Break rows are skipped because they mark lost data for the chart and are not
// samples: exporting one would invent a reading at a time nothing was measured.
function toCsv(times, channels, columns, breaks) {
  var cols = channels.map(function (name) { return columns.get(name); });
  var rows = [['t_ms', 'iso_time'].concat(channels).map(csvCell).join(',')];
  for (var i = 0; i < times.length; i++) {
    if (breaks && breaks[i]) continue;
    var cells = [csvCell(times[i]), csvCell(isoTime(times[i]))];
    for (var c = 0; c < cols.length; c++) {
      var column = cols[c];
      cells.push(csvCell(column ? column[i] : NaN));
    }
    rows.push(cells.join(','));
  }
  return rows.join('\r\n') + '\r\n';
}

function csvFilename(sessionId, date) {
  var safe = String(sessionId).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  var stamp =
    padNumber(date.getFullYear(), 4) + padNumber(date.getMonth() + 1, 2) +
    padNumber(date.getDate(), 2) + '-' + padNumber(date.getHours(), 2) +
    padNumber(date.getMinutes(), 2) + padNumber(date.getSeconds(), 2);
  return 'telemetry-' + (safe.slice(0, 64) || 'session') + '-' + stamp + '.csv';
}

function stripAnsi(text) {
  return String(text)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -\/]*[@-~]?/g, '')
    .replace(/\x1b[ -\/]*[0-~]?/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}
`;

/** The DOM half. Runs after `CHART_LIB` in the same script. */
// biome-ignore lint/complexity/noUselessStringRaw: the rule ignores \u escapes, which must reach the client intact.
const CLIENT = String.raw`
(function () {
  'use strict';

  // sample.t on the wire is Unix epoch milliseconds from the host clock. If the
  // capture side ever sends another unit, this is the one value to change:
  // everything past ingest works in milliseconds.
  var MS_PER_T = 1;

  var MAX_ROWS = ${MAX_ROWS};
  // Trimming in one step: a splice per row would be O(n) on every sample once full.
  var TRIM_ROWS = MAX_ROWS / 10;
  var MAX_LOG_LINES = 2000;
  var MIN_SPAN_MS = 1000;
  var DIRECT_LABEL_LIMIT = 4;
  var LABEL_SPACING = 16;
  var HUE_COUNT = 8;
  var LINE_DASHES = [[], [6, 4], [2, 3]];
  var KEY_STYLES = ['solid', 'dashed', 'dotted'];
  var AXIS_FONT = '11px system-ui, -apple-system, "Segoe UI", sans-serif';
  var LABEL_FONT = '12px system-ui, -apple-system, "Segoe UI", sans-serif';
  var MARGIN_TOP = 12;
  var MARGIN_BOTTOM = 24;
  var MARGIN_RIGHT = 16;
  var LEADER_PX = 8;
  var TIP_ROW_PX = 18;
  var TIP_CHROME_PX = 44;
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

  var sessionId = document.body.dataset.session || '';
  var plot = byId('plot');
  var canvas = byId('chart');
  var ctx = canvas.getContext('2d');
  var crosshair = byId('crosshair');
  var tooltip = byId('tooltip');
  var tipTime = byId('tip-time');
  var tipRows = byId('tip-rows');
  var legend = byId('legend');
  var logEl = byId('log');
  var pauseButton = byId('pause');
  var csvButton = byId('csv');
  var heldEl = byId('held');
  var arrivedEl = byId('arrived');
  var lostEl = byId('lost');
  var trimmedEl = byId('trimmed');
  var chip = byId('chip');
  var chipIcon = byId('chip-icon');
  var chipLabel = byId('chip-label');
  var metaEl = byId('meta');
  var windowButtons = Array.prototype.slice.call(document.querySelectorAll('[data-window]'));

  var times = [];
  // Parallel to times: 1 marks a synthetic row that exists only to break the line.
  var breaks = [];
  var breakRows = 0;
  var columns = new Map();
  var channels = new Map();
  var latest = new Map();
  var frozenLatest = null;

  var sessionState = 'open';
  var parser = '';
  var sampleRateHz = 0;
  var loaded = false;
  var loadFailed = false;
  var reconnecting = false;
  var serverGone = false;
  var source = null;

  var paused = false;
  var pauseEdge = 0;
  var arrivedWhilePaused = 0;
  var windowMs = 10000;
  var lostRecords = 0;
  var trimmedRows = 0;
  var lineCursor = 0;

  var theme = null;
  var cssWidth = 0;
  var cssHeight = 0;
  var backingRatio = 0;
  var geometry = null;
  var cursor = null;
  var cursorRow = -1;
  var tipRowEls = [];

  var pendingLog = [];
  var frameQueued = false;
  var chartDirty = false;
  var cursorDirty = false;
  var nextDrawAt = 0;

  function queueFrame() {
    if (frameQueued) return;
    frameQueued = true;
    requestAnimationFrame(onFrame);
  }
  function markChart() {
    chartDirty = true;
    queueFrame();
  }
  function markCursor() {
    cursorDirty = true;
    queueFrame();
  }
  function onFrame() {
    frameQueued = false;
    if (pendingLog.length) flushLog();
    if (chartDirty) {
      var started = performance.now();
      if (started < nextDrawAt) {
        // The server may send 30 batches a second, and a full redraw of the All
        // window costs a frame at 200k rows. Holding the chart to a third of the
        // main thread keeps the crosshair and the page responsive under that.
        queueFrame();
      } else {
        chartDirty = false;
        cursorDirty = true;
        draw();
        updateLegendValues();
        updateStats();
        var finished = performance.now();
        nextDrawAt = finished + (finished - started) * 2;
      }
    }
    if (cursorDirty) {
      cursorDirty = false;
      updateCursor();
    }
  }

  function readTheme() {
    var style = getComputedStyle(document.documentElement);
    function token(name) {
      return style.getPropertyValue(name).trim();
    }
    var series = [];
    for (var i = 1; i <= HUE_COUNT; i++) series.push(token('--series-' + i));
    theme = {
      surface: token('--surface'),
      ink: token('--ink'),
      secondary: token('--secondary'),
      muted: token('--muted'),
      grid: token('--grid'),
      axis: token('--axis'),
      series: series
    };
  }

  function ensureChannel(name) {
    var existing = channels.get(name);
    if (existing) return existing;
    var order = channels.size;
    var column = [];
    for (var i = 0; i < times.length; i++) column.push(MISSING);
    var channel = {
      name: name,
      hue: order % HUE_COUNT,
      // Fixed at first sight, so a channel keeps its look when others toggle.
      dash: Math.min(Math.floor(order / HUE_COUNT), LINE_DASHES.length - 1),
      enabled: true,
      column: column,
      valueEl: null,
      shownValue: ''
    };
    channels.set(name, channel);
    columns.set(name, column);
    addLegendRow(channel);
    updateChartLabel();
    return channel;
  }

  function lineKey(channel) {
    var key = document.createElement('span');
    key.className = 'key';
    key.style.borderTopColor = 'var(--series-' + (channel.hue + 1) + ')';
    key.style.borderTopStyle = KEY_STYLES[channel.dash];
    return key;
  }

  function addLegendRow(channel) {
    var row = document.createElement('li');
    var label = document.createElement('label');
    var box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = true;
    box.addEventListener('change', function () {
      channel.enabled = box.checked;
      updateChartLabel();
      markChart();
    });
    var name = document.createElement('span');
    name.className = 'name';
    name.textContent = channel.name;
    name.title = channel.name;
    var value = document.createElement('span');
    value.className = 'value';
    value.textContent = NO_VALUE;
    label.appendChild(box);
    label.appendChild(lineKey(channel));
    label.appendChild(name);
    label.appendChild(value);
    row.appendChild(label);
    legend.appendChild(row);
    channel.valueEl = value;
    channel.shownValue = NO_VALUE;
  }

  function updateChartLabel() {
    var names = [];
    channels.forEach(function (channel) {
      if (channel.enabled) names.push(channel.name);
    });
    canvas.setAttribute(
      'aria-label',
      !channels.size
        ? 'Line chart, ' + WAITING_TEXT.toLowerCase()
        : (names.length ? 'Line chart of ' + names.join(', ') : 'Line chart with no channels selected') +
            '. Use the left and right arrow keys to read values.'
    );
  }

  function appendSample(sample) {
    var ms = sample.t * MS_PER_T;
    if (!isFinite(ms)) return;
    // The window search needs sorted time, and a stepped host clock can go
    // backwards; holding the last time keeps the sample without corrupting it.
    times.push(times.length ? Math.max(ms, times[times.length - 1]) : ms);
    breaks.push(0);
    channels.forEach(function (channel) {
      channel.column.push(MISSING);
    });
    // Own keys, never values[channelName]: a sample without the channel
    // __proto__ would otherwise read Object.prototype.
    var values = sample.values || {};
    var names = Object.keys(values);
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      var channel = ensureChannel(name);
      var value = values[name];
      var reading = typeof value === 'number' && isFinite(value);
      channel.column[channel.column.length - 1] = reading ? value : NaN;
      if (reading) latest.set(name, value);
    }
  }

  function appendBreak() {
    if (!times.length) return;
    times.push(times[times.length - 1]);
    breaks.push(1);
    breakRows++;
    channels.forEach(function (channel) {
      channel.column.push(NaN);
    });
  }

  function trimRows() {
    if (times.length <= MAX_ROWS) return;
    var count = times.length - MAX_ROWS + TRIM_ROWS;
    var removedBreaks = 0;
    for (var i = 0; i < count; i++) removedBreaks += breaks[i];
    times.splice(0, count);
    breaks.splice(0, count);
    channels.forEach(function (channel) {
      channel.column.splice(0, count);
    });
    breakRows -= removedBreaks;
    trimmedRows += count - removedBreaks;
  }

  function addSamples(samples) {
    for (var i = 0; i < samples.length; i++) appendSample(samples[i]);
    if (paused) arrivedWhilePaused += samples.length;
    trimRows();
    updateButtons();
    markChart();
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
      pendingLog.push({ text: stripAnsi(lines[i]), gap: false });
    }
    // A hidden tab stops animation frames while events keep arriving.
    if (pendingLog.length > MAX_LOG_LINES) pendingLog.splice(0, pendingLog.length - MAX_LOG_LINES);
    queueFrame();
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

  function currentView() {
    if (!times.length) return null;
    var count = times.length;
    var edge = paused ? pauseEdge : times[count - 1];
    var t0 = windowMs ? edge - windowMs : times[0];
    if (edge - t0 < MIN_SPAN_MS) t0 = edge - MIN_SPAN_MS;
    return {
      t0: t0,
      t1: edge,
      start: lowerBound(times, t0),
      end: paused ? lowerBound(times, edge + 1) : count
    };
  }

  function isLive() {
    return !paused && !reconnecting && !serverGone && sessionState === 'open';
  }

  function drawMessage(text) {
    ctx.fillStyle = theme.muted;
    ctx.font = LABEL_FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cssWidth / 2, cssHeight / 2);
  }

  function fitText(text, room) {
    if (ctx.measureText(text).width <= room) return text;
    var lo = 0;
    var hi = text.length;
    while (lo < hi) {
      var mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(text.slice(0, mid) + '…').width <= room) lo = mid;
      else hi = mid - 1;
    }
    return text.slice(0, lo) + '…';
  }

  function strokeSeries(points, channel, left, top, plotHeight, domainMin, perUnit) {
    var xs = points.x;
    var ys = points.y;
    var dots = [];
    var penDown = false;
    ctx.beginPath();
    for (var i = 0; i < ys.length; i++) {
      var y = ys[i];
      if (y !== y) {
        penDown = false;
        continue;
      }
      var px = left + xs[i];
      var py = top + plotHeight - (y - domainMin) * perUnit;
      if (penDown) {
        ctx.lineTo(px, py);
        continue;
      }
      var next = ys[i + 1];
      if (next === undefined || next !== next) {
        dots.push(px, py);
      } else {
        ctx.moveTo(px, py);
        penDown = true;
      }
    }
    var color = theme.series[channel.hue];
    ctx.strokeStyle = color;
    // More than a point per pixel hides the joins, yet round ones are most of the
    // cost of rastering a dense path where the browser has no GPU.
    ctx.lineJoin = ys.length > cssWidth ? 'bevel' : 'round';
    ctx.setLineDash(LINE_DASHES[channel.dash]);
    ctx.stroke();
    ctx.setLineDash([]);
    if (!dots.length) return;
    // A channel reporting between others is all lone points; full markers would
    // merge into a bar, so only a sparse scatter gets the ring.
    var sparse = dots.length / 2 <= (cssWidth / 16);
    for (var d = 0; d < dots.length; d += 2) {
      if (sparse) {
        ctx.beginPath();
        ctx.arc(dots[d], dots[d + 1], 5, 0, Math.PI * 2);
        ctx.fillStyle = theme.surface;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(dots[d], dots[d + 1], sparse ? 4 : 1.5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
  }

  function lastPoint(points) {
    for (var i = points.y.length - 1; i >= 0; i--) {
      var y = points.y[i];
      if (y === y) return y;
    }
    return NaN;
  }

  function draw() {
    if (!cssWidth || !cssHeight) return;
    var ratio = window.devicePixelRatio || 1;
    if (ratio !== backingRatio) sizeBacking(ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    geometry = null;

    var view = currentView();
    if (loadFailed) {
      drawMessage('Could not load this session. Reload to try again.');
      return;
    }
    if (!loaded) return;
    if (!channels.size) {
      drawMessage(WAITING_TEXT);
      return;
    }
    if (!view) {
      drawMessage('Waiting for samples');
      return;
    }
    var active = [];
    channels.forEach(function (channel) {
      if (channel.enabled) active.push(channel);
    });
    if (!active.length) {
      drawMessage('No channels selected');
      return;
    }
    if (view.end <= view.start) {
      drawMessage('No samples held for this window');
      return;
    }

    var plotHeight = cssHeight - MARGIN_TOP - MARGIN_BOTTOM;
    var range = autoRange(
      active.map(function (channel) { return channel.column; }),
      view.start,
      view.end
    );
    var ticks = niceTicks(range.min, range.max, Math.max(3, Math.min(7, Math.floor(plotHeight / 56))));
    var tickLabels = formatTicks(ticks);
    var domainMin = ticks[0];
    var domainMax = ticks[ticks.length - 1];

    ctx.font = AXIS_FONT;
    var left = 0;
    tickLabels.forEach(function (label) {
      left = Math.max(left, ctx.measureText(label).width);
    });
    left = Math.ceil(left) + 10;

    var direct = active.length <= DIRECT_LABEL_LIMIT;
    var gutter = MARGIN_RIGHT;
    if (direct) {
      ctx.font = LABEL_FONT;
      var widest = 0;
      active.forEach(function (channel) {
        widest = Math.max(widest, ctx.measureText(channel.name).width);
      });
      gutter = Math.min(Math.ceil(widest) + LEADER_PX + 8, Math.floor(cssWidth * 0.28), 160);
    }
    var plotWidth = Math.max(1, cssWidth - left - gutter);
    var perUnit = plotHeight / (domainMax - domainMin);

    ctx.lineWidth = 1;
    ctx.strokeStyle = theme.grid;
    ctx.beginPath();
    ticks.forEach(function (tick) {
      var y = Math.round(MARGIN_TOP + plotHeight - (tick - domainMin) * perUnit) + 0.5;
      ctx.moveTo(left, y);
      ctx.lineTo(left + plotWidth, y);
    });
    ctx.stroke();
    var baseline = Math.round(MARGIN_TOP + plotHeight) + 0.5;
    ctx.strokeStyle = theme.axis;
    ctx.beginPath();
    ctx.moveTo(left, baseline);
    ctx.lineTo(left + plotWidth, baseline);
    ctx.stroke();

    ctx.font = AXIS_FONT;
    ctx.fillStyle = theme.muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ticks.forEach(function (tick, i) {
      ctx.fillText(tickLabels[i], left - 8, MARGIN_TOP + plotHeight - (tick - domainMin) * perUnit);
    });

    var span = view.t1 - view.t0;
    ctx.textBaseline = 'top';
    timeTicks(span, plotWidth).forEach(function (tick) {
      var x = left + plotWidth - (tick.offset / span) * plotWidth;
      var label = tick.offset === 0 && !isLive() ? formatClock(view.t1).slice(0, 8) : tick.label;
      ctx.textAlign = tick.offset === 0 ? 'right' : 'center';
      if (tick.offset !== 0 && x - ctx.measureText(label).width / 2 < 0) return;
      ctx.fillText(label, x, MARGIN_TOP + plotHeight + 6);
    });

    // One row of lead-in, so a line enters at the left edge instead of starting
    // a little way in.
    var leadIn = Math.max(0, view.start - 1);
    var ends = [];
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, 0, plotWidth, MARGIN_TOP + plotHeight);
    ctx.clip();
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    active.forEach(function (channel) {
      var points = decimate(times, channel.column, leadIn, view.end, view.t0, view.t1, plotWidth);
      strokeSeries(points, channel, left, MARGIN_TOP, plotHeight, domainMin, perUnit);
      var end = lastPoint(points);
      if (end === end) {
        ends.push({
          channel: channel,
          y: MARGIN_TOP + plotHeight - (end - domainMin) * perUnit
        });
      }
    });
    ctx.restore();

    if (direct) drawDirectLabels(ends, left + plotWidth, gutter, plotHeight);

    geometry = {
      left: left,
      top: MARGIN_TOP,
      width: plotWidth,
      height: plotHeight,
      t0: view.t0,
      t1: view.t1,
      start: view.start,
      end: view.end
    };
  }

  function drawDirectLabels(ends, right, gutter, plotHeight) {
    var placed = layoutLabels(
      ends.map(function (end) { return end.y; }),
      LABEL_SPACING,
      MARGIN_TOP,
      MARGIN_TOP + plotHeight
    );
    ctx.font = LABEL_FONT;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;
    ends.forEach(function (end, i) {
      var y = placed[i];
      if (Math.abs(y - end.y) >= 2) {
        // Nudging detaches a label from its line, so the leader keeps them tied.
        ctx.strokeStyle = theme.series[end.channel.hue];
        ctx.beginPath();
        ctx.moveTo(right + 1, end.y);
        ctx.lineTo(right + LEADER_PX - 1, y);
        ctx.stroke();
      }
      ctx.fillStyle = theme.secondary;
      ctx.fillText(fitText(end.channel.name, gutter - LEADER_PX - 2), right + LEADER_PX + 1, y);
    });
  }

  function updateLegendValues() {
    var readings = frozenLatest || latest;
    channels.forEach(function (channel) {
      var text = formatValue(readings.get(channel.name));
      if (text !== channel.shownValue) {
        channel.shownValue = text;
        channel.valueEl.textContent = text;
      }
    });
  }

  function setNote(element, text) {
    element.hidden = !text;
    element.textContent = text;
  }

  function updateStats() {
    heldEl.textContent = !loaded || loadFailed
      ? ''
      : channels.size
        ? formatValue(times.length - breakRows) + ' samples held'
        : WAITING_TEXT;
    setNote(arrivedEl, paused ? formatValue(arrivedWhilePaused) + ' arrived since pause' : '');
    // Records, not samples: the count covers lines too and cannot be split.
    setNote(lostEl, lostRecords ? formatValue(lostRecords) + ' records dropped' : '');
    setNote(trimmedEl, trimmedRows ? formatValue(trimmedRows) + ' older rows trimmed' : '');
  }

  function updateButtons() {
    var terminal = sessionState === 'closed' || sessionState === 'error';
    var hasData = times.length > 0 && channels.size > 0;
    pauseButton.disabled = !hasData || (terminal && !paused);
    csvButton.disabled = !hasData;
  }

  function nearestRow(time) {
    if (!geometry) return -1;
    var start = geometry.start;
    var end = geometry.end;
    var index = lowerBound(times, time, start, end);
    if (index >= end) index = end - 1;
    if (index > start && time - times[index - 1] < times[index] - time) index--;
    return usableRow(index, -1) >= 0 ? usableRow(index, -1) : usableRow(index, 1);
  }

  function usableRow(index, direction) {
    if (!geometry) return -1;
    while (index >= geometry.start && index < geometry.end) {
      if (!breaks[index]) return index;
      index += direction;
    }
    return -1;
  }

  function rowX(row) {
    return geometry.left + ((times[row] - geometry.t0) / (geometry.t1 - geometry.t0)) * geometry.width;
  }

  function rowAtX(x) {
    var bounded = Math.max(geometry.left, Math.min(geometry.left + geometry.width, x));
    var share = (bounded - geometry.left) / geometry.width;
    return nearestRow(geometry.t0 + share * (geometry.t1 - geometry.t0));
  }

  function hideCursor() {
    cursorRow = -1;
    crosshair.hidden = true;
    tooltip.hidden = true;
  }

  function tipRow(index) {
    var row = tipRowEls[index];
    if (row) return row;
    var element = document.createElement('div');
    element.className = 'tip-row';
    var key = document.createElement('span');
    key.className = 'key';
    var value = document.createElement('strong');
    var name = document.createElement('span');
    name.className = 'tip-name';
    element.appendChild(key);
    element.appendChild(value);
    element.appendChild(name);
    tipRows.appendChild(element);
    row = { element: element, key: key, value: value, name: name };
    tipRowEls.push(row);
    return row;
  }

  function updateCursor() {
    if (!cursor || !geometry) {
      hideCursor();
      return;
    }
    var row = rowAtX(cursor.x);
    if (row < 0) {
      hideCursor();
      return;
    }
    cursorRow = row;
    var x = rowX(row);
    crosshair.style.transform = 'translateX(' + Math.round(x) + 'px)';
    crosshair.style.top = geometry.top + 'px';
    crosshair.style.height = geometry.height + 'px';
    crosshair.hidden = false;

    tipTime.textContent = formatClock(times[row]);
    var used = 0;
    channels.forEach(function (channel) {
      if (!channel.enabled) return;
      var item = tipRow(used++);
      item.element.hidden = false;
      item.key.style.borderTopColor = 'var(--series-' + (channel.hue + 1) + ')';
      item.key.style.borderTopStyle = KEY_STYLES[channel.dash];
      item.value.textContent = formatValue(readingAt(channel.column, row));
      item.name.textContent = channel.name;
    });
    for (var i = used; i < tipRowEls.length; i++) tipRowEls[i].element.hidden = true;

    tooltip.hidden = false;
    // A second column keeps every channel readable once one would outgrow the
    // plot; the height limit is the last resort that holds the tooltip inside it.
    tooltip.classList.toggle('wide', used * TIP_ROW_PX + TIP_CHROME_PX > geometry.height);
    tooltip.style.maxHeight = geometry.height - 8 + 'px';
    tooltip.style.maxWidth = geometry.width - 8 + 'px';
    var width = tooltip.offsetWidth;
    var height = tooltip.offsetHeight;
    var maxLeft = geometry.left + geometry.width - width - 4;
    var tipLeft = x + 12 <= maxLeft ? x + 12 : x - 12 - width;
    tooltip.style.left = Math.round(Math.max(geometry.left + 4, tipLeft)) + 'px';
    var maxTop = geometry.top + geometry.height - height - 4;
    tooltip.style.top = Math.round(Math.max(geometry.top + 4, Math.min(geometry.top + 8, maxTop))) + 'px';
  }

  function stepCursor(direction, wide) {
    if (!geometry) return;
    var from = cursorRow >= 0 ? cursorRow : usableRow(geometry.end - 1, -1);
    if (from < 0) return;
    var row = rowAtX(rowX(from) + direction * (wide ? 40 : 4));
    // On sparse data a few pixels can land on the same sample, and then the key
    // would appear to do nothing.
    if (row === from) {
      var neighbour = usableRow(from + direction, direction);
      if (neighbour >= 0) row = neighbour;
    }
    if (row >= 0) {
      cursor = { x: rowX(row), keyboard: true };
      markCursor();
    }
  }

  function onChartKey(event) {
    if (event.key === 'ArrowLeft') stepCursor(-1, event.shiftKey);
    else if (event.key === 'ArrowRight') stepCursor(1, event.shiftKey);
    else if (event.key === 'Home' && geometry) cursor = { x: geometry.left, keyboard: true };
    else if (event.key === 'End' && geometry) {
      cursor = { x: geometry.left + geometry.width, keyboard: true };
    } else if (event.key === 'Escape') cursor = null;
    else return;
    event.preventDefault();
    markCursor();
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
    (next.channels || []).forEach(ensureChannel);
    renderMeta();
    renderChip();
    updateButtons();
    markChart();
    if ((next.state === 'closed' || next.state === 'error') && source) {
      source.close();
      source = null;
    }
  }

  function parseEvent(event) {
    try {
      return JSON.parse(event.data);
    } catch (_) {
      return null;
    }
  }

  function connect(snapshot) {
    // The browser's own reconnect sends Last-Event-ID, which the server honours
    // over this query string, so this URL is built once and never again.
    source = new EventSource(
      'events?since=' + encodeURIComponent(snapshot.cursor) +
        '&lineSince=' + encodeURIComponent(snapshot.lineCursor)
    );
    source.addEventListener('batch', function (event) {
      var batch = parseEvent(event);
      if (!batch) return;
      if (batch.dropped > 0) {
        lostRecords += batch.dropped;
        appendBreak();
      }
      addSamples(batch.samples || []);
      queueLog(batch.lines || [], batch.lineCursor);
    });
    source.addEventListener('state', function (event) {
      var change = parseEvent(event);
      if (change) applyState(change);
    });
    source.onopen = function () {
      reconnecting = false;
      renderChip();
      markChart();
    };
    source.onerror = function () {
      // CLOSED means the browser has given up, for example on a 404 once the
      // server restarted. CONNECTING means it is already retrying by itself.
      if (source && source.readyState === EventSource.CLOSED) {
        serverGone = true;
        source = null;
      } else {
        reconnecting = true;
      }
      renderChip();
      markChart();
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
        (snapshot.channels || []).forEach(ensureChannel);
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
        markChart();
      });
  }

  function setPaused(next) {
    paused = next;
    if (paused) {
      pauseEdge = times[times.length - 1];
      arrivedWhilePaused = 0;
      frozenLatest = new Map(latest);
    } else {
      frozenLatest = null;
    }
    pauseButton.textContent = paused ? 'Resume' : 'Pause';
    updateButtons();
    renderChip();
    markChart();
  }

  function downloadCsv() {
    var names = Array.from(channels.keys());
    var blob = new Blob([toCsv(times, names, columns, breaks)], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = csvFilename(sessionId, new Date());
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    // [R] Revoking in the same task can cancel the download in Safari.
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function sizeBacking(ratio) {
    backingRatio = ratio;
    canvas.width = Math.round(cssWidth * ratio);
    canvas.height = Math.round(cssHeight * ratio);
  }

  pauseButton.addEventListener('click', function () {
    setPaused(!paused);
  });
  csvButton.addEventListener('click', downloadCsv);
  windowButtons.forEach(function (button) {
    button.addEventListener('click', function () {
      windowMs = Number(button.dataset.window);
      windowButtons.forEach(function (other) {
        other.setAttribute('aria-pressed', String(other === button));
      });
      markChart();
    });
  });

  plot.addEventListener('pointermove', function (event) {
    var box = plot.getBoundingClientRect();
    cursor = { x: event.clientX - box.left, keyboard: false };
    markCursor();
  });
  plot.addEventListener('pointerleave', function () {
    if (cursor && !cursor.keyboard) {
      cursor = null;
      markCursor();
    }
  });
  canvas.addEventListener('keydown', onChartKey);
  canvas.addEventListener('focus', function () {
    if (!cursor && geometry && canvas.matches(':focus-visible')) {
      cursor = { x: geometry.left + geometry.width, keyboard: true };
      markCursor();
    }
  });
  canvas.addEventListener('blur', function () {
    if (cursor && cursor.keyboard) {
      cursor = null;
      markCursor();
    }
  });

  new ResizeObserver(function (entries) {
    var box = entries[entries.length - 1].contentRect;
    cssWidth = box.width;
    cssHeight = box.height;
    if (cssWidth && cssHeight) sizeBacking(window.devicePixelRatio || 1);
    markChart();
  }).observe(plot);

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
    readTheme();
    markChart();
  });

  readTheme();
  updateChartLabel();
  renderChip();
  loadSnapshot();
})();
`;

const STYLE = `
:root {
  color-scheme: light;
  --surface: #fcfcfb;
  --page: #f9f9f7;
  --ink: #0b0b0b;
  --secondary: #52514e;
  --muted: #898781;
  --grid: #e1e0d9;
  --axis: #c3c2b7;
  --border: rgba(11, 11, 11, 0.1);
  --wash: rgba(11, 11, 11, 0.05);
  --good: #0ca30c;
  --warning: #fab219;
  --serious: #ec835a;
  --critical: #d03b3b;
  --series-1: #2a78d6;
  --series-2: #eb6834;
  --series-3: #1baf7a;
  --series-4: #eda100;
  --series-5: #e87ba4;
  --series-6: #008300;
  --series-7: #6250d6;
  --series-8: #e34948;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --surface: #1a1a19;
    --page: #0d0d0d;
    --ink: #f0efec;
    --secondary: #c3c2b7;
    --muted: #898781;
    --grid: #2c2c2a;
    --axis: #383835;
    --border: rgba(255, 255, 255, 0.1);
    --wash: rgba(255, 255, 255, 0.07);
    --series-1: #3987e5;
    --series-2: #d95926;
    --series-3: #199e70;
    --series-4: #c98500;
    --series-5: #d55181;
    --series-6: #008300;
    --series-7: #9085e9;
    --series-8: #e66767;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --surface: #1a1a19;
  --page: #0d0d0d;
  --ink: #f0efec;
  --secondary: #c3c2b7;
  --muted: #898781;
  --grid: #2c2c2a;
  --axis: #383835;
  --border: rgba(255, 255, 255, 0.1);
  --wash: rgba(255, 255, 255, 0.07);
  --series-1: #3987e5;
  --series-2: #d95926;
  --series-3: #199e70;
  --series-4: #c98500;
  --series-5: #d55181;
  --series-6: #008300;
  --series-7: #9085e9;
  --series-8: #e66767;
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  min-height: 100vh;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  background: var(--page);
  color: var(--ink);
  font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
}
h1, h2 { margin: 0; }
h1 { font-size: 15px; font-weight: 600; }
h2 { font-size: 13px; font-weight: 600; }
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
.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-width: 0;
}
button {
  font: inherit;
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  min-height: 32px;
  padding: 0 12px;
  cursor: pointer;
}
button:hover:not(:disabled) { background: var(--wash); }
button:disabled { color: var(--muted); cursor: default; }
button:focus-visible, canvas:focus-visible, .log:focus-visible, input:focus-visible {
  outline: 2px solid var(--secondary);
  outline-offset: 2px;
}
.segments { display: inline-flex; }
.segments button { border-radius: 0; margin-left: -1px; }
.segments button:first-child { border-radius: 6px 0 0 6px; margin-left: 0; }
.segments button:last-child { border-radius: 0 6px 6px 0; }
.segments button[aria-pressed="true"] {
  background: var(--ink);
  border-color: var(--ink);
  color: var(--surface);
  font-weight: 600;
}
.stat { color: var(--secondary); font-variant-numeric: tabular-nums; }
.note { color: var(--ink); }
main { display: flex; flex-direction: column; gap: 12px; flex: 1; min-height: 0; min-width: 0; }
.chart-panel, .log-panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  min-width: 0;
}
.chart-panel { display: flex; flex: 3 1 0; min-height: 280px; padding: 12px; gap: 16px; }
.plot { position: relative; flex: 1 1 0; min-width: 0; touch-action: pan-y; }
canvas { position: absolute; top: 0; left: 0; width: 100%; height: 100%; display: block; }
.crosshair {
  position: absolute;
  left: 0;
  width: 1px;
  background: var(--muted);
  pointer-events: none;
}
.tooltip {
  position: absolute;
  top: 0;
  left: 0;
  padding: 8px 10px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.14);
  pointer-events: none;
  font-size: 12px;
  overflow: hidden;
}
.tooltip.wide { width: 360px; }
.tooltip.wide #tip-rows { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 12px; }
.tooltip:not(.wide) { width: max-content; }
.tip-time { color: var(--secondary); margin-bottom: 4px; font-variant-numeric: tabular-nums; }
.tip-row { display: flex; align-items: center; gap: 6px; line-height: 1.5; }
.tip-row strong { font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.tip-name {
  color: var(--secondary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.key { flex: none; width: 16px; height: 0; border-top: 2px solid var(--muted); }
.legend:empty { display: none; }
.legend {
  flex: 0 0 220px;
  margin: 0;
  padding: 0;
  list-style: none;
  overflow-y: auto;
  min-width: 0;
}
.legend label {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  padding: 0 4px;
  border-radius: 4px;
  cursor: pointer;
}
.legend label:hover { background: var(--wash); }
.legend input { flex: none; margin: 0; accent-color: var(--secondary); }
.name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.value { flex: none; font-variant-numeric: tabular-nums; }
.log-panel { display: flex; flex-direction: column; flex: 2 1 0; min-height: 160px; padding: 10px 12px; gap: 6px; }
.log {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.log:empty::before { content: "No non-numeric lines yet"; color: var(--muted); }
.log .gap { color: var(--secondary); font-style: italic; }
.sprite { position: absolute; width: 0; height: 0; }
@media (min-width: 720px) and (min-height: 640px) {
  body { height: 100vh; height: 100dvh; }
}
@media (max-width: 719px) {
  body { padding: 12px 16px; }
  .chart-panel { flex: none; flex-direction: column; gap: 8px; }
  .plot { flex: none; height: 320px; }
  .legend { flex: none; max-height: 210px; }
  .log-panel { flex: none; height: 280px; }
}
@media (pointer: coarse) {
  button { min-height: 44px; }
  .legend label { min-height: 40px; }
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
<style nonce="${nonce}">${STYLE}</style>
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
<div class="segments" role="group" aria-label="Time window">
<button type="button" data-window="10000" aria-pressed="true">10 s</button>
<button type="button" data-window="60000" aria-pressed="false">1 min</button>
<button type="button" data-window="0" aria-pressed="false">All</button>
</div>
<button type="button" id="csv" disabled>Download CSV</button>
<span class="stat" id="held"></span>
<span class="stat" id="arrived" hidden></span>
<span class="stat note" id="lost" hidden></span>
<span class="stat note" id="trimmed" hidden></span>
</section>
<main>
<section class="chart-panel" aria-label="Chart">
<div class="plot" id="plot">
<canvas id="chart" role="img" tabindex="0" aria-label="Line chart"></canvas>
<div class="crosshair" id="crosshair" hidden></div>
<div class="tooltip" id="tooltip" hidden>
<div class="tip-time" id="tip-time"></div>
<div id="tip-rows"></div>
</div>
</div>
<ul class="legend" id="legend" aria-label="Channels"></ul>
</section>
<section class="log-panel" aria-label="Log of non-numeric lines">
<h2>Log (non-numeric lines)</h2>
<div class="log" id="log" role="log" aria-live="off" aria-label="Log of non-numeric serial lines" tabindex="0"></div>
</section>
</main>
<script nonce="${nonce}">${CHART_LIB}${CLIENT}</script>
</body>
</html>
`;
}
