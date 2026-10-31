import { describe, expect, it } from 'vitest';
import { CHART_CLIENT } from '../../../../src/core/dashboard/chart-client.js';
import { CHART_LIB, renderPage } from '../../../../src/core/dashboard/page.js';

interface Range {
  min: number;
  max: number;
}
interface Extent {
  lo: number;
  hi: number;
}
interface Points {
  x: number[];
  y: number[];
}
interface ChartLib {
  niceTicks(min: number, max: number, count?: number): number[];
  decimate(
    times: number[],
    values: number[],
    start: number,
    end: number,
    t0: number,
    t1: number,
    width: number,
  ): Points;
  lowerBound(values: number[], target: number, from?: number, to?: number): number;
  toCsv(
    times: number[],
    channels: string[],
    columns: Map<string, number[]>,
    breaks?: number[],
  ): string;
  csvCell(value: unknown): string;
  formatValue(value: unknown, step?: number): string;
  stripAnsi(text: string): string;
  autoRange(columns: number[][], start: number, end: number): Range;
  readingAt(column: number[], row: number): number;
  viewStart(edge: number, first: number, windowMs: number, live: boolean): number;
  formatTicks(ticks: number[]): string[];
  layoutLabels(positions: number[], spacing: number, top: number, bottom: number): number[];
  timeTicks(spanMs: number, width: number): Array<{ offset: number; label: string }>;
  formatClock(ms: number): string;
  csvFilename(sessionId: string, date: Date): string;
  columnExtent(column: number[], start: number, end: number): Extent;
  peakMagnitude(extent: Extent): number;
  rangeOf(extents: Extent[]): Range;
  assignPanels(
    magnitudes: Map<string, number>,
    previous?: Map<string, number>,
    options?: { split: boolean },
  ): Map<string, number>;
  panelLetter(index: number): string;
  sharedUnit(names: string[], units: Map<string, string>): string;
  withUnit(text: string, unit?: string): string;
  formatLocalTime(ms: number): string;
  formatDuration(ms: number): string;
  cleanLine(text: string): string;
}

const lib = new Function(
  `${CHART_LIB}; return { niceTicks, decimate, lowerBound, toCsv, csvCell, formatValue, stripAnsi, autoRange, readingAt, viewStart, formatTicks, layoutLabels, timeTicks, formatClock, csvFilename, columnExtent, peakMagnitude, rangeOf, assignPanels, panelLetter, sharedUnit, withUnit, formatLocalTime, formatDuration, cleanLine };`,
)() as ChartLib;

const NONCE = 'abc123NONCE';
const page = renderPage({ nonce: NONCE, sessionId: 'session-1' });

function scriptOf(html: string): string {
  const match = /<script nonce="[^"]*">([\s\S]*)<\/script>/.exec(html);
  if (!match?.[1]) throw new Error('no script in page');
  return match[1];
}

function hasRealSpike(points: Points, value: number): boolean {
  return points.y.includes(value);
}

describe('lowerBound', () => {
  it('finds the first index at or after the target', () => {
    expect(lib.lowerBound([1, 3, 5, 7], 5)).toBe(2);
    expect(lib.lowerBound([1, 3, 5, 7], 4)).toBe(2);
  });

  it('lands on the first of equal timestamps', () => {
    expect(lib.lowerBound([1, 2, 2, 2, 3], 2)).toBe(1);
  });

  it('handles targets outside the data and an empty array', () => {
    expect(lib.lowerBound([1, 2], 0)).toBe(0);
    expect(lib.lowerBound([1, 2], 9)).toBe(2);
    expect(lib.lowerBound([], 1)).toBe(0);
  });

  it('honours the bounds it is given', () => {
    expect(lib.lowerBound([1, 2, 3, 4, 5], 1, 2, 4)).toBe(2);
    expect(lib.lowerBound([1, 2, 3, 4, 5], 9, 2, 4)).toBe(4);
  });
});

describe('niceTicks', () => {
  it('covers the range with round numbers', () => {
    const ticks = lib.niceTicks(0, 10, 5);
    expect(ticks).toEqual([0, 2, 4, 6, 8, 10]);
  });

  it('extends past a range that does not land on a tick', () => {
    const ticks = lib.niceTicks(3.2, 97.1, 5);
    expect(ticks[0]).toBeLessThanOrEqual(3.2);
    expect(ticks[ticks.length - 1]).toBeGreaterThanOrEqual(97.1);
  });

  it('leaves no binary noise in decimal ticks', () => {
    for (const tick of lib.niceTicks(0, 0.5, 5)) {
      expect(String(tick).length).toBeLessThan(6);
    }
  });

  it('gives a flat signal a real range rather than dividing by zero', () => {
    const ticks = lib.niceTicks(5, 5, 5);
    expect(ticks.length).toBeGreaterThan(1);
    expect(ticks[0]).toBeLessThan(5);
    expect(ticks[ticks.length - 1]).toBeGreaterThan(5);
    expect(lib.niceTicks(0, 0, 5).length).toBeGreaterThan(1);
  });

  it('accepts a reversed range', () => {
    expect(lib.niceTicks(10, 0, 5)).toEqual(lib.niceTicks(0, 10, 5));
  });

  it('survives ranges at the edges of a double', () => {
    expect(lib.niceTicks(Number.NaN, 1, 5)).toEqual([]);
    expect(lib.niceTicks(0, Number.POSITIVE_INFINITY, 5)).toEqual([]);
    expect(lib.niceTicks(-1e308, 1e308, 5)).toEqual([-1e308, 1e308]);
    const close = lib.niceTicks(1e16, 1e16 + 2, 5);
    expect(new Set(close).size).toBe(close.length);
  });
});

