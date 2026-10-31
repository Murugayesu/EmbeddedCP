/**
 * The chart's markup and styles, shared by the live page and a saved report.
 *
 * `CHART_CLIENT` finds its elements by the ids here, so the two travel together:
 * a page gets the chart by placing these pieces and starting the client. The
 * palette is the validated one from the chart rules, and the series order must
 * not change, because colour identity depends on it.
 */

export const CHART_STYLE = `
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
  padding: 16px;
  background: var(--page);
  color: var(--ink);
  font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
}
h1, h2 { margin: 0; }
h1 { font-size: 15px; font-weight: 600; }
h2 { font-size: 13px; font-weight: 600; }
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
.segments button[aria-pressed="true"], button.toggle[aria-pressed="true"] {
  background: var(--ink);
  border-color: var(--ink);
  color: var(--surface);
  font-weight: 600;
}
.stat { color: var(--secondary); font-variant-numeric: tabular-nums; }
.note { color: var(--ink); }
.chart-panel, .log-panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  min-width: 0;
}
.chart-panel { display: flex; padding: 12px; gap: 16px; }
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
  flex: 0 0 240px;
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
.panel-tag {
  flex: none;
  min-width: 16px;
  padding: 0 3px;
  border: 1px solid var(--border);
  border-radius: 3px;
  color: var(--secondary);
  font-size: 11px;
  line-height: 14px;
  text-align: center;
}
.name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.value {
  flex: none;
  max-width: 60%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.log-panel { display: flex; flex-direction: column; padding: 10px 12px; gap: 6px; }
.log {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.sprite { position: absolute; width: 0; height: 0; }
@media (max-width: 719px) {
  body { padding: 12px 16px; }
  .chart-panel { flex: none; flex-direction: column; gap: 8px; }
  .plot { flex: none; height: 320px; }
  .plot[data-panels="2"] { height: 400px; }
  .plot[data-panels="3"] { height: 480px; }
  .plot[data-panels="4"] { height: 560px; }
  .legend { flex: none; max-height: 210px; }
}
@media (pointer: coarse) {
  button { min-height: 44px; }
  .legend label { min-height: 40px; }
}
`;

/** Buttons rather than a dropdown: three choices, always visible, one press each. */
export function windowSelector(defaultMs: 0 | 10_000 | 60_000): string {
  const choices: Array<[number, string]> = [
    [10_000, '10 s'],
    [60_000, '1 min'],
    [0, 'All'],
  ];
  const buttons = choices.map(
    ([ms, label]) =>
      `<button type="button" data-window="${ms}" aria-pressed="${ms === defaultMs}">${label}</button>`,
  );
  return `<div class="segments" role="group" aria-label="Time window">
${buttons.join('\n')}
</div>`;
}

/** The client sets the pressed state, because the viewer's choice is stored there. */
export const SPLIT_BUTTON =
  '<button type="button" class="toggle" id="split" aria-pressed="false">Split channels</button>';

export const CHART_MARKUP = `<section class="chart-panel" aria-label="Chart">
<div class="plot" id="plot">
<canvas id="chart" role="img" tabindex="0" aria-label="Line chart"></canvas>
<div class="crosshair" id="crosshair" hidden></div>
<div class="tooltip" id="tooltip" hidden>
<div class="tip-time" id="tip-time"></div>
<div id="tip-rows"></div>
</div>
</div>
<ul class="legend" id="legend" aria-label="Channels"></ul>
</section>`;
