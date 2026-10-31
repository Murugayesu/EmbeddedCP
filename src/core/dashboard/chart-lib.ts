/**
 * The chart's arithmetic, as one string of client code.
 *
 * This is apart from the DOM code because the arithmetic is where the bugs are,
 * and a test can run pure functions without a browser. The live page and a saved
 * report both embed this exact text, so a fix here reaches both. It is written
 * without template literals and in `String.raw`, so its backslashes survive and
 * nothing in it can interpolate by accident.
 */

/** Pure chart functions. No DOM access: tests run these with `new Function`. */
export const CHART_LIB = String.raw`
var NO_VALUE = '—';
var TIME_STEPS_MS = [
  100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 900000,
  1800000, 3600000, 7200000, 21600000, 43200000, 86400000
];
var MIN_TIME_TICK_GAP_PX = 64;
var MIN_LIVE_SPAN_MS = 1000;
// The sample came from a line that did not carry this channel, which is what a
// board printing one reading per line produces. That is no reading, not a bad
// one: NaN means the board reported nan or records were lost, and lifts the pen.
// Infinity because columns stay packed doubles and stored readings are finite.
var MISSING = Infinity;
var READING_LOOKBACK = 64;
// A margin between joining and leaving, so a channel sitting near the line does
// not cross it on every sample.
var PANEL_ENTER_RATIO = 100;
var PANEL_LEAVE_RATIO = 150;
var MAX_PANELS = 4;
var REPLACEMENT_CHAR = '\uFFFD';

// A live view keeps a minimum span so its axis does not jump while the first
// samples arrive. A finished view fits its data: the same minimum would crush a
// short run into the right edge of the plot.
function viewStart(edge, first, windowMs, live) {
  var start = windowMs ? edge - windowMs : first;
  var minimum = live ? MIN_LIVE_SPAN_MS : 1;
  return edge - start < minimum ? edge - minimum : start;
}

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

// The one pass over a column's visible rows. Panels take their magnitudes from it
// too, so stacking costs no second scan of the data.
function columnExtent(column, start, end) {
  var lo = Infinity;
  var hi = -Infinity;
  var stop = Math.min(end, column.length);
  for (var i = start; i < stop; i++) {
    var value = column[i];
    if (value === MISSING) continue;
    if (value < lo) lo = value;
    if (value > hi) hi = value;
  }
  return { lo: lo, hi: hi };
}

function peakMagnitude(extent) {
  return extent.lo > extent.hi ? 0 : Math.max(Math.abs(extent.lo), Math.abs(extent.hi));
}

function rangeOf(extents) {
  var lo = Infinity;
  var hi = -Infinity;
  extents.forEach(function (extent) {
    if (extent.lo < lo) lo = extent.lo;
    if (extent.hi > hi) hi = extent.hi;
  });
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

function autoRange(columns, start, end) {
  return rangeOf(columns.map(function (column) { return columnExtent(column, start, end); }));
}

// Between the two ratios a pair stays as it was, which is what stops a channel
// near the line from flickering. Comparing neighbours rather than a panel's peak
// keeps the answer stable: a result fed back as previous returns unchanged.
function startsPanel(lowerName, upperName, ratio, previous) {
  if (ratio > PANEL_LEAVE_RATIO) return true;
  if (ratio <= PANEL_ENTER_RATIO) return false;
  var lower = previous.get(lowerName);
  return lower === undefined || lower !== previous.get(upperName);
}

// With nothing to measure, a channel stays with the channels it was beside, so a
// signal resting at zero does not hop. A newcomer goes with the smallest scale,
// which is the nearest to zero.
function idlePanel(name, ranked, previous, panels, smallest) {
  var was = previous.get(name);
  if (was === undefined) return smallest;
  for (var i = 0; i < ranked.length; i++) {
    if (previous.get(ranked[i].name) === was) return panels.get(ranked[i].name);
  }
  return smallest;
}

// Maps each channel to a panel, 0 at the top holding the largest scale. Split
// mode is the viewer's choice over the channel list, so it ignores previous, and
// up to the limit it keeps list order: magnitudes of a similar size would
// otherwise swap panels as their peaks trade places.
function assignPanels(magnitudes, previous, options) {
  var split = !!(options && options.split);
  var prior = previous || new Map();
  var panels = new Map();
  if (split && magnitudes.size <= MAX_PANELS) {
    Array.from(magnitudes.keys()).forEach(function (name, i) {
      panels.set(name, i);
    });
    return panels;
  }
  var ranked = [];
  var idle = [];
  magnitudes.forEach(function (magnitude, name) {
    var usable = magnitude > 0 && isFinite(magnitude);
    if (usable || split) ranked.push({ name: name, magnitude: usable ? magnitude : 0 });
    else idle.push(name);
  });
  // The name breaks ties, so the answer cannot depend on the order of the Map.
  ranked.sort(function (a, b) {
    return a.magnitude - b.magnitude || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  });
  var cuts = [];
  for (var i = 1; i < ranked.length; i++) {
    var lower = ranked[i - 1];
    var upper = ranked[i];
    var ratio =
      lower.magnitude > 0 ? upper.magnitude / lower.magnitude : upper.magnitude > 0 ? Infinity : 1;
    if (split || startsPanel(lower.name, upper.name, ratio, prior)) {
      cuts.push({ at: i, ratio: ratio });
    }
  }
  if (cuts.length >= MAX_PANELS) {
    cuts = cuts
      .sort(function (a, b) { return b.ratio - a.ratio || a.at - b.at; })
      .slice(0, MAX_PANELS - 1)
      .sort(function (a, b) { return a.at - b.at; });
  }
  var smallest = cuts.length;
  var passed = 0;
  ranked.forEach(function (item, index) {
    while (passed < cuts.length && cuts[passed].at <= index) passed++;
    panels.set(item.name, smallest - passed);
  });
  idle.forEach(function (name) {
    panels.set(name, idlePanel(name, ranked, prior, panels, smallest));
  });
  return panels;
}

function panelLetter(index) {
  return String.fromCharCode(65 + index);
}

// An axis may only claim a unit that holds for everything drawn against it.
function sharedUnit(names, units) {
  var unit = units.get(names[0]);
  for (var i = 1; i < names.length; i++) {
    if (units.get(names[i]) !== unit) return '';
  }
  return unit || '';
}

function withUnit(text, unit) {
  return unit && text !== NO_VALUE ? text + ' ' + unit : text;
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

// A saved file travels, so a time has to say which zone it is in and read the same
// in every locale.
function formatLocalTime(ms) {
  var date = new Date(ms);
  if (isNaN(date.getTime())) return '';
  var shift = -date.getTimezoneOffset();
  var distance = Math.abs(shift);
  return (
    padNumber(date.getFullYear(), 4) + '-' + padNumber(date.getMonth() + 1, 2) + '-' +
    padNumber(date.getDate(), 2) + ' ' + formatClock(ms) + ' UTC' + (shift < 0 ? '-' : '+') +
    padNumber(Math.floor(distance / 60), 2) + ':' + padNumber(distance % 60, 2)
  );
}

function formatDuration(ms) {
  if (!(ms >= 0) || !isFinite(ms)) return '';
  if (ms < 1000) return Math.round(ms) + ' ms';
  // Rounded once, whole, so 59.96 s becomes 1 min 0 s and never 60.0 s.
  var tenths = Math.round(ms / 100);
  var hours = Math.floor(tenths / 36000);
  var minutes = Math.floor((tenths % 36000) / 600);
  var seconds = (tenths % 600) / 10;
  var parts = [];
  if (hours) parts.push(hours + ' h');
  if (hours || minutes) parts.push(minutes + ' min');
  parts.push(seconds + ' s');
  return parts.join(' ');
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

// A board's reset prints raw bytes before the sketch starts, and a screen of
// replacement characters buries the text around them. Display only: what a report
// embeds and what a CSV holds keep the original string.
function cleanLine(text) {
  return String(text)
    .replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, REPLACEMENT_CHAR)
    .replace(/\uFFFD{3,}/g, function (run) {
      return REPLACEMENT_CHAR + '\u00d7' + run.length;
    });
}
`;