describe('autoRange', () => {
  it('pads the visible range', () => {
    const { min, max } = lib.autoRange([[-10, 10]], 0, 2);
    expect(min).toBeLessThan(-10);
    expect(max).toBeGreaterThan(10);
  });

  it('reads only the requested rows', () => {
    const { max } = lib.autoRange([[1000, 1, 2, 1000]], 1, 3);
    expect(max).toBeLessThan(1000);
  });

  it('spans every column', () => {
    const { min, max } = lib.autoRange(
      [
        [-50, 1],
        [2, 60],
      ],
      0,
      2,
    );
    expect(min).toBeLessThan(-50);
    expect(max).toBeGreaterThan(60);
  });

  it('gives a flat signal a non-zero span, including flat at zero', () => {
    for (const value of [5, 0, -3]) {
      const { min, max } = lib.autoRange([[value, value, value]], 0, 3);
      expect(max).toBeGreaterThan(min);
      expect(min).toBeLessThan(value);
      expect(max).toBeGreaterThan(value);
    }
  });

  it('falls back to a usable range when there is nothing to scale', () => {
    expect(lib.autoRange([], 0, 0)).toEqual({ min: 0, max: 1 });
    expect(lib.autoRange([[1, 2]], 1, 1)).toEqual({ min: 0, max: 1 });
    expect(lib.autoRange([[Number.NaN, Number.NaN]], 0, 2)).toEqual({ min: 0, max: 1 });
  });

  it('ignores NaN between real values', () => {
    const { min, max } = lib.autoRange([[Number.NaN, 4, Number.NaN, 8]], 0, 4);
    expect(min).toBeGreaterThanOrEqual(0);
    expect(max).toBeLessThan(9);
    expect(max).toBeGreaterThan(8);
  });

  it('does not pad an all-positive signal below zero', () => {
    expect(lib.autoRange([[0, 100]], 0, 2).min).toBe(0);
    expect(lib.autoRange([[-100, 0]], 0, 2).max).toBe(0);
  });
});

describe('columnExtent', () => {
  it('reads only the requested rows and skips what is not a reading', () => {
    const column = [1000, 2, Number.NaN, Number.POSITIVE_INFINITY, -5, 1000];
    expect(lib.columnExtent(column, 1, 5)).toEqual({ lo: -5, hi: 2 });
  });

  it('gives a peak of zero to a column with nothing in view', () => {
    expect(lib.peakMagnitude(lib.columnExtent([Number.NaN], 0, 1))).toBe(0);
    expect(lib.peakMagnitude(lib.columnExtent([], 0, 0))).toBe(0);
  });

  it('takes the peak by absolute value, so a negative signal scales the same', () => {
    expect(lib.peakMagnitude({ lo: -300, hi: 2 })).toBe(300);
  });

  it('scales a panel exactly as a scan of its columns would', () => {
    const a = [1, 4, 9];
    const b = [-2, 3, 6];
    const extents = [lib.columnExtent(a, 0, 3), lib.columnExtent(b, 0, 3)];
    expect(lib.rangeOf(extents)).toEqual(lib.autoRange([a, b], 0, 3));
  });
});

