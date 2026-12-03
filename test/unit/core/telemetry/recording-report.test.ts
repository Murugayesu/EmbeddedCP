/**
 * What a recording holds in memory for its report.
 *
 * This is held once per recording for the whole run, so the limits have to hold for
 * the worst input a board can send: the most channels, and the longest lines, for
 * as long as it likes.
 */

import { describe, expect, it } from 'vitest';
import {
  REPORT_CELL_BUDGET,
  REPORT_MAX_LINE_CHARS,
  REPORT_MAX_LINES,
  REPORT_MAX_SAMPLES,
} from '../../../../src/core/dashboard/report-types.js';
import { ReportAccumulator } from '../../../../src/core/telemetry/recording-report.js';

const META = { facts: { sessionId: 's', parser: 'csv' as const }, units: {}, dropped: 0 };

const names = (count: number) => Array.from({ length: count }, (_, i) => `ch${i}`);

function row(channels: readonly string[], value: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (let i = 0; i < channels.length; i++) {
    const name = channels[i];
    if (name !== undefined) out[name] = value;
  }
  return out;
}

/** Readings held in memory now: exact rows, or four numbers per channel per bucket. */
function heldCells(acc: ReportAccumulator, channels: number): number {
  const inner = acc as unknown as { exact?: unknown[]; buckets: unknown[] };
  return inner.exact ? inner.exact.length * channels : inner.buckets.length * channels * 4;
}

describe('a run with the most channels', () => {
  const channels = names(64);
  const ones = row(channels, 1);

  it('stays within the reading budget the whole way, however long it runs', () => {
    const acc = new ReportAccumulator();
    const palette = Array.from({ length: 7 }, (_, v) => row(channels, v));
    let peak = 0;
    for (let i = 0; i < 120_000; i++) {
      const sample = palette[i % 7];
      if (sample) acc.addSample(i, sample);
      if (i % 500 === 0) peak = Math.max(peak, heldCells(acc, 64));
    }
    expect(peak).toBeLessThanOrEqual(REPORT_CELL_BUDGET);
    expect(heldCells(acc, 64)).toBeLessThanOrEqual(REPORT_CELL_BUDGET);
  });

  it('reduces long before the row limit, and says so', () => {
    const acc = new ReportAccumulator();
    for (let i = 0; i < 40_000; i++) acc.addSample(i, ones);
    const report = acc.build({ ...META, channels });

    expect(report.decimated).toBe(true);
    expect(report.totalSamples).toBe(40_000);
    expect(report.samples.length * 64).toBeLessThanOrEqual(REPORT_CELL_BUDGET);
  });

  it('still keeps a one-sample spike, and a summary over every sample', () => {
    const acc = new ReportAccumulator();
    const spike = row(channels, 9999);
    for (let i = 0; i < 80_000; i++) {
      acc.addSample(i, i === 54_321 ? spike : ones);
    }
    const report = acc.build({ ...META, channels });

    expect(report.samples.some((s) => s.values.ch63 === 9999)).toBe(true);
    expect(report.summary.at(-1)).toMatchObject({ max: 9999, count: 80_000 });
  });
});

describe('a run that gets wider as it goes', () => {
  it('tightens the limit for buckets it already holds', () => {
    const narrow = names(2);
    const wide = names(64);
    const acc = new ReportAccumulator();
    // Past the row limit while narrow, so the buckets are many when the width jumps.
    for (let i = 0; i < REPORT_MAX_SAMPLES + 10; i++) acc.addSample(i, row(narrow, 1));
    for (let i = 0; i < 100; i++) acc.addSample(i, row(wide, 1));

    expect(heldCells(acc, 64)).toBeLessThanOrEqual(REPORT_CELL_BUDGET);
  });
});

describe('a narrow run', () => {
  it('keeps every sample up to the row limit, as before', () => {
    const channels = names(3);
    const acc = new ReportAccumulator();
    for (let i = 0; i < REPORT_MAX_SAMPLES; i++) acc.addSample(i, row(channels, i));
    const report = acc.build({ ...META, channels });

    expect(report.decimated).toBe(false);
    expect(report.samples).toHaveLength(REPORT_MAX_SAMPLES);
  });
});

describe('text lines', () => {
  it('caps the characters held, not only the count', () => {
    const acc = new ReportAccumulator();
    const long = 'x'.repeat(4096);
    for (let i = 0; i < 20_000; i++) acc.addLine(long);
    const report = acc.build({ ...META, channels: [] });
    const chars = report.lines.reduce((sum, line) => sum + line.length, 0);

    expect(chars).toBeLessThanOrEqual(REPORT_MAX_LINE_CHARS);
    expect(report.lines.length).toBeLessThan(20_000);
    expect(report.lines.length + report.linesOmitted).toBe(20_000);
  });

  it('keeps the newest lines, in order', () => {
    const acc = new ReportAccumulator();
    const total = REPORT_MAX_LINES + 5000;
    for (let i = 0; i < total; i++) acc.addLine(`line ${i}`);
    const report = acc.build({ ...META, channels: [] });

    expect(report.lines).toHaveLength(REPORT_MAX_LINES);
    expect(report.lines[0]).toBe(`line ${total - REPORT_MAX_LINES}`);
    expect(report.lines.at(-1)).toBe(`line ${total - 1}`);
    expect(report.linesOmitted).toBe(5000);
  });

  it('does not keep a dropped line alive behind the head', () => {
    const acc = new ReportAccumulator();
    for (let i = 0; i < 200_000; i++) acc.addLine('y'.repeat(100));
    const inner = acc as unknown as { lines: string[] };
    expect(inner.lines.length).toBeLessThan(REPORT_MAX_LINES + 5000);
  });
});
