/**
 * Pure unit tests for `scripts/perf/firehose-lib.mjs` line splitting, checksum,
 * pre/mid classification, and pass/fail summary logic.
 */

import { describe, expect, it } from 'vitest';
import {
  createFirehoseAccumulator,
  firehoseChecksum,
  formatSampleText,
  MAX_SAMPLE_CHARS,
  normalizePortKey,
  parseIntOption,
  splitCompleteLines,
  summarizeFirehoseRun,
  tallyFirehoseLines,
  toOpenPath,
} from '../../scripts/perf/firehose-lib.mjs';

const makeLine = (seq: number, sum = firehoseChecksum(seq)) =>
  `seq=${seq} sum=${sum} payload=0123456789abcdef0123456789abcdef`;

describe('firehose-lib pure helpers', () => {
  it('normalizes Windows COM ports for direct serialport open', () => {
    expect(toOpenPath('COM4')).toBe('\\\\.\\COM4');
    expect(toOpenPath('com12')).toBe('\\\\.\\COM12');
    expect(toOpenPath('/dev/ttyACM0')).toBe('/dev/ttyACM0');
  });

  it('drops trailing incomplete fragment when splitting raw chunks', () => {
    const { lines, totalBytes } = splitCompleteLines([
      Buffer.from(`${makeLine(0)}\r\n${makeLine(1)}\r\nseq=2 sum=`),
    ]);
    expect(lines).toEqual([makeLine(0), makeLine(1)]);
    expect(totalBytes).toBeGreaterThan(0);
  });

  it('passes pre-stream reset noise when mid-stream is lossless, and fails on 1-byte mid drop', () => {
    const clean = createFirehoseAccumulator();
    tallyFirehoseLines(clean, ['\x00noise', makeLine(0), makeLine(1), makeLine(2)]);
    const cleanSummary = summarizeFirehoseRun(clean, 8000, { mode: 'direct' });
    expect(cleanSummary.passed).toBe(true);
    expect(cleanSummary.garbledPre).toBe(1);
    expect(cleanSummary.garbledMid).toBe(0);
    expect(cleanSummary.missing).toBe(0);

    const droppedByte = createFirehoseAccumulator();
    tallyFirehoseLines(droppedByte, [
      makeLine(4742),
      `eq=4743 sum=${firehoseChecksum(4743)} payload=0123456789abcdef0123456789abcdef`,
      makeLine(4744),
    ]);
    const failSummary = summarizeFirehoseRun(droppedByte, 8000, { mode: 'mcp' });
    expect(failSummary.passed).toBe(false);
    expect(failSummary.garbledMid).toBe(1);
    expect(failSummary.missing).toBe(1);
    expect(failSummary.midSamples[0]).toMatchObject({ seqBefore: 4742 });
  });

  it('detects sequence reversal / DTR reset and avoids negative missing counts', () => {
    const resetAcc = createFirehoseAccumulator();
    tallyFirehoseLines(resetAcc, [makeLine(7235), makeLine(0), makeLine(1), makeLine(2)]);
    const resetSummary = summarizeFirehoseRun(resetAcc, 8000, { mode: 'direct' });
    expect(resetSummary.reversals).toBe(1);
    expect(resetSummary.reversalSamples).toEqual([{ prevSeq: 7235, nextSeq: 0 }]);
    expect(resetSummary.missing).toBeNull();
    expect(resetSummary.passed).toBe(false);

    const dupAcc = createFirehoseAccumulator();
    tallyFirehoseLines(dupAcc, [makeLine(10), makeLine(10)]);
    const dupSummary = summarizeFirehoseRun(dupAcc, 8000, { mode: 'mcp' });
    expect(dupSummary.reversals).toBe(1);
    expect(dupSummary.passed).toBe(false);
  });

  it('parses integer CLI flags strictly and rejects NaN, floats, and out-of-range values', () => {
    expect(parseIntOption('--baud', undefined, 1_000_000, { min: 300, max: 4_000_000 })).toBe(
      1_000_000,
    );
    expect(parseIntOption('--baud', '250000', 1_000_000, { min: 300, max: 4_000_000 })).toBe(
      250_000,
    );
    expect(() => parseIntOption('--baud', 'abc', 1_000_000, { min: 300, max: 4_000_000 })).toThrow(
      /must be an integer/,
    );
    expect(() =>
      parseIntOption('--baud', '12abc', 1_000_000, { min: 300, max: 4_000_000 }),
    ).toThrow(/must be an integer/);
    expect(() =>
      parseIntOption('--duration-ms', '8000.5', 8000, { min: 500, max: 30_000 }),
    ).toThrow(/must be an integer/);
    expect(() => parseIntOption('--rounds', '0', 2, { min: 1, max: 5 })).toThrow(/between 1 and 5/);
    expect(() => parseIntOption('--settle-ms', '-1', 2000, { min: 0, max: 15_000 })).toThrow(
      /between 0 and 15000/,
    );
  });

  it('escapes control and non-ASCII bytes and truncates garbled samples safely', () => {
    expect(formatSampleText('\x00\x1b[31m\xff\\ok')).toBe('\\x00\\x1b[31m\\xff\\\\ok');
    const longText = formatSampleText('a'.repeat(MAX_SAMPLE_CHARS + 30));
    expect(longText).toHaveLength(MAX_SAMPLE_CHARS + 3);
    expect(longText.endsWith('...')).toBe(true);

    const acc = createFirehoseAccumulator();
    tallyFirehoseLines(acc, ['\x00pre\xff', makeLine(1), '\x07mid\x80']);
    expect(acc.preSamples).toEqual(['\\x00pre\\xff']);
    expect(acc.midSamples).toEqual([{ seqBefore: 1, text: '\\x07mid\\x80' }]);
    expect(normalizePortKey('\\\\.\\COM4')).toBe('com4');
  });
});