describe('assignPanels', () => {
  const magnitudes = (entries: Record<string, number>) => new Map(Object.entries(entries));
  const panels = (result: Map<string, number>) => new Set(result.values()).size;

  it('keeps everything in one panel when no adjacent pair is over 100x apart', () => {
    const result = lib.assignPanels(magnitudes({ a: 3, b: 25, c: 250 }));
    expect(panels(result)).toBe(1);
  });

  it('treats exactly 100x as the same panel, because the rule is more than', () => {
    expect(panels(lib.assignPanels(magnitudes({ a: 1, b: 100 })))).toBe(1);
  });

  it('splits above 100x and puts the larger scale first', () => {
    const result = lib.assignPanels(magnitudes({ small: 1, big: 101 }));
    expect(result.get('big')).toBe(0);
    expect(result.get('small')).toBe(1);
  });

  it('gives three scales three panels, and neighbours of one scale share', () => {
    const result = lib.assignPanels(magnitudes({ a: 0.01, b: 3, c: 25, d: 101_325 }));
    expect(panels(result)).toBe(3);
    expect(result.get('b')).toBe(result.get('c'));
    expect(result.get('d')).toBe(0);
    expect(result.get('a')).toBe(2);
  });

  it('chains through neighbours, because only adjacent gaps start a panel', () => {
    expect(panels(lib.assignPanels(magnitudes({ a: 1, b: 90, c: 8000 })))).toBe(1);
  });

  it('never goes past four panels, merging across the smallest gaps', () => {
    const result = lib.assignPanels(magnitudes({ a: 1, b: 300, c: 1e5, d: 1e8, e: 1e12, f: 1e17 }));
    expect(panels(result)).toBe(4);
    // The two smallest gaps are a to b and b to c, at 300x and 333x.
    expect(result.get('a')).toBe(result.get('b'));
    expect(result.get('b')).toBe(result.get('c'));
    expect(result.get('d')).not.toBe(result.get('c'));
    expect(result.get('e')).not.toBe(result.get('d'));
    expect(result.get('f')).not.toBe(result.get('e'));
  });

  it('puts a zero or no-data channel with its nearest neighbour, not on its own', () => {
    const result = lib.assignPanels(
      new Map([
        ['big', 1e6],
        ['small', 2],
        ['zero', 0],
        ['nodata', Number.NaN],
      ]),
    );
    expect(panels(result)).toBe(2);
    expect(result.get('zero')).toBe(result.get('small'));
    expect(result.get('nodata')).toBe(result.get('small'));
  });

  it('keeps one panel when nothing has a magnitude yet', () => {
    const result = lib.assignPanels(magnitudes({ a: 0, b: 0 }));
    expect([...result.values()]).toEqual([0, 0]);
  });

  it('holds a channel in place at 120x when previous says so', () => {
    const together = new Map([
      ['a', 0],
      ['b', 0],
    ]);
    expect(panels(lib.assignPanels(magnitudes({ a: 1, b: 120 }), together))).toBe(1);
  });

  it('keeps two panels apart at 120x when previous says so, as 100x is the way in', () => {
    const apart = new Map([
      ['a', 1],
      ['b', 0],
    ]);
    expect(panels(lib.assignPanels(magnitudes({ a: 1, b: 120 }), apart))).toBe(2);
  });

  it('lets a channel leave once it is past 150x', () => {
    const together = new Map([
      ['a', 0],
      ['b', 0],
    ]);
    expect(panels(lib.assignPanels(magnitudes({ a: 1, b: 151 }), together))).toBe(2);
  });

  it('lets a channel join once it is within 100x', () => {
    const apart = new Map([
      ['a', 1],
      ['b', 0],
    ]);
    expect(panels(lib.assignPanels(magnitudes({ a: 1, b: 99 }), apart))).toBe(1);
  });

  it('treats a channel it has not seen as outside any panel in the margin', () => {
    const seen = new Map([['a', 0]]);
    expect(panels(lib.assignPanels(magnitudes({ a: 1, b: 120 }), seen))).toBe(2);
  });

  it('keeps a channel in its panel while it has nothing to measure', () => {
    const previous = new Map([
      ['big', 0],
      ['gone', 0],
      ['small', 1],
    ]);
    const result = lib.assignPanels(magnitudes({ big: 1e6, gone: 0, small: 2 }), previous);
    expect(result.get('gone')).toBe(result.get('big'));
  });

  it('gives identical results for identical inputs, whatever order they arrive in', () => {
    const input = { a: 1, b: 120, c: 5e4, d: 5e4 };
    const reversed = new Map(Object.entries(input).reverse());
    const first = lib.assignPanels(new Map(Object.entries(input)));
    const again = lib.assignPanels(new Map(Object.entries(input)));
    expect([...again]).toEqual([...first]);
    expect(lib.assignPanels(reversed).get('c')).toBe(first.get('c'));
    expect(lib.assignPanels(reversed).get('d')).toBe(first.get('d'));
  });

  it('settles at once, so feeding a result back changes nothing', () => {
    const input = magnitudes({ a: 1, b: 120, c: 1e4, d: 2e6, e: 1e9, f: 1e13 });
    const first = lib.assignPanels(input, new Map());
    expect([...lib.assignPanels(input, first)]).toEqual([...first]);
  });

  it('survives magnitudes at the ends of a double', () => {
    const result = lib.assignPanels(magnitudes({ tiny: 1e-300, huge: 1e300 }));
    expect(panels(result)).toBe(2);
  });

  it('copes with a channel called __proto__', () => {
    const result = lib.assignPanels(magnitudes({ ['__proto__']: 1e6, other: 1 }));
    expect(result.get('__proto__')).toBe(0);
  });

  describe('when split is on', () => {
    const split = { split: true };

    it('gives each of three channels a panel, even of one scale', () => {
      const result = lib.assignPanels(magnitudes({ a0: 875, a1: 539, up: 527 }), new Map(), split);
      expect(panels(result)).toBe(3);
    });

    it('keeps channel order, so similar peaks cannot swap panels', () => {
      const before = lib.assignPanels(magnitudes({ a: 530, b: 527 }), new Map(), split);
      const after = lib.assignPanels(magnitudes({ a: 527, b: 530 }), new Map(), split);
      expect([...after]).toEqual([...before]);
    });

    it('gives six channels four panels through the same merge', () => {
      const result = lib.assignPanels(
        magnitudes({ a: 1, b: 2, c: 4, d: 8, e: 16, f: 1000 }),
        new Map(),
        split,
      );
      expect(panels(result)).toBe(4);
      expect(result.get('f')).toBe(0);
    });

    it('still gives four panels when several channels have no data', () => {
      const result = lib.assignPanels(
        magnitudes({ a: 0, b: 0, c: 0, d: 5, e: 7, f: 1000 }),
        new Map(),
        split,
      );
      expect(panels(result)).toBe(4);
    });

    it('gives a channel at zero its own panel, because the viewer asked for one each', () => {
      expect(panels(lib.assignPanels(magnitudes({ a: 0, b: 5 }), new Map(), split))).toBe(2);
    });

    it('leaves a single channel in one panel', () => {
      expect(panels(lib.assignPanels(magnitudes({ a: 5 }), new Map(), split))).toBe(1);
    });

    it('takes no notice of previous, so hysteresis cannot fight the choice', () => {
      const together = new Map([
        ['a', 0],
        ['b', 0],
      ]);
      expect(panels(lib.assignPanels(magnitudes({ a: 1, b: 120 }), together, split))).toBe(2);
    });

    it('returns to the automatic rule when turned off', () => {
      const input = magnitudes({ a: 875, b: 539, c: 527 });
      expect(panels(lib.assignPanels(input, new Map(), split))).toBe(3);
      expect(panels(lib.assignPanels(input, new Map(), { split: false }))).toBe(1);
    });
  });
});

describe('panelLetter', () => {
  it('names panels A to D for the legend', () => {
    expect([0, 1, 2, 3].map(lib.panelLetter)).toEqual(['A', 'B', 'C', 'D']);
  });
});

describe('units', () => {
  const units = new Map([
    ['t1', '°C'],
    ['t2', '°C'],
    ['p', 'kPa'],
  ]);

  it('claims a unit on an axis only when every channel shares it', () => {
    expect(lib.sharedUnit(['t1', 't2'], units)).toBe('°C');
    expect(lib.sharedUnit(['t1', 'p'], units)).toBe('');
  });

  it('claims nothing when one channel has no unit, wherever it sits', () => {
    expect(lib.sharedUnit(['t1', 'none'], units)).toBe('');
    expect(lib.sharedUnit(['none', 't1'], units)).toBe('');
    expect(lib.sharedUnit(['none'], units)).toBe('');
  });

  it('puts the unit after a value', () => {
    expect(lib.withUnit('21.5', '°C')).toBe('21.5 °C');
  });

  it('adds nothing to a value with no unit, or to the no-value mark', () => {
    expect(lib.withUnit('21.5')).toBe('21.5');
    expect(lib.withUnit('21.5', '')).toBe('21.5');
    expect(lib.withUnit('—', '°C')).toBe('—');
  });
});

