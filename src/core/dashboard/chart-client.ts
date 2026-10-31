/**
 * The chart in the browser: canvas, axes, panels, legend, toggles, time window,
 * tooltip, keyboard reading, theming and CSV download.
 *
 * The live page and a saved report both embed this exact text, so a chart bug
 * fixed here is fixed in both. Neither is a special case in it: `createChart` takes
 * a small description of its data layer and returns a small set of calls, and the
 * layers own everything else (fetch and EventSource on one side, an embedded JSON
 * block on the other).
 *
 * Channel names and units are device text, so the DOM only ever receives them
 * through textContent, and channels are held in Maps so one called `__proto__`
 * works. Runs after `CHART_LIB` in the same script.
 */

/** Defines `createChart(source)`. Expects `CHART_LIB` before it and a layer after it. */
// biome-ignore lint/complexity/noUselessStringRaw: the rule cannot know a later edit may add a backslash, which must reach the client intact.
export const CHART_CLIENT = String.raw`
// What a data layer gives the chart:
//   sessionId   names the CSV download
//   maxRows     rows to hold before the oldest are trimmed, 0 for no limit
//   emptyText   what to say while no channel exists
//   message()   text to draw instead of the plot, '' for a blank plot, null to draw
//   isLive()    whether the right edge of the plot means now
//   onDrawn()   called after each repaint, for the layer's own counters
function createChart(source) {
  'use strict';

  // sample.t on the wire is Unix epoch milliseconds from the host clock. If the
  // capture side ever sends another unit, this is the one value to change:
  // everything past ingest works in milliseconds.
  var MS_PER_T = 1;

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
  var PANEL_GAP_PX = 6;
  var PANEL_CAPTION_PX = 16;
  var SPLIT_KEY = 'embedded-mcp.chart.split';

  function byId(id) {
    return document.getElementById(id);
  }

  var plot = byId('plot');
  var canvas = byId('chart');
  var ctx = canvas.getContext('2d');
  var crosshair = byId('crosshair');
  var tooltip = byId('tooltip');
  var tipTime = byId('tip-time');
  var tipRows = byId('tip-rows');
  var legend = byId('legend');
  var csvButton = byId('csv');
  var splitButton = byId('split');
  var windowButtons = Array.prototype.slice.call(document.querySelectorAll('[data-window]'));

  var times = [];
  // Parallel to times: 1 marks a synthetic row that exists only to break the line.
  var breaks = [];
  var breakRows = 0;
  var trimmedRows = 0;
  var columns = new Map();
  var channels = new Map();
  var units = new Map();
  var latest = new Map();
  var frozenLatest = null;
  var pinnedEdge = null;

  var windowMs = Number(document.querySelector('[data-window][aria-pressed="true"]').dataset.window);
  var splitChannels = readSplit();
  var panelOf = new Map();
  var panelCount = 1;

  var theme = null;
  var cssWidth = 0;
  var cssHeight = 0;
  var backingRatio = 0;
  var geometry = null;
  var cursor = null;
  var cursorRow = -1;
  var tipRowEls = [];

  var frameQueued = false;
  var chartDirty = false;
  var cursorDirty = false;
  var nextDrawAt = 0;

  // Storage can throw or be blocked outright, notably on file://, and the setting
  // is a convenience: without it the chart starts unsplit.
  function readSplit() {
    try {
      return localStorage.getItem(SPLIT_KEY) === '1';
    } catch (_) {
      return false;
    }
  }

  function saveSplit() {
    try {
      localStorage.setItem(SPLIT_KEY, splitChannels ? '1' : '0');
    } catch (_) {
      return;
    }
  }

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
        source.onDrawn();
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
      tagEl: null,
      shownValue: '',
      shownTag: ''
    };
    channels.set(name, channel);
    columns.set(name, column);
    addLegendRow(channel);
    updateChartLabel();
    updateCsvButton();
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
      panelOf = new Map();
      updateChartLabel();
      markChart();
    });
    var tag = document.createElement('span');
    tag.className = 'panel-tag';
    tag.hidden = true;
    var name = document.createElement('span');
    name.className = 'name';
    name.textContent = channel.name;
    name.title = channel.name;
    var value = document.createElement('span');
    value.className = 'value';
    value.textContent = NO_VALUE;
    label.appendChild(box);
    label.appendChild(lineKey(channel));
    label.appendChild(tag);
    label.appendChild(name);
    label.appendChild(value);
    row.appendChild(label);
    legend.appendChild(row);
    channel.valueEl = value;
    channel.tagEl = tag;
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
        ? 'Line chart, ' + source.emptyText.toLowerCase()
        : (names.length ? 'Line chart of ' + names.join(', ') : 'Line chart with no channels selected') +
            (panelCount > 1 ? ', in ' + panelCount + ' stacked panels' : '') +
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
    // Own keys, never values[channelName]: a sample lacking a channel named after
    // something on Object.prototype would otherwise read that instead.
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

  function addBreak() {
    if (!times.length) return;
    times.push(times[times.length - 1]);
    breaks.push(1);
    breakRows++;
    channels.forEach(function (channel) {
      channel.column.push(NaN);
    });
  }

  function trimRows() {
    if (!source.maxRows || times.length <= source.maxRows) return;
    // Trimming in one step: a splice per row would be O(n) on every sample once full.
    var count = times.length - source.maxRows + source.maxRows / 10;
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
    trimRows();
    updateCsvButton();
    markChart();
  }

  // Replaces the map whole: a unit can disappear after a session resumes, and the
  // latest state is the only thing allowed to say what is true.
  function setUnits(next) {
    var held = new Map();
    var map = next || {};
    Object.keys(map).forEach(function (name) {
      held.set(name, map[name]);
    });
    units = held;
    markChart();
  }

  function hasData() {
    return times.length > 0 && channels.size > 0;
  }

  function updateCsvButton() {
    if (csvButton) csvButton.disabled = !hasData();
  }

  function currentView() {
    if (!times.length) return null;
    var count = times.length;
    var pinned = pinnedEdge !== null;
    var edge = pinned ? pinnedEdge : times[count - 1];
    var t0 = windowMs ? edge - windowMs : times[0];
    if (edge - t0 < MIN_SPAN_MS) t0 = edge - MIN_SPAN_MS;
    return {
      t0: t0,
      t1: edge,
      start: lowerBound(times, t0),
      end: pinned ? lowerBound(times, edge + 1) : count
    };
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

  function coversChannels(assigned, magnitudes) {
    if (assigned.size !== magnitudes.size) return false;
    var names = Array.from(magnitudes.keys());
    return names.every(function (name) { return assigned.has(name); });
  }

  function nextPanels(magnitudes) {
    // Past the panel limit a split still merges by magnitude, and channels of a
    // similar size would trade panels as their peaks move. Being the viewer's
    // choice over a channel list, it only changes when that list does.
    if (splitChannels && coversChannels(panelOf, magnitudes)) return panelOf;
    return assignPanels(magnitudes, panelOf, { split: splitChannels });
  }

  function groupIntoPanels(active, view) {
    var extents = new Map();
    var magnitudes = new Map();
    active.forEach(function (channel) {
      var extent = columnExtent(channel.column, view.start, view.end);
      extents.set(channel.name, extent);
      magnitudes.set(channel.name, peakMagnitude(extent));
    });
    panelOf = nextPanels(magnitudes);
    var panels = [];
    active.forEach(function (channel) {
      var index = panelOf.get(channel.name);
      var panel = panels[index];
      if (!panel) {
        panel = { index: index, channels: [], extents: [] };
        panels[index] = panel;
      }
      panel.channels.push(channel);
      panel.extents.push(extents.get(channel.name));
    });
    panels.forEach(function (panel) {
      var names = panel.channels.map(function (channel) { return channel.name; });
      panel.unit = sharedUnit(names, units);
    });
    return panels;
  }

  function layOutPanels(panels) {
    var stacked = panels.length > 1;
    var caption = stacked || panels[0].unit ? PANEL_CAPTION_PX : 0;
    var stack = cssHeight - MARGIN_TOP - MARGIN_BOTTOM;
    var slot = (stack - PANEL_GAP_PX * (panels.length - 1)) / panels.length;
    var height = Math.max(1, slot - caption);
    // A short panel still has to fill its height, or its domain overshoots the data.
    var wanted = stacked
      ? Math.max(2, Math.min(7, Math.floor(height / 40)))
      : Math.max(3, Math.min(7, Math.floor(height / 56)));
    panels.forEach(function (panel, k) {
      var range = rangeOf(panel.extents);
      panel.top = MARGIN_TOP + k * (slot + PANEL_GAP_PX) + caption;
      panel.height = height;
      panel.ticks = niceTicks(range.min, range.max, wanted);
      panel.tickLabels = formatTicks(panel.ticks);
      panel.domainMin = panel.ticks[0];
      panel.perUnit = height / (panel.ticks[panel.ticks.length - 1] - panel.domainMin);
      // A label that cannot fit its panel is left to the legend and the tooltip.
      var count = panel.channels.length;
      panel.direct =
        count <= DIRECT_LABEL_LIMIT && (count - 1) * LABEL_SPACING <= height;
    });
  }

  function tickY(panel, tick) {
    return panel.top + panel.height - (tick - panel.domainMin) * panel.perUnit;
  }

  function drawPanelFrame(panel, left, plotWidth, stacked) {
    ctx.lineWidth = 1;
    ctx.strokeStyle = theme.grid;
    ctx.beginPath();
    panel.ticks.forEach(function (tick) {
      var y = Math.round(tickY(panel, tick)) + 0.5;
      ctx.moveTo(left, y);
      ctx.lineTo(left + plotWidth, y);
    });
    ctx.stroke();
    var baseline = Math.round(panel.top + panel.height) + 0.5;
    ctx.strokeStyle = theme.axis;
    ctx.beginPath();
    ctx.moveTo(left, baseline);
    ctx.lineTo(left + plotWidth, baseline);
    ctx.stroke();

    ctx.font = AXIS_FONT;
    ctx.fillStyle = theme.muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    panel.ticks.forEach(function (tick, i) {
      ctx.fillText(panel.tickLabels[i], left - 8, tickY(panel, tick));
    });

    var parts = [];
    if (stacked) parts.push(panelLetter(panel.index));
    if (panel.unit) parts.push(panel.unit);
    if (!parts.length) return;
    // Above the plot rather than beside the ticks: the panel letter has to read
    // as the legend's tag, and a unit can be wider than the tick column.
    ctx.fillStyle = theme.secondary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(fitText(parts.join(' · '), plotWidth), left, panel.top - 5);
  }

  function drawTimeAxis(view, left, plotWidth, top) {
    var span = view.t1 - view.t0;
    ctx.font = AXIS_FONT;
    ctx.fillStyle = theme.muted;
    ctx.textBaseline = 'top';
    timeTicks(span, plotWidth).forEach(function (tick) {
      var x = left + plotWidth - (tick.offset / span) * plotWidth;
      var label = tick.offset === 0 && !source.isLive() ? formatClock(view.t1).slice(0, 8) : tick.label;
      ctx.textAlign = tick.offset === 0 ? 'right' : 'center';
      if (tick.offset !== 0 && x - ctx.measureText(label).width / 2 < 0) return;
      ctx.fillText(label, x, top);
    });
  }

  function drawPanelSeries(panel, view, left, plotWidth, gutter) {
    // One row of lead-in, so a line enters at the left edge instead of starting
    // a little way in.
    var leadIn = Math.max(0, view.start - 1);
    var ends = [];
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, panel.top - 6, plotWidth, panel.height + 6);
    ctx.clip();
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    panel.channels.forEach(function (channel) {
      var points = decimate(times, channel.column, leadIn, view.end, view.t0, view.t1, plotWidth);
      strokeSeries(points, channel, left, panel.top, panel.height, panel.domainMin, panel.perUnit);
      var end = lastPoint(points);
      if (end === end) ends.push({ channel: channel, y: tickY(panel, end) });
    });
    ctx.restore();
    if (panel.direct) drawDirectLabels(ends, left + plotWidth, gutter, panel);
  }

  function labelGutter(panels) {
    var widest = -1;
    ctx.font = LABEL_FONT;
    panels.forEach(function (panel) {
      if (!panel.direct) return;
      panel.channels.forEach(function (channel) {
        widest = Math.max(widest, ctx.measureText(channel.name).width);
      });
    });
    if (widest < 0) return MARGIN_RIGHT;
    return Math.min(Math.ceil(widest) + LEADER_PX + 8, Math.floor(cssWidth * 0.28), 160);
  }

  function tickColumnWidth(panels) {
    var widest = 0;
    ctx.font = AXIS_FONT;
    panels.forEach(function (panel) {
      panel.tickLabels.forEach(function (label) {
        widest = Math.max(widest, ctx.measureText(label).width);
      });
    });
    return Math.ceil(widest) + 10;
  }

  function showPanelTags(count) {
    var changed = count !== panelCount;
    panelCount = count;
    channels.forEach(function (channel) {
      var index = channel.enabled ? panelOf.get(channel.name) : undefined;
      var text = count > 1 && index !== undefined ? panelLetter(index) : '';
      if (text === channel.shownTag) return;
      channel.shownTag = text;
      channel.tagEl.textContent = text;
      channel.tagEl.title = text ? 'Panel ' + text : '';
      channel.tagEl.hidden = !text;
    });
    if (changed) updateChartLabel();
    // Stacked panels need the room, where the page gives the plot a fixed height.
    plot.dataset.panels = String(Math.max(1, count));
  }

  function draw() {
    if (!cssWidth || !cssHeight) return;
    var ratio = window.devicePixelRatio || 1;
    if (ratio !== backingRatio) sizeBacking(ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    geometry = null;

    var note = source.message();
    if (note !== null) {
      if (note) drawMessage(note);
      return;
    }
    if (!channels.size) {
      drawMessage(source.emptyText);
      return;
    }
    var view = currentView();
    if (!view) {
      drawMessage('Waiting for samples');
      return;
    }
    var active = [];
    channels.forEach(function (channel) {
      if (channel.enabled) active.push(channel);
    });
    if (!active.length) {
      showPanelTags(0);
      drawMessage('No channels selected');
      return;
    }
    if (view.end <= view.start) {
      drawMessage('No samples held for this window');
      return;
    }

    var panels = groupIntoPanels(active, view);
    showPanelTags(panels.length);
    layOutPanels(panels);
    var left = tickColumnWidth(panels);
    var gutter = labelGutter(panels);
    var plotWidth = Math.max(1, cssWidth - left - gutter);
    var stacked = panels.length > 1;

    panels.forEach(function (panel) {
      drawPanelFrame(panel, left, plotWidth, stacked);
    });
    var lowest = panels[panels.length - 1];
    var stackTop = panels[0].top;
    var stackBottom = lowest.top + lowest.height;
    drawTimeAxis(view, left, plotWidth, stackBottom + 6);
    panels.forEach(function (panel) {
      drawPanelSeries(panel, view, left, plotWidth, gutter);
    });

    geometry = {
      left: left,
      top: stackTop,
      width: plotWidth,
      height: stackBottom - stackTop,
      t0: view.t0,
      t1: view.t1,
      start: view.start,
      end: view.end
    };
  }

  function drawDirectLabels(ends, right, gutter, panel) {
    var placed = layoutLabels(
      ends.map(function (end) { return end.y; }),
      LABEL_SPACING,
      panel.top,
      panel.top + panel.height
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
      var text = withUnit(formatValue(readings.get(channel.name)), units.get(channel.name));
      if (text !== channel.shownValue) {
        channel.shownValue = text;
        channel.valueEl.textContent = text;
      }
    });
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
      item.value.textContent = withUnit(
        formatValue(readingAt(channel.column, row)),
        units.get(channel.name)
      );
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

  function downloadCsv() {
    var names = Array.from(channels.keys());
    var blob = new Blob([toCsv(times, names, columns, breaks)], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = csvFilename(source.sessionId, new Date());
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

  // The right edge stops at the newest row and the legend stops with it. Which
  // gesture asks for that is the layer's business.
  function hold(on) {
    pinnedEdge = on ? times[times.length - 1] : null;
    frozenLatest = on ? new Map(latest) : null;
    markChart();
  }

  // A saved report leaves the button out when its points are not raw readings.
  if (csvButton) csvButton.addEventListener('click', downloadCsv);
  splitButton.setAttribute('aria-pressed', String(splitChannels));
  splitButton.addEventListener('click', function () {
    splitChannels = !splitChannels;
    splitButton.setAttribute('aria-pressed', String(splitChannels));
    saveSplit();
    panelOf = new Map();
    markChart();
  });
  windowButtons.forEach(function (button) {
    button.addEventListener('click', function () {
      windowMs = Number(button.dataset.window);
      windowButtons.forEach(function (other) {
        other.setAttribute('aria-pressed', String(other === button));
      });
      panelOf = new Map();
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

  return {
    addChannel: ensureChannel,
    addSamples: addSamples,
    addBreak: addBreak,
    setUnits: setUnits,
    hold: hold,
    redraw: markChart,
    hasData: hasData,
    channelCount: function () { return channels.size; },
    sampleCount: function () { return times.length - breakRows; },
    trimmedRows: function () { return trimmedRows; }
  };
}
`;