describe('formatLocalTime', () => {
  it('writes local time in a fixed layout with the UTC offset', () => {
    const date = new Date(2026, 0, 2, 3, 4, 5, 6);
    const text = lib.formatLocalTime(date.getTime());
    expect(text.startsWith('2026-01-02 03:04:05.006 UTC')).toBe(true);
    expect(text).toMatch(/UTC[+-]\d\d:\d\d$/);
  });

  it('states an offset that actually recovers the instant', () => {
    const ms = Date.UTC(2026, 6, 1, 12, 0, 0);
    const match = /^(\d+)-(\d+)-(\d+) (\d+):(\d+):(\d+)\.(\d+) UTC([+-])(\d+):(\d+)$/.exec(
      lib.formatLocalTime(ms),
    );
    if (!match) throw new Error('unexpected time format');
    const [, y, mo, d, h, mi, s, ms3, sign, oh, om] = match;
    const shift = (Number(oh) * 60 + Number(om)) * (sign === '-' ? -1 : 1);
    const wall = Date.UTC(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(s),
      Number(ms3),
    );
    expect(wall - shift * 60_000).toBe(ms);
  });

  it('returns nothing for a time a Date cannot hold', () => {
    expect(lib.formatLocalTime(Number.NaN)).toBe('');
  });
});

describe('formatDuration', () => {
  it('reads in the units a person would say', () => {
    expect(lib.formatDuration(250)).toBe('250 ms');
    expect(lib.formatDuration(12_300)).toBe('12.3 s');
    expect(lib.formatDuration(125_000)).toBe('2 min 5 s');
    expect(lib.formatDuration(3_723_400)).toBe('1 h 2 min 3.4 s');
  });

  it('carries when rounding reaches a whole minute', () => {
    expect(lib.formatDuration(59_960)).toBe('1 min 0 s');
  });

  it('says nothing for a span that makes no sense', () => {
    expect(lib.formatDuration(-1)).toBe('');
    expect(lib.formatDuration(Number.NaN)).toBe('');
  });
});

describe('the time span of a view', () => {
  it('fits a short finished run instead of crushing it into the right edge', () => {
    expect(lib.viewStart(1030, 1000, 0, false)).toBe(1000);
  });

  it('keeps a minimum span while live, so the axis does not jump', () => {
    expect(lib.viewStart(1030, 1000, 0, true)).toBe(30);
  });

  it('never gives a finished view of one sample a zero span', () => {
    expect(lib.viewStart(1000, 1000, 0, false)).toBeLessThan(1000);
  });

  it('honours a chosen window in both modes', () => {
    expect(lib.viewStart(60_000, 0, 10_000, false)).toBe(50_000);
    expect(lib.viewStart(60_000, 0, 10_000, true)).toBe(50_000);
  });
});

describe('a board printing one channel per line', () => {
  // Each row holds one channel, so the other's cell is absent rather than bad.
  const count = 400;
  const times = Array.from({ length: count }, (_, i) => i);
  const a = times.map((i) => (i % 2 === 0 ? i : Number.POSITIVE_INFINITY));
  const b = times.map((i) => (i % 2 === 1 ? -i : Number.POSITIVE_INFINITY));

  it('draws one unbroken line, because a missing reading is not a gap', () => {
    const points = lib.decimate(times, a, 0, count, 0, count, 2000);
    expect(points.y.length).toBeGreaterThan(100);
    expect(points.y.some((y) => Number.isNaN(y))).toBe(false);
    expect(points.y.some((y) => y === Number.POSITIVE_INFINITY)).toBe(false);
  });

  it('still lifts the pen where the board reported nan', () => {
    const bad = a.slice();
    bad[200] = Number.NaN;
    const points = lib.decimate(times, bad, 0, count, 0, count, 2000);
    expect(points.y.filter((y) => Number.isNaN(y))).toHaveLength(1);
  });

  it('scales the axis from the readings alone', () => {
    const range = lib.autoRange([a, b], 0, count);
    expect(Number.isFinite(range.max)).toBe(true);
    expect(range.max).toBeLessThan(500);
    expect(range.min).toBeLessThan(-300);
  });

  it('reads the reading in force at a row that lacks the channel', () => {
    expect(lib.readingAt(a, 11)).toBe(10);
    expect(lib.readingAt(a, 10)).toBe(10);
    expect(lib.readingAt([Number.POSITIVE_INFINITY, 1], 0)).toBeNaN();
  });

  it('does not carry a reading across a reported nan', () => {
    expect(lib.readingAt([5, Number.NaN, Number.POSITIVE_INFINITY], 2)).toBeNaN();
  });

  it('leaves a missing reading empty in the CSV rather than writing Infinity', () => {
    const csv = lib.toCsv([1, 2], ['a'], new Map([['a', [7, Number.POSITIVE_INFINITY]]]));
    expect(csv).not.toContain('Infinity');
    expect(csv.split('\r\n')[2]?.endsWith(',')).toBe(true);
  });
});

describe('decimate', () => {
  const ramp = (count: number) => Array.from({ length: count }, (_, i) => i);

  it('keeps a one-sample spike in a dense series', () => {
    const count = 200_000;
    const values = new Array<number>(count).fill(1);
    values[123_456] = 9000;
    values[77_777] = -9000;
    const points = lib.decimate(ramp(count), values, 0, count, 0, count, 300);
    expect(hasRealSpike(points, 9000)).toBe(true);
    expect(hasRealSpike(points, -9000)).toBe(true);
  });

  it('emits a bounded number of points per column', () => {
    const count = 200_000;
    const values = ramp(count).map((i) => Math.sin(i));
    const points = lib.decimate(ramp(count), values, 0, count, 0, count, 300);
    expect(points.y.length).toBeLessThanOrEqual(301 * 4);
  });

  it('stays bounded when NaN alternates with data', () => {
    const count = 200_000;
    const values = ramp(count).map((i) => (i % 2 ? Number.NaN : i));
    const points = lib.decimate(ramp(count), values, 0, count, 0, count, 300);
    expect(points.y.length).toBeLessThanOrEqual(301 * 8);
  });

  it('keeps time order inside a column so the line does not double back', () => {
    const points = lib.decimate([0, 1, 2, 3, 4], [5, 9, 1, 7, 6], 0, 5, 0, 1000, 1);
    expect(points.y).toEqual([5, 9, 1, 6]);
    for (let i = 1; i < points.x.length; i++) {
      expect(points.x[i]).toBeGreaterThanOrEqual(points.x[i - 1] ?? 0);
    }
  });

  it('passes sparse data through untouched', () => {
    const points = lib.decimate([0, 10, 20], [1, 2, 3], 0, 3, 0, 20, 200);
    expect(points.x).toEqual([0, 100, 200]);
    expect(points.y).toEqual([1, 2, 3]);
  });

  it('lifts the pen at a NaN row', () => {
    const points = lib.decimate([0, 10, 20, 30], [1, 2, Number.NaN, 4], 0, 4, 0, 30, 300);
    expect(points.y[0]).toBe(1);
    expect(points.y[1]).toBe(2);
    expect(points.y[2]).toBeNaN();
    expect(points.y[3]).toBe(4);
  });

  it('still breaks when the NaN falls inside a dense column', () => {
    const values = [1, 2, Number.NaN, 4, 5];
    const points = lib.decimate([0, 1, 2, 3, 4], values, 0, 5, 0, 1000, 1);
    expect(points.y.some(Number.isNaN)).toBe(true);
    expect(points.y).toContain(1);
    expect(points.y).toContain(5);
  });

  it('leaves a lone point between gaps on its own, so it can be drawn as a dot', () => {
    const nan = Number.NaN;
    const points = lib.decimate([0, 10, 20], [nan, 7, nan], 0, 3, 0, 20, 200);
    const index = points.y.indexOf(7);
    expect(Number.isNaN(points.y[index - 1] ?? Number.NaN)).toBe(true);
    expect(Number.isNaN(points.y[index + 1] ?? Number.NaN)).toBe(true);
  });

  it('returns nothing drawable for NaN-only data and for an empty range', () => {
    const nan = Number.NaN;
    const drawable = lib.decimate([0, 1], [nan, nan], 0, 2, 0, 1, 100).y;
    expect(drawable.filter((y) => !Number.isNaN(y))).toEqual([]);
    expect(lib.decimate([], [], 0, 0, 0, 1, 100)).toEqual({ x: [], y: [] });
  });

  it('does not divide by zero on a zero-width time range', () => {
    const points = lib.decimate([5, 5], [1, 2], 0, 2, 5, 5, 100);
    expect(points.x.every(Number.isFinite)).toBe(true);
  });
});

describe('layoutLabels', () => {
  it('leaves labels alone when they already clear each other', () => {
    expect(lib.layoutLabels([10, 50, 90], 16, 0, 100)).toEqual([10, 50, 90]);
  });

  it('separates colliding labels and keeps them in order', () => {
    const placed = lib.layoutLabels([50, 51, 52], 16, 0, 200);
    expect(placed[1]).toBeCloseTo(51);
    expect((placed[1] ?? 0) - (placed[0] ?? 0)).toBeCloseTo(16);
    expect((placed[2] ?? 0) - (placed[1] ?? 0)).toBeCloseTo(16);
  });

  it('keeps the result in input order', () => {
    const placed = lib.layoutLabels([90, 10], 16, 0, 100);
    expect(placed).toEqual([90, 10]);
  });

  it('stays inside the plot at both ends', () => {
    const low = lib.layoutLabels([99, 100], 16, 0, 100);
    expect(Math.max(...low)).toBeLessThanOrEqual(100);
    const high = lib.layoutLabels([0, 1], 16, 0, 100);
    expect(Math.min(...high)).toBeGreaterThanOrEqual(0);
  });
});

describe('formatValue', () => {
  it('shows a placeholder for anything without a value', () => {
    for (const value of [Number.NaN, undefined, null, Number.POSITIVE_INFINITY]) {
      expect(lib.formatValue(value)).toBe('—');
    }
  });

  it('rounds readings to six significant digits', () => {
    expect(lib.formatValue(1.23456789)).toBe('1.23457');
    expect(lib.formatValue(0.00123456789)).toBe('0.00123457');
  });

  it('never rounds a large integer, because a counter must read true', () => {
    expect(lib.formatValue(1234567)).toBe('1,234,567');
  });

  it('keeps the sign and groups only the integer part', () => {
    expect(lib.formatValue(-1234.5)).toBe('-1,234.5');
    expect(lib.formatValue(1000.25)).toBe('1,000.25');
  });

  it('falls back to exponent form at the extremes', () => {
    expect(lib.formatValue(1.5e20)).toBe('1.50e+20');
    expect(lib.formatValue(0.00001)).toBe('1.00e-5');
  });

  it('takes its precision from a tick step', () => {
    expect(lib.formatValue(1, 0.5)).toBe('1.0');
    expect(lib.formatValue(2.5, 0.25)).toBe('2.50');
    expect(lib.formatValue(0, 0.5)).toBe('0');
  });
});

describe('formatTicks', () => {
  it('prints in full under ten thousand', () => {
    expect(lib.formatTicks([0, 2000, 4000])).toEqual(['0', '2,000', '4,000']);
  });

  it('compacts an axis that reaches ten thousand, in one style', () => {
    expect(lib.formatTicks([0, 10000, 20000])).toEqual(['0', '10K', '20K']);
    expect(lib.formatTicks([0, 2_000_000])).toEqual(['0', '2M']);
  });

  it('does not compact a narrow band around a large value', () => {
    expect(lib.formatTicks([1_000_000, 1_000_000.5])).toEqual(['1,000,000.0', '1,000,000.5']);
  });

  it('keeps every tick at the precision of the step', () => {
    expect(lib.formatTicks([0, 0.5, 1])).toEqual(['0', '0.5', '1.0']);
  });
});

describe('timeTicks', () => {
  it('labels relative to the right edge', () => {
    const labels = lib.timeTicks(10_000, 640).map((tick) => tick.label);
    expect(labels[0]).toBe('now');
    expect(labels).toContain('-5 s');
    expect(labels).toContain('-10 s');
  });

  it('switches unit on long spans', () => {
    expect(lib.timeTicks(3_600_000, 640).map((t) => t.label)).toContain('-10 min');
    expect(lib.timeTicks(86_400_000, 640).map((t) => t.label)).toContain('-12 h');
  });

  it('keeps ticks far enough apart at narrow widths', () => {
    const ticks = lib.timeTicks(60_000, 200);
    expect(ticks.length).toBeLessThanOrEqual(4);
  });

  it('copes with an empty span', () => {
    expect(lib.timeTicks(0, 640)).toEqual([{ offset: 0, label: 'now' }]);
  });
});

describe('formatClock', () => {
  it('pads every field and keeps the milliseconds', () => {
    const date = new Date(2026, 0, 2, 3, 4, 5, 6);
    expect(lib.formatClock(date.getTime())).toBe('03:04:05.006');
  });

  it('returns nothing for a time a Date cannot hold', () => {
    expect(lib.formatClock(Number.NaN)).toBe('');
  });
});

describe('csvCell', () => {
  it('writes numbers plainly, including negatives', () => {
    expect(lib.csvCell(12.5)).toBe('12.5');
    expect(lib.csvCell(-3.2)).toBe('-3.2');
    expect(lib.csvCell(0)).toBe('0');
  });

  it('writes an empty cell for missing data', () => {
    expect(lib.csvCell(Number.NaN)).toBe('');
    expect(lib.csvCell(null)).toBe('');
    expect(lib.csvCell(undefined)).toBe('');
  });

  it('leaves ordinary text alone', () => {
    expect(lib.csvCell('temp')).toBe('temp');
  });

  it('quotes commas, quotes and newlines per RFC 4180', () => {
    expect(lib.csvCell('a,b')).toBe('"a,b"');
    expect(lib.csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(lib.csvCell('two\nlines')).toBe('"two\nlines"');
    expect(lib.csvCell('two\r\nlines')).toBe('"two\r\nlines"');
  });

  it('neutralises spreadsheet formulas in text', () => {
    expect(lib.csvCell('=cmd|calc')).toBe("'=cmd|calc");
    expect(lib.csvCell('+1')).toBe("'+1");
    expect(lib.csvCell('-1')).toBe("'-1");
    expect(lib.csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(lib.csvCell('\tcmd')).toBe("'\tcmd");
  });

  it('quotes a neutralised cell that also needs quoting', () => {
    expect(lib.csvCell('\rcmd')).toBe('"\'\rcmd"');
    expect(lib.csvCell('=1,2')).toBe('"\'=1,2"');
    expect(lib.csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
  });
});

describe('toCsv', () => {
  const t0 = Date.UTC(2026, 0, 1, 0, 0, 0, 500);
  const iso = '2026-01-01T00:00:00.500Z';

  it('writes the header, a row per sample and CRLF endings', () => {
    const csv = lib.toCsv(
      [t0],
      ['a', 'b'],
      new Map([
        ['a', [1]],
        ['b', [-2]],
      ]),
    );
    expect(csv).toBe(`t_ms,iso_time,a,b\r\n${t0},${iso},1,-2\r\n`);
  });

  it('leaves a cell empty for a missing value', () => {
    const csv = lib.toCsv(
      [t0],
      ['a', 'b'],
      new Map([
        ['a', [Number.NaN]],
        ['b', [2]],
      ]),
    );
    expect(csv.split('\r\n')[1]).toBe(`${t0},${iso},,2`);
  });

  it('skips break rows, which are not samples', () => {
    const csv = lib.toCsv([t0, t0, t0 + 1], ['a'], new Map([['a', [1, Number.NaN, 2]]]), [0, 1, 0]);
    expect(csv.trimEnd().split('\r\n')).toHaveLength(3);
  });

  it('keeps a real sample whose every value is missing', () => {
    const csv = lib.toCsv([t0, t0 + 1], ['a'], new Map([['a', [1, Number.NaN]]]), [0, 0]);
    expect(csv.trimEnd().split('\r\n')).toHaveLength(3);
  });

  it('neutralises a hostile channel name in the header', () => {
    const csv = lib.toCsv([t0], ['=cmd|x'], new Map([['=cmd|x', [1]]]));
    expect(csv.split('\r\n')[0]).toBe("t_ms,iso_time,'=cmd|x");
  });

  it('handles a channel named __proto__', () => {
    const csv = lib.toCsv([t0], ['__proto__'], new Map([['__proto__', [7]]]));
    expect(csv).toContain('t_ms,iso_time,__proto__\r\n');
    expect(csv).toContain(`${iso},7\r\n`);
  });

  it('writes a header alone when there are no rows', () => {
    expect(lib.toCsv([], ['a'], new Map([['a', []]]))).toBe('t_ms,iso_time,a\r\n');
  });

  it('survives a timestamp a Date cannot hold', () => {
    const csv = lib.toCsv([8.64e15 + 1], ['a'], new Map([['a', [1]]]));
    expect(csv.split('\r\n')[1]).toBe('8640000000000001,,1');
  });
});

describe('csvFilename', () => {
  const date = new Date(2026, 10, 1, 9, 8, 7);

  it('stamps local time', () => {
    expect(lib.csvFilename('session-1', date)).toBe('telemetry-session-1-20261101-090807.csv');
  });

  it('reduces the id to safe characters', () => {
    expect(lib.csvFilename('../../etc/passwd', date)).toBe(
      'telemetry-etc_passwd-20261101-090807.csv',
    );
    expect(lib.csvFilename('<img src=x>', date)).toBe('telemetry-img_src_x-20261101-090807.csv');
  });

  it('never leaves the id empty', () => {
    expect(lib.csvFilename('///', date)).toBe('telemetry-session-20261101-090807.csv');
  });
});

describe('stripAnsi', () => {
  it('removes colour codes', () => {
    expect(lib.stripAnsi('\u001b[31mred\u001b[0m plain')).toBe('red plain');
    expect(lib.stripAnsi('\u001b[1;38;5;196mbold\u001b[m')).toBe('bold');
  });

  it('removes cursor movement and title sequences', () => {
    expect(lib.stripAnsi('\u001b[2Khello')).toBe('hello');
    expect(lib.stripAnsi('\u001b]0;title\u0007after')).toBe('after');
    expect(lib.stripAnsi('\u001b]0;title\u001b\\after')).toBe('after');
  });

  it('drops a sequence cut off at the end of a line', () => {
    expect(lib.stripAnsi('text\u001b[3')).toBe('text');
    expect(lib.stripAnsi('text\u001b')).toBe('text');
  });

  it('drops stray control characters but keeps tabs', () => {
    expect(lib.stripAnsi('a\tb\r\u0000c')).toBe('a\tbc');
  });

  it('leaves plain text and brackets alone', () => {
    expect(lib.stripAnsi('I (123) wifi: [ok]')).toBe('I (123) wifi: [ok]');
  });
});

describe('cleanLine', () => {
  const FFFD = '\uFFFD';

  it('shrinks a run of binary noise to a count and keeps the text beside it', () => {
    const noise = `${FFFD.repeat(40)}\u0085\u0090${FFFD.repeat(20)}`;
    const cleaned = lib.cleanLine(`${noise} ready`);
    expect(cleaned).toBe(`${FFFD}×62 ready`);
  });

  it('marks control characters rather than dropping them, and keeps tabs', () => {
    expect(lib.cleanLine('a\u0001b\tc\u0085d')).toBe(`a${FFFD}b\tc${FFFD}d`);
    expect(lib.cleanLine('\u0000\u0001\u0002\u0003')).toBe(`${FFFD}×4`);
  });

  it('leaves one or two replacement characters as they are', () => {
    expect(lib.cleanLine(`a${FFFD}b${FFFD}${FFFD}c`)).toBe(`a${FFFD}b${FFFD}${FFFD}c`);
  });

  it('leaves ordinary text untouched, including non-ASCII', () => {
    for (const text of ['21.5°C', '3 µs', 'I (123) wifi: [ok]', 'Ω ümlaut 日本語 ×2', '']) {
      expect(lib.cleanLine(text)).toBe(text);
    }
  });

  it('changes an ANSI colour line only by what stripAnsi removed', () => {
    expect(lib.cleanLine(lib.stripAnsi('\u001b[31mtemp 21.5°C\u001b[0m'))).toBe('temp 21.5°C');
  });

  it('turns a realistic reset burst into something readable after stripAnsi', () => {
    const burst = `\u0000\u00ff${FFFD}${FFFD}\u0001${FFFD}\u0091${FFFD}${FFFD}Booting`;
    expect(lib.cleanLine(lib.stripAnsi(burst))).toBe(`ÿ${FFFD}×6Booting`);
  });

  it('stays linear on a very long line', () => {
    const line = `${FFFD}\u0001x`.repeat(700_000);
    const started = performance.now();
    const cleaned = lib.cleanLine(line);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(cleaned.length).toBe(line.length);
  });

  it('runs the same way on a solid run of that size', () => {
    const line = FFFD.repeat(2_000_000);
    const started = performance.now();
    expect(lib.cleanLine(line)).toBe(`${FFFD}×2000000`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('renderPage', () => {
  it('puts the nonce on the one script and the one style', () => {
    expect(page.match(/<script\b/g)).toHaveLength(1);
    expect(page.match(/<style\b/g)).toHaveLength(1);
    expect(page).toContain(`<script nonce="${NONCE}">`);
    expect(page).toContain(`<style nonce="${NONCE}">`);
  });

  it('embeds the shared chart unchanged, so a chart fix cannot miss the page', () => {
    expect(page).toContain(CHART_LIB);
    expect(page).toContain(CHART_CLIENT);
  });

  it('declares an inline favicon so the browser does not request one', () => {
    expect(page).toContain('<link rel="icon" href="data:,">');
  });

  it('has no inline handlers or inline styles', () => {
    expect(page).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
    expect(page).not.toMatch(/\sstyle\s*=\s*["']/i);
  });

  it('loads nothing from outside the page', () => {
    expect(page).not.toMatch(/https?:\/\//);
    expect(page).not.toMatch(/<script[^>]*\ssrc\s*=/i);
    expect(page).not.toMatch(/<link[^>]*rel="stylesheet"/i);
    expect(page).not.toMatch(/@import|@font-face/i);
  });

  it('never uses innerHTML or anything like it', () => {
    expect(page).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it('fetches relative URLs only', () => {
    const script = scriptOf(page);
    expect(script).toContain("fetch('snapshot'");
    expect(script).toContain("'events?since='");
    expect(script).not.toMatch(/fetch\(['"]\//);
    expect(script).not.toMatch(/EventSource\(\s*['"]\//);
  });

  it('speaks the batch contract and passes both cursors', () => {
    const script = scriptOf(page);
    expect(script).toContain("addEventListener('batch'");
    expect(script).toContain("addEventListener('state'");
    expect(script).toContain("'&lineSince='");
    expect(script).not.toContain('logSince');
    expect(script).not.toContain("addEventListener('samples'");
    expect(script).not.toContain("addEventListener('log'");
  });

  it('labels the log so nobody takes it for the full serial output', () => {
    expect(page).toContain('Log (non-numeric lines)');
    expect(page).not.toContain('Raw log');
  });

  it('has a waiting state, and starts with no sample count to contradict it', () => {
    expect(scriptOf(page)).toContain('Waiting for numeric data');
    expect(page).toContain('<span class="stat" id="held"></span>');
  });

  it('reports loss in records, because dropped counts samples and lines together', () => {
    const script = scriptOf(page);
    expect(script).toContain("' records dropped'");
    expect(script).not.toContain('samples lost');
  });

  it('takes the parser only from a message that names channels', () => {
    expect(scriptOf(page)).toContain(
      'if (next.channels && next.channels.length) parser = next.parser;',
    );
  });

  it('holds channels in a Map, not a plain object', () => {
    const script = scriptOf(page);
    expect(script).toContain('var channels = new Map()');
    expect(script).toContain('var columns = new Map()');
  });

  it('escapes a hostile session id everywhere it appears', () => {
    const hostile = '<img src=x>"\'&</script>';
    const html = renderPage({ nonce: NONCE, sessionId: hostile });
    expect(html).not.toContain('<img src=x>');
    expect(html).not.toContain(hostile);
    expect(html.match(/<\/script/g)).toHaveLength(1);
    expect(html).toContain('&lt;img src=x&gt;&quot;&#39;&amp;&lt;/script&gt;');
  });

  it('does not let a hostile session id reach script text', () => {
    const html = renderPage({ nonce: NONCE, sessionId: 'SESSION_MARKER' });
    expect(scriptOf(html)).not.toContain('SESSION_MARKER');
  });

  it('escapes the nonce too', () => {
    const html = renderPage({ nonce: '"><b>', sessionId: 's' });
    expect(html).not.toContain('"><b>');
  });

  it('has client code that parses as JavaScript', () => {
    expect(() => new Function(CHART_LIB)).not.toThrow();
    expect(() => new Function(scriptOf(page))).not.toThrow();
  });

  it('keeps the chart library free of the DOM', () => {
    expect(CHART_LIB).not.toMatch(/\b(document|window|navigator|localStorage)\b/);
  });

  it('cannot end or confuse its own script and style elements', () => {
    const script = scriptOf(page);
    expect(script).not.toMatch(/<\/script/i);
    expect(script).not.toContain('<!--');
    expect(script).not.toContain('`');
    expect(script).not.toContain('${');
    const style = /<style nonce="[^"]*">([\s\S]*)<\/style>/.exec(page)?.[1] ?? '';
    expect(style.length).toBeGreaterThan(0);
    expect(style).not.toMatch(/<\/style/i);
  });

  it('keeps every series colour in its validated order', () => {
    const light = '#2a78d6 #eb6834 #1baf7a #eda100 #e87ba4 #008300 #6250d6 #e34948'.split(' ');
    const dark = '#3987e5 #d95926 #199e70 #c98500 #d55181 #008300 #9085e9 #e66767'.split(' ');
    const style = /<style nonce="[^"]*">([\s\S]*)<\/style>/.exec(page)?.[1] ?? '';
    const lightBlock = style.slice(0, style.indexOf('@media'));
    const darkBlock = style.slice(style.indexOf(':root[data-theme="dark"]'));
    light.forEach((hex, i) => {
      expect(lightBlock).toContain(`--series-${i + 1}: ${hex};`);
    });
    dark.forEach((hex, i) => {
      expect(darkBlock).toContain(`--series-${i + 1}: ${hex};`);
    });
  });

  it('declares dark mode for both the OS setting and the data-theme stamp', () => {
    expect(page).toContain(':root:not([data-theme="light"])');
    expect(page).toContain(':root[data-theme="dark"]');
    expect(page).toContain('@media (prefers-color-scheme: dark)');
  });

  it('clears the reconnecting chip on any delivered event, not only on open', () => {
    const script = scriptOf(page);
    expect(script).toMatch(
      /addEventListener\('batch', function \(event\) \{\s+connectionAlive\(\);/,
    );
    expect(script).toMatch(
      /addEventListener\('state', function \(event\) \{\s+connectionAlive\(\);/,
    );
  });

  it('enters reconnecting only from the stream error, never from a timer', () => {
    const script = scriptOf(page);
    const live = script.slice(script.indexOf('var CHIPS'));
    expect(live.match(/reconnecting = true/g)).toHaveLength(1);
    expect(live).not.toMatch(/setTimeout|setInterval/);
  });

  it('cleans a log line for display after stripping ANSI', () => {
    expect(scriptOf(page)).toContain('cleanLine(stripAnsi(lines[i]))');
  });

  it('offers a real split toggle that starts unpressed and reports its state', () => {
    expect(page).toContain(
      '<button type="button" class="toggle" id="split" aria-pressed="false">Split channels</button>',
    );
  });

  it('touches storage only inside try, because storage can throw', () => {
    const uses = CHART_CLIENT.split('localStorage.').slice(1);
    expect(uses).toHaveLength(2);
    for (const part of CHART_CLIENT.split('localStorage.').slice(0, -1)) {
      expect(
        part.trimEnd().endsWith('try {\n      return') || part.trimEnd().endsWith('try {'),
      ).toBe(true);
    }
  });

  it('makes the window selector real buttons with pressed state', () => {
    expect(page.match(/data-window="\d+" aria-pressed="(true|false)"/g)).toHaveLength(3);
    expect(page).toMatch(/<canvas[^>]*role="img"[^>]*aria-label=/);
  });
});
