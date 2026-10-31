import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { BoundedLineSplitter } from '../../../../src/core/telemetry/line-splitter.js';
import {
  MAX_CHANNELS,
  MAX_NAME_CHARS,
  TelemetryLineParser,
  validateTelemetryOptions,
} from '../../../../src/core/telemetry/parser.js';
import type { ParsedLine, TelemetryOptions } from '../../../../src/core/telemetry/types.js';

type Sample = Extract<ParsedLine, { kind: 'sample' }>;

const samplesOf = (out: ParsedLine[]): Sample[] =>
  out.filter((p): p is Sample => p.kind === 'sample');
const logsOf = (out: ParsedLine[]): string[] =>
  out.flatMap((p) => (p.kind === 'log' ? [p.line] : []));

function feedAll(parser: TelemetryLineParser, lines: string[], t0 = 0): ParsedLine[] {
  return lines.flatMap((line, i) => parser.feed(line, t0 + i));
}

function runFixture(name: string, options?: TelemetryOptions, chunkSize = 1 << 20) {
  const bytes = readFileSync(
    fileURLToPath(new URL(`../../../fixtures/telemetry/${name}`, import.meta.url)),
  );
  const splitter = new BoundedLineSplitter();
  const parser = new TelemetryLineParser(options);
  const out: ParsedLine[] = [];
  let t = 0;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    for (const line of splitter.push(bytes.subarray(i, i + chunkSize)))
      out.push(...parser.feed(line, t++));
  }
  return { parser, out, samples: samplesOf(out), logs: logsOf(out) };
}

const forced = (parser: 'csv' | 'labelled' | 'json', line: string) =>
  new TelemetryLineParser({ parser }).feed(line, 0);

describe('fixtures', () => {
  it('reads bare CSV as ch0..chN samples whatever the chunking', () => {
    for (const chunk of [1 << 20, 7, 1]) {
      const r = runFixture('csv-bare.txt', undefined, chunk);
      expect(r.samples).toHaveLength(5);
      expect(r.logs).toEqual([]);
      expect(r.samples[0]?.values).toEqual({ ch0: 512, ch1: 3.3, ch2: 21.5 });
      expect(r.parser.parser).toBe('csv');
    }
  });

  it('keeps the original time of the line held for confirmation', () => {
    const r = runFixture('csv-bare.txt');
    expect(r.samples.map((s) => s.t)).toEqual([0, 1, 2, 3, 4]);
  });

  it('names columns from a header and still reports the header as a log line', () => {
    const r = runFixture('csv-header.txt');
    expect(r.logs).toEqual(['adc,volts,temp_c']);
    expect(r.samples).toHaveLength(4);
    expect(Object.keys(r.samples[0]?.values ?? {})).toEqual(['adc', 'volts', 'temp_c']);
  });

  it('reads mixed tab, space and comma separated labelled output', () => {
    const r = runFixture('plotter-labelled.txt');
    expect(r.samples).toHaveLength(5);
    expect(r.logs).toEqual([]);
    expect(r.samples[0]?.values).toEqual({ temp: 21.5, hum: 40, pres: 1013 });
    expect(r.samples[3]?.values).toEqual({ 'Sensor 1': 12, 'Sensor 2': 15 });
  });

  it('reads key=value output', () => {
    const r = runFixture('labelled-equals.txt');
    expect(r.samples).toHaveLength(4);
    expect(r.samples[1]?.values).toEqual({ temp: 21.6, hum: 40 });
  });

  it('reads one-line JSON objects and ignores string and boolean fields', () => {
    const r = runFixture('json-lines.txt');
    expect(r.samples).toHaveLength(3);
    expect(r.samples[2]?.values).toEqual({ temp: 21.6, hum: 41 });
    expect(r.parser.parser).toBe('json');
  });

  it('turns an ESP32-C3 boot banner into zero samples and still finds the header names', () => {
    const r = runFixture('esp32c3-boot-then-csv.txt');
    expect(r.samples).toHaveLength(3);
    expect(r.samples[0]?.values).toEqual({ adc: 512, volts: 3.3 });
    expect(r.logs).toContain('rst:0x15 (USB_UART_CHIP_RESET),boot:0x8 (SPI_FAST_FLASH_BOOT)');
    expect(r.logs).toContain('load:0x3fcd5820,len:0x1058');
    expect(r.logs).toContain('Free heap: 12345');
    // The ten banner lines, the Free heap line and the header line.
    expect(r.logs).toHaveLength(12);
  });

  it('does not lock the labelled shape on the banner Free heap line', () => {
    const r = runFixture('esp32c3-boot-then-csv.txt');
    expect(r.parser.parser).toBe('csv');
  });

  it('lets log lines interleave with CSV without blocking confirmation', () => {
    const r = runFixture('mixed-log.txt');
    expect(r.samples).toHaveLength(5);
    expect(r.logs).toEqual(['WiFi connected', 'Sensor warm-up complete']);
    // Three words on a three-column stream, which must not read as a header.
    for (const sample of r.samples)
      expect(Object.keys(sample.values)).toEqual(['ch0', 'ch1', 'ch2']);
  });

  describe('the real ESP32-C3 boot capture', () => {
    const BANNER = [
      'ESP-ROM:esp32c3-api1-20210207',
      'Build:Feb  7 2021',
      'rst:0x15 (USB_UART_CHIP_RESET),boot:0x8 (SPI_FAST_FLASH_BOOT)',
      'Saved PC:0x420002d4',
      'SPIWP:0xee',
      'mode:DIO, clock div:1',
      'load:0x3fcd5820,len:0x1058',
      'load:0x403cc710,len:0x8a8',
      'load:0x403ce710,len:0x2fac',
      'entry 0x403cc710',
    ];

    it('holds exactly the lines that were captured, in order', () => {
      const r = runFixture('esp32c3-boot-analog-telemetry.txt');
      expect(r.logs).toEqual(BANNER);
    });

    it.each(BANNER)('emits %j as a log line at once', (line) => {
      expect(new TelemetryLineParser().feed(line, 5)).toEqual([{ kind: 'log', t: 5, line }]);
    });

    it('holds the first telemetry line as a candidate, then confirms both', () => {
      const p = new TelemetryLineParser();
      feedAll(p, BANNER);
      expect(p.parser).toBeUndefined();
      expect(p.feed('a0:861 a1:491 up:0.1', 100)).toEqual([]);
      expect(p.feed('a0:855 a1:535 up:0.2', 200)).toEqual([
        { kind: 'sample', t: 100, values: { a0: 861, a1: 491, up: 0.1 } },
        { kind: 'sample', t: 200, values: { a0: 855, a1: 535, up: 0.2 } },
      ]);
      expect(p.parser).toBe('labelled');
    });

    it('reads the capture the same however USB splits it', () => {
      const whole = runFixture('esp32c3-boot-analog-telemetry.txt');
      const split = runFixture('esp32c3-boot-analog-telemetry.txt', undefined, 7);
      expect(split.logs).toEqual(whole.logs);
      expect(split.samples.map((s) => s.values)).toEqual(whole.samples.map((s) => s.values));
    });

    it('keeps the banner out of a parser forced to labelled', () => {
      const r = runFixture('esp32c3-boot-analog-telemetry.txt', { parser: 'labelled' });
      expect(r.logs).toEqual(BANNER);
      expect(r.samples).toHaveLength(2);
    });

    it('treats the power-on form of the reset line as a log too', () => {
      const p = new TelemetryLineParser();
      expect(logsOf(p.feed('rst:0x1 (POWERON),boot:0x8 (SPI_FAST_FLASH_BOOT)', 0))).toHaveLength(1);
    });
  });

  describe('noise from a real UNO after a reset', () => {
    const NOISE_BYTES = 263;

    it('loses the first reading to the line the noise ran into', () => {
      const r = runFixture('uno-reset-noise.txt');
      expect(r.logs).toHaveLength(1);
      expect(r.logs[0]?.endsWith('a0:381 a1:326 up:0.1')).toBe(true);
      // The lost reading is never a sample; the two lines after it are (next test).
      expect(r.samples.map((s) => s.values.a0)).not.toContain(381);
    });

    it('locks on the two real lines after it', () => {
      const r = runFixture('uno-reset-noise.txt');
      expect(r.parser.parser).toBe('labelled');
      expect(r.samples.map((s) => s.values)).toEqual([
        { a0: 339, a1: 328, up: 0.2 },
        { a0: 327, a1: 323, up: 0.3 },
      ]);
    });

    it('reads the same however USB splits the noise', () => {
      const split = runFixture('uno-reset-noise.txt', undefined, 7);
      expect(split.logs).toEqual(runFixture('uno-reset-noise.txt').logs);
    });

    it('has the shape the README describes, so the noise is one line', () => {
      const bytes = readFileSync(
        fileURLToPath(new URL('../../../fixtures/telemetry/uno-reset-noise.txt', import.meta.url)),
      );
      const noise = bytes.subarray(0, NOISE_BYTES);
      expect(noise.includes(0x0a)).toBe(false);
      expect(noise.includes(0x0d)).toBe(false);
      // Not a separator here: two of these bytes are `=`, and nothing before them is a name.
      expect(noise.includes(0x3d)).toBe(true);
      expect(noise.subarray(0, 135).equals(noise.subarray(128, 263))).toBe(true);
      expect(bytes.subarray(NOISE_BYTES).toString('latin1')).toBe(
        'a0:381 a1:326 up:0.1\r\na0:339 a1:328 up:0.2\r\na0:327 a1:323 up:0.3\r\n',
      );
    });
  });

  it('maps nan, inf, ovf and empty fields to null', () => {
    const r = runFixture('nan-and-ovf.txt');
    expect(r.samples.map((s) => s.values)).toEqual([
      { ch0: 512, ch1: 3.3, ch2: 21.5 },
      { ch0: 498, ch1: null, ch2: 21.6 },
      { ch0: 505, ch1: null, ch2: null },
      { ch0: 517, ch1: 3.3, ch2: null },
      { ch0: 530, ch1: null, ch2: 21.7 },
      { ch0: 541, ch1: 3.31, ch2: 21.8 },
    ]);
  });
});

describe('labelled shape', () => {
  it.each([
    ['temp:21.5 hum:40', { temp: 21.5, hum: 40 }],
    ['temp=21.5,hum=40', { temp: 21.5, hum: 40 }],
    ['a:1\tb:2', { a: 1, b: 2 }],
    ['temp:21.5, hum:40', { temp: 21.5, hum: 40 }],
    ['Sensor 1:12,Sensor 2:15', { 'Sensor 1': 12, 'Sensor 2': 15 }],
    ['temp: 21.5 hum: -3', { temp: 21.5, hum: -3 }],
    ['a:NaN b:2', { a: null, b: 2 }],
  ])('parses %j', (line, values) => {
    expect(samplesOf(forced('labelled', line))[0]?.values).toEqual(values);
  });

  it.each([
    'Free heap: 12345 bytes',
    'Time: 12:34:56',
    'mode:DIO, clock div:1',
    'load:0x3fcd5810,len:0x438',
    '12:34',
    'a:1 a:2',
    'a:,b:2',
    'a: b:2',
    '=x:1',
    'a:nan',
    'plain text',
  ])('treats %j as a log line', (line) => {
    expect(forced('labelled', line)).toEqual([{ kind: 'log', t: 0, line }]);
  });
});

describe('csv shape', () => {
  it.each([
    ['42', { ch0: 42 }],
    ['1,2,3', { ch0: 1, ch1: 2, ch2: 3 }],
    ['1\t2', { ch0: 1, ch1: 2 }],
    ['1 2  3', { ch0: 1, ch1: 2, ch2: 3 }],
    ['1, 2 ,3', { ch0: 1, ch1: 2, ch2: 3 }],
    ['1,2,', { ch0: 1, ch1: 2 }],
    ['1,,3', { ch0: 1, ch1: null, ch2: 3 }],
    ['+1.5e2,.5,5.,-INF', { ch0: 150, ch1: 0.5, ch2: 5, ch3: null }],
    ['1e999,2', { ch0: null, ch1: 2 }],
  ])('parses %j', (line, values) => {
    expect(samplesOf(forced('csv', line))[0]?.values).toEqual(values);
  });

  it.each([
    '2024-01-05',
    '192.168.1.10',
    '1.2.3',
    '3 of 10',
    '0x3fcd5810',
    '0x1,2',
    '12/05/2024',
    'nan,inf',
    ',',
    '1,2,x',
    Array.from({ length: MAX_CHANNELS + 1 }, () => '1').join(','),
  ])('treats %j as a log line', (line) => {
    expect(samplesOf(forced('csv', line))).toEqual([]);
  });
});

describe('json shape', () => {
  it('parses numbers, null and overflow, ignoring strings, booleans and nesting', () => {
    const line = '{"a":1,"b":null,"c":1e999,"d":"x","e":true,"f":{"g":1},"h":[1]}';
    expect(samplesOf(forced('json', line))[0]?.values).toEqual({ a: 1, b: null, c: null });
  });

  it.each(['{"a":"x"}', '{"a":null}', '{broken}', '[1,2]', '{"a":1', '{}'])(
    'treats %j as a log line',
    (line) => {
      expect(samplesOf(forced('json', line))).toEqual([]);
    },
  );

  it('skips keys that are empty, too long or hold control characters', () => {
    const line = JSON.stringify({ '': 1, [`k${'x'.repeat(MAX_NAME_CHARS)}`]: 2, 'a\nb': 3, ok: 4 });
    expect(samplesOf(forced('json', line))[0]?.values).toEqual({ ok: 4 });
  });

  it('keeps a __proto__ key as an own property without touching the prototype', () => {
    const [sample] = samplesOf(forced('json', '{"__proto__":1,"a":2}'));
    expect(sample).toBeDefined();
    expect(Object.hasOwn(sample?.values ?? {}, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(sample?.values)).toBe(Object.prototype);
  });

  it('locks in auto mode on a single line', () => {
    const p = new TelemetryLineParser();
    expect(samplesOf(p.feed('{"a":1}', 5))).toHaveLength(1);
    expect(p.parser).toBe('json');
  });
});

describe('auto detection', () => {
  it('holds a lone numeric line until a second one confirms it, keeping original times', () => {
    const p = new TelemetryLineParser();
    expect(p.feed('1,2', 100)).toEqual([]);
    const out = p.feed('3,4', 200);
    expect(out.map((s) => s.t)).toEqual([100, 200]);
    expect(samplesOf(out)).toHaveLength(2);
  });

  it('emits plain text at once while a reading is held', () => {
    const p = new TelemetryLineParser();
    p.feed('1,2', 0);
    expect(p.feed('hello', 1)).toEqual([{ kind: 'log', t: 1, line: 'hello' }]);
  });

  it('puts a confirmed held line after the plain lines that arrived while it was held', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['1,2', 'hello', '3,4']);
    expect(out.map((o) => [o.kind, o.t])).toEqual([
      ['log', 1],
      ['sample', 0],
      ['sample', 2],
    ]);
  });

  it('puts a demoted held line after the plain lines that arrived while it was held', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['Free heap: 1', 'boot ok', 'Chip rev: 3']);
    expect(out).toEqual([
      { kind: 'log', t: 1, line: 'boot ok' },
      { kind: 'log', t: 0, line: 'Free heap: 1' },
    ]);
  });

  it('does not let one stray number lock a one-column CSV', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['123', 'Free heap: 5']);
    expect(out).toEqual([{ kind: 'log', t: 0, line: '123' }]);
    expect(p.parser).toBeUndefined();
  });

  it('does not let two unrelated labelled banner lines confirm each other', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['Free heap: 1', 'Chip rev: 3']);
    expect(samplesOf(out)).toEqual([]);
    expect(p.parser).toBeUndefined();
  });

  it('confirms a one-column CSV from two consecutive numbers', () => {
    const p = new TelemetryLineParser();
    expect(samplesOf(feedAll(p, ['42', '43']))).toHaveLength(2);
    expect(p.parser).toBe('csv');
  });

  it('releases a stray number as a log once enough other lines have arrived', () => {
    const p = new TelemetryLineParser();
    p.feed('42', 0);
    let out: ParsedLine[] = [];
    for (let i = 1; i <= 16; i++) out = p.feed(`msg ${i}`, i);
    expect(out.at(-1)).toEqual({ kind: 'log', t: 0, line: '42' });
  });

  it('does not count blank lines towards the expiry', () => {
    const p = new TelemetryLineParser();
    p.feed('42', 0);
    for (let i = 0; i < 40; i++) expect(p.feed('   ', i)).toEqual([]);
    expect(samplesOf(p.feed('43', 99))).toHaveLength(2);
  });

  it('relocks to a new shape only after three consecutive foreign lines', () => {
    const p = new TelemetryLineParser();
    feedAll(p, ['1,2', '3,4']);
    expect(feedAll(p, ['a:1', 'a:2'])).toEqual([]);
    expect(p.parser).toBe('csv');
    const out = p.feed('a:3', 10);
    expect(samplesOf(out)).toHaveLength(3);
    expect(p.parser).toBe('labelled');
  });

  it('relocks to a CSV of a different width after three lines', () => {
    const p = new TelemetryLineParser();
    feedAll(p, ['1,2', '3,4']);
    const out = feedAll(p, ['1,2,3', '4,5,6', '7,8,9']);
    expect(samplesOf(out).map((s) => Object.keys(s.values).length)).toEqual([3, 3, 3]);
  });

  it('does not relock on a stray foreign line', () => {
    const p = new TelemetryLineParser();
    feedAll(p, ['1,2', '3,4']);
    const out = feedAll(p, ['a:1', '5,6']);
    expect(out).toEqual([
      { kind: 'log', t: 0, line: 'a:1' },
      { kind: 'sample', t: 1, values: { ch0: 5, ch1: 6 } },
    ]);
    expect(p.parser).toBe('csv');
  });

  it('accepts any label set once labelled is active', () => {
    const p = new TelemetryLineParser();
    feedAll(p, ['a:1', 'a:2']);
    expect(samplesOf(p.feed('b:3 c:4', 5))[0]?.values).toEqual({ b: 3, c: 4 });
  });

  it('ignores blank lines and returns nothing for them', () => {
    const p = new TelemetryLineParser();
    expect(p.feed('', 0)).toEqual([]);
    expect(p.feed(' \t ', 1)).toEqual([]);
  });
});

describe('headers', () => {
  it('emits the header as a log line and applies it to the next matching data line at once', () => {
    const p = new TelemetryLineParser();
    expect(p.feed('adc,volts', 0)).toEqual([{ kind: 'log', t: 0, line: 'adc,volts' }]);
    expect(p.feed('512,3.3', 1)).toEqual([
      { kind: 'sample', t: 1, values: { adc: 512, volts: 3.3 } },
    ]);
  });

  it('does not apply a header after an intervening line', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['adc,volts', 'hello', '1,2', '3,4']);
    expect(samplesOf(out).map((s) => s.values)).toEqual([
      { ch0: 1, ch1: 2 },
      { ch0: 3, ch1: 4 },
    ]);
  });

  it('does not forget a header across blank lines', () => {
    const p = new TelemetryLineParser();
    p.feed('adc,volts', 0);
    p.feed('', 1);
    expect(samplesOf(p.feed('1,2', 2))[0]?.values).toEqual({ adc: 1, volts: 2 });
  });

  it('ignores a header whose width differs from the data', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['a,b,c', '1,2', '3,4']);
    expect(samplesOf(out)[0]?.values).toEqual({ ch0: 1, ch1: 2 });
  });

  it('rejects a single-field header so Ready does not name a channel', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['Ready', '42', '43']);
    expect(samplesOf(out)[0]?.values).toEqual({ ch0: 42 });
  });

  it.each(['=cmd,b', '1a,b', 'a,a', 'a,,b', `${'x'.repeat(MAX_NAME_CHARS + 1)},b`])(
    'does not accept %j as a header',
    (header) => {
      const p = new TelemetryLineParser();
      const out = feedAll(p, [header, '1,2', '3,4']);
      expect(samplesOf(out)[0]?.values).toEqual({ ch0: 1, ch1: 2 });
    },
  );

  it('keeps its channels through a log line as wide as the stream', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, [
      '512,3.3,21.5',
      '498,3.3,21.6',
      'Sensor warm-up complete',
      '517,3.3,21.7',
    ]);
    expect(logsOf(out)).toEqual(['Sensor warm-up complete']);
    expect(samplesOf(out).map((s) => s.values)).toEqual([
      { ch0: 512, ch1: 3.3, ch2: 21.5 },
      { ch0: 498, ch1: 3.3, ch2: 21.6 },
      { ch0: 517, ch1: 3.3, ch2: 21.7 },
    ]);
  });

  it('does the same on a two-column stream', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['1,2', '3,4', 'Sensor ready', '5,6']);
    expect(samplesOf(out).at(-1)?.values).toEqual({ ch0: 5, ch1: 6 });
  });

  it('does the same for a parser forced to csv', () => {
    const p = new TelemetryLineParser({ parser: 'csv' });
    const out = feedAll(p, ['1,2,3', 'Sensor warm-up complete', '4,5,6']);
    expect(samplesOf(out).at(-1)?.values).toEqual({ ch0: 4, ch1: 5, ch2: 6 });
  });

  it('treats a comma-separated line after the first row as a log, not a rename', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['1,2', '3,4', 'x,y', '5,6']);
    expect(logsOf(out)).toEqual(['x,y']);
    expect(samplesOf(out).at(-1)?.values).toEqual({ ch0: 5, ch1: 6 });
  });

  it('keeps its names when a board that reset prints the same header again', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['a,b', '1,2', 'a,b', '3,4']);
    expect(samplesOf(out).map((s) => s.values)).toEqual([
      { a: 1, b: 2 },
      { a: 3, b: 4 },
    ]);
  });

  it('never takes space-separated words as a header, even before the first row', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['Sensor ready', '1,2', '3,4']);
    expect(logsOf(out)).toEqual(['Sensor ready']);
    expect(samplesOf(out)[0]?.values).toEqual({ ch0: 1, ch1: 2 });
  });

  it('takes a tab-separated header', () => {
    const p = new TelemetryLineParser();
    expect(samplesOf(feedAll(p, ['temp\thum', '21.5\t40']))[0]?.values).toEqual({
      temp: 21.5,
      hum: 40,
    });
  });

  it('takes a new header after a reset, which is how a re-flash arrives', () => {
    const p = new TelemetryLineParser();
    feedAll(p, ['a,b', '1,2', '3,4']);
    p.reset();
    expect(samplesOf(feedAll(p, ['c,d', '7,8']))[0]?.values).toEqual({ c: 7, d: 8 });
  });

  it('takes a new width after a reset under its own header', () => {
    const p = new TelemetryLineParser();
    feedAll(p, ['1,2', '3,4']);
    p.reset();
    expect(samplesOf(feedAll(p, ['x,y,z', '7,8,9']))[0]?.values).toEqual({ x: 7, y: 8, z: 9 });
  });

  it('drops old header names when the stream relocks to another width', () => {
    const p = new TelemetryLineParser();
    feedAll(p, ['x,y', '1,2']);
    const out = feedAll(p, ['1,2,3', '4,5,6', '7,8,9']);
    expect(samplesOf(out)[0]?.values).toEqual({ ch0: 1, ch1: 2, ch2: 3 });
  });

  it('lets explicit channelNames win by position and falls back to chN past the end', () => {
    const p = new TelemetryLineParser({ channelNames: ['p', 'q'] });
    const out = feedAll(p, ['a,b,c', '1,2,3']);
    expect(samplesOf(out)[0]?.values).toEqual({ p: 1, q: 2, ch2: 3 });
  });

  it('falls back to chN for columns past the end of the header names', () => {
    const p = new TelemetryLineParser({ parser: 'csv' });
    feedAll(p, ['a,b', '1,2']);
    expect(samplesOf(p.feed('1,2,3', 5))[0]?.values).toEqual({ a: 1, b: 2, ch2: 3 });
  });
});

describe('forced parser', () => {
  it('reports the forced kind before any line and says it was forced', () => {
    const p = new TelemetryLineParser({ parser: 'labelled' });
    expect(p.parser).toBe('labelled');
    expect(p.forced).toBe(true);
    expect(new TelemetryLineParser().forced).toBe(false);
  });

  it('turns the first matching line into a sample with no confirmation', () => {
    expect(samplesOf(forced('csv', '7'))).toHaveLength(1);
  });

  it('applies no arity check', () => {
    const p = new TelemetryLineParser({ parser: 'csv' });
    expect(samplesOf(feedAll(p, ['1,2', '1,2,3', '4']))).toHaveLength(3);
  });

  it('logs lines of other shapes in arrival order', () => {
    const p = new TelemetryLineParser({ parser: 'csv' });
    const out = feedAll(p, ['a:1', '1,2', '{"a":1}']);
    expect(out.map((o) => o.kind)).toEqual(['log', 'sample', 'log']);
  });

  it('honours headers for a forced csv parser', () => {
    const p = new TelemetryLineParser({ parser: 'csv' });
    expect(samplesOf(feedAll(p, ['a,b', '1,2']))[0]?.values).toEqual({ a: 1, b: 2 });
  });
});

describe('reset', () => {
  it('forgets the lock, candidate and header but keeps the options', () => {
    const p = new TelemetryLineParser({ channelNames: ['p', 'q'] });
    feedAll(p, ['1,2', '3,4']);
    p.feed('7,8', 0);
    p.feed('x,y', 0);
    p.reset();
    expect(p.parser).toBeUndefined();
    expect(p.feed('1,2', 0)).toEqual([]);
    expect(samplesOf(p.feed('3,4', 1)).map((s) => s.values)).toEqual([
      { p: 1, q: 2 },
      { p: 3, q: 4 },
    ]);
  });

  it('keeps a forced parser forced', () => {
    const p = new TelemetryLineParser({ parser: 'json' });
    p.reset();
    expect(p.parser).toBe('json');
  });
});

describe('hostile input', () => {
  it('handles 4096-character pathological lines quickly', () => {
    const lines = [
      'a:'.repeat(2048),
      `${'1'.repeat(4095)}x`,
      `${' '.repeat(4000)}x,`,
      '1,'.repeat(2048),
      `${'a'.repeat(2000)}:`,
      `{${'"a":1,'.repeat(500)}`,
      `${'a=1 '.repeat(1000)}`,
      ':'.repeat(4096),
      ' ,'.repeat(2048),
    ];
    const started = performance.now();
    for (const kind of [undefined, 'csv', 'labelled', 'json'] as const) {
      const p = new TelemetryLineParser(kind ? { parser: kind } : {});
      feedAll(p, lines);
    }
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe('repeating cycles of labelled lines', () => {
  const TWO_LABELS = ['a:1', 'b:2', 'a:3', 'b:4', 'a:5', 'b:6'];
  const cycleOf = (lines: string[], t0 = 0) => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, lines, t0);
    return { p, out, samples: samplesOf(out), logs: logsOf(out) };
  };

  it('locks the alternating fixture as labelled, one sample per pass', () => {
    const r = runFixture('alternating-labels.txt');
    expect(r.parser.parser).toBe('labelled');
    expect(r.samples.map((s) => s.values)).toEqual([
      { temp: 21, hum: 40 },
      { temp: 22, hum: 41 },
      { temp: 23, hum: 42 },
      { temp: 24, hum: 43 },
    ]);
    expect(r.logs).toEqual(['Booting sensor node', 'temp:21', 'hum:40', 'temp:22', 'hum:41']);
  });

  it('keeps the event-log fixture as log lines, in order', () => {
    const r = runFixture('event-log.txt');
    expect(r.samples).toEqual([]);
    expect(r.parser.parser).toBeUndefined();
    // The newest reading is still held, as any lone reading is until the next line.
    expect(r.logs).toHaveLength(13);
    expect(r.logs[0]).toBe('Free heap: 12345');
    expect(r.logs.at(-1)).toBe('conn:7');
  });

  it('never locks a stream of labels that do not repeat', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `event${i}:${i}`);
    const r = cycleOf(lines);
    expect(r.samples).toEqual([]);
    expect(r.p.parser).toBeUndefined();
  });

  it('emits text lines of an event log at once, with no reading held behind a cycle test', () => {
    const p = new TelemetryLineParser();
    expect(logsOf(feedAll(p, ['a:1', 'b:2', 'c:3']))).toEqual(['a:1', 'b:2']);
  });

  it('confirms a two-line cycle on its third pass, stamping each pass with its last line', () => {
    const p = new TelemetryLineParser();
    const early = ['temp:21', 'hum:40', 'temp:22', 'hum:41', 'temp:23'];
    expect(samplesOf(feedAll(p, early, 100))).toEqual([]);
    expect(samplesOf(p.feed('hum:42', 105))).toEqual([
      { kind: 'sample', t: 101, values: { temp: 21, hum: 40 } },
      { kind: 'sample', t: 103, values: { temp: 22, hum: 41 } },
      { kind: 'sample', t: 105, values: { temp: 23, hum: 42 } },
    ]);
  });

  it('keeps two passes of an alternation as an event log', () => {
    const r = cycleOf(['conn:1', 'err:2', 'conn:3', 'err:4']);
    expect(r.samples).toEqual([]);
    expect(r.p.parser).toBeUndefined();
  });

  it('confirms a longer cycle on its second pass', () => {
    const r = cycleOf(['a:1', 'b:2', 'c:3', 'a:4', 'b:5', 'c:6']);
    expect(r.samples).toHaveLength(2);
  });

  it('never locks one label repeating as a cycle, which would lose every other reading', () => {
    // Spaced so held lines expire before the ordinary rule can lock, which is how
    // four of one key reach the cycle test.
    const quiet = Array.from({ length: 8 }, (_, i) => `waiting ${i}`);
    const spaced = [0, 1, 2, 3, 4].flatMap((i) => [`a:${i}`, ...quiet]);
    const r = cycleOf(['1,2', '3,4', ...spaced]);
    const after = samplesOf(feedAll(r.p, ['a:10', 'a:11', 'a:12', 'a:13', 'a:14', 'a:15'], 500));
    // The 4 was held, and comes out when the label locks by the ordinary rule.
    expect(after.map((s) => s.values.a)).toEqual([4, 10, 11, 12, 13, 14, 15]);
  });

  it('does not accept a pattern with a repeated label set', () => {
    // A sketch that prints one reading twice per pass stays unlocked: a parser
    // forced to labelled is the way to chart it.
    const pass = ['a:1', 'b:2', 'a:3', 'c:4'];
    const r = cycleOf([...pass, ...pass, ...pass]);
    expect(r.samples).toEqual([]);
    expect(r.p.parser).toBeUndefined();
  });

  it('emits a pass as soon as its last line arrives, with no delay to the next pass', () => {
    const r = cycleOf(TWO_LABELS);
    expect(samplesOf(r.p.feed('a:7', 10))).toEqual([]);
    expect(samplesOf(r.p.feed('b:8', 11))).toEqual([
      { kind: 'sample', t: 11, values: { a: 7, b: 8 } },
    ]);
  });

  it.each([2, 3, 5, 8])('locks a cycle of %i lines', (period) => {
    const pass = Array.from({ length: period }, (_, i) => `ch${i}:${i}`);
    const r = cycleOf([...pass, ...pass, ...pass]);
    expect(r.p.parser).toBe('labelled');
    expect(r.samples).toHaveLength(3);
    expect(Object.keys(r.samples[0]?.values ?? {})).toEqual(pass.map((l) => l.split(':')[0]));
  });

  it('does not lock a cycle of nine lines', () => {
    const pass = Array.from({ length: 9 }, (_, i) => `ch${i}:${i}`);
    const r = cycleOf([...pass, ...pass, ...pass]);
    expect(r.samples).toEqual([]);
    expect(r.p.parser).toBeUndefined();
  });

  it('takes the union of labels when lines carry several', () => {
    const r = cycleOf(['a:1 b:2', 'c:3', 'b:4 a:5', 'c:6', 'a:7 b:8', 'c:9']);
    expect(r.samples.map((s) => s.values)).toEqual([
      { a: 1, b: 2, c: 3 },
      { a: 5, b: 4, c: 6 },
      { a: 7, b: 8, c: 9 },
    ]);
  });

  it('confirms through text lines printed between the readings', () => {
    const noisy = ['a:1', 'reading', 'b:2', 'reading', 'a:3', 'reading', 'b:4', 'reading'];
    const r = cycleOf([...noisy, 'a:5', 'reading', 'b:6']);
    expect(r.samples).toHaveLength(3);
    expect(r.logs.filter((l) => l === 'reading')).toHaveLength(5);
  });

  it('does not join readings so far apart that they are not one stream', () => {
    const quiet = Array.from({ length: 40 }, (_, i) => `waiting ${i}`);
    const r = cycleOf(['a:1', 'b:2', 'a:3', 'b:4', ...quiet, 'a:5', 'b:6']);
    expect(r.samples).toEqual([]);
    expect(r.p.parser).toBeUndefined();
  });

  it('gives null to a label a pass missed, whether its line was skipped or came last', () => {
    const r = cycleOf(['a:1', 'b:2', 'c:3', 'a:4', 'b:5', 'c:6']);
    const after = samplesOf(feedAll(r.p, ['a:7', 'c:8', 'a:9', 'b:10', 'a:11'], 50));
    expect(after.map((s) => s.values)).toEqual([
      { a: 7, b: null, c: 8 },
      { a: 9, b: 10, c: null },
    ]);
  });

  it('merges the units of a pass', () => {
    const r = cycleOf(['temp:21C', 'hum:40%', 'temp:22C', 'hum:41%', 'temp:23C', 'hum:42%']);
    expect(r.samples[1]).toMatchObject({
      values: { temp: 22, hum: 41 },
      units: { temp: 'C', hum: '%' },
    });
  });

  it('gives null to a failed sensor, whose line alone has no number to read', () => {
    const r = cycleOf(['temp:21C', 'hum:40%', 'temp:22C', 'hum:41%', 'temp:23C', 'hum:42%']);
    const out = feedAll(r.p, ['temp:nanC', 'hum:43%'], 50);
    expect(logsOf(out)).toEqual(['temp:nanC']);
    expect(samplesOf(out).map((s) => s.values)).toEqual([{ temp: null, hum: 43 }]);
  });

  it('keeps a `__proto__` label as an own property of a merged sample', () => {
    const r = cycleOf(['__proto__:1', 'b:2', '__proto__:3', 'b:4', '__proto__:5', 'b:6']);
    const values = r.samples[0]?.values ?? {};
    expect(Object.entries(values)).toEqual([
      ['__proto__', 1],
      ['b', 2],
    ]);
  });

  it('adds a label printed now and then, with null in the passes that lack it', () => {
    const r = cycleOf(TWO_LABELS);
    const out = feedAll(r.p, ['batt:3.7', 'a:7', 'b:8', 'a:9', 'b:10'], 50);
    expect(logsOf(out)).toEqual([]);
    expect(samplesOf(out).map((s) => s.values)).toEqual([
      { a: 7, b: 8, batt: 3.7 },
      { a: 9, b: 10, batt: null },
    ]);
  });

  it('adds a label in the place it arrived, so the rest of the pass still lines up', () => {
    const r = cycleOf(TWO_LABELS);
    const out = feedAll(r.p, ['a:7', 'batt:3.7', 'b:8', 'a:9', 'batt:3.6', 'b:10'], 50);
    expect(samplesOf(out).map((s) => s.values)).toEqual([
      { a: 7, b: 8, batt: 3.7 },
      { a: 9, b: 10, batt: 3.6 },
    ]);
  });

  it('logs a new label once the cycle is full, rather than growing without limit', () => {
    const pass = Array.from({ length: 8 }, (_, i) => `ch${i}:${i}`);
    const r = cycleOf([...pass, ...pass]);
    const out = feedAll(r.p, ['extra:1', ...pass], 50);
    expect(logsOf(out)).toEqual(['extra:1']);
    expect(samplesOf(out)).toHaveLength(1);
  });

  it('charts the channels of a re-flashed sketch alongside the old ones', () => {
    const r = cycleOf(TWO_LABELS);
    const after = samplesOf(feedAll(r.p, ['x:1', 'y:2', 'x:3', 'y:4', 'x:5'], 50));
    // The new labels join the cycle where they arrived, so x opens each pass.
    expect(after.map((s) => s.values)).toEqual([
      { a: null, b: null, x: 1, y: 2 },
      { a: null, b: null, x: 3, y: 4 },
    ]);
  });

  it('moves from a cycle to CSV once CSV has repeated', () => {
    const r = cycleOf(TWO_LABELS);
    const after = samplesOf(feedAll(r.p, ['1,2', '3,4', '5,6'], 50));
    expect(r.p.parser).toBe('csv');
    expect(after.map((s) => s.values)).toHaveLength(3);
  });

  it('leaves JSON and CSV detection alone', () => {
    expect(samplesOf(feedAll(new TelemetryLineParser(), ['{"a":1}']))).toHaveLength(1);
    const alternating = ['1,2', '3', '4,5', '6'];
    expect(cycleOf(alternating).samples).toEqual([]);
  });

  it('still locks a label that repeats on its own, one sample per line', () => {
    const r = cycleOf(['temp:1', 'temp:2', 'temp:3']);
    expect(r.samples.map((s) => s.values)).toEqual([{ temp: 1 }, { temp: 2 }, { temp: 3 }]);
  });

  it('leaves a forced parser line by line, as a caller who asked for it expects', () => {
    const p = new TelemetryLineParser({ parser: 'labelled' });
    expect(samplesOf(feedAll(p, ['a:1', 'b:2', 'a:3', 'b:4']))).toHaveLength(4);
  });

  it('does not turn lines seen while learning into samples', () => {
    const p = new TelemetryLineParser();
    feedAll(p, [...TWO_LABELS, 'a:7']);
    p.discardHeld();
    expect(samplesOf(p.feed('b:8', 9))).toEqual([
      { kind: 'sample', t: 9, values: { a: null, b: 8 } },
    ]);
    const q = new TelemetryLineParser();
    feedAll(q, ['a:1', 'b:2', 'a:3', 'b:4', 'a:5']);
    q.discardHeld();
    expect(samplesOf(q.feed('b:6', 9))).toEqual([]);
  });

  it('forgets a cycle across a reset', () => {
    const r = cycleOf(TWO_LABELS);
    r.p.reset();
    expect(r.p.parser).toBeUndefined();
    expect(samplesOf(r.p.feed('a:7', 9))).toEqual([]);
  });
});

describe('units', () => {
  it('counts columns rather than tokens against the channel limit', () => {
    const line = Array.from({ length: 40 }, (_, i) => `${i} ms`).join(' ');
    const [sample] = samplesOf(forced('csv', line));
    expect(Object.keys(sample?.values ?? {})).toHaveLength(40);
  });

  it('reads a fixture of labelled lines with units and keeps banner lines as logs', () => {
    const r = runFixture('units.txt');
    expect(r.samples).toHaveLength(5);
    expect(r.logs).toEqual(['Booting sensor node', 'Free heap: 12345 bytes', '2 sensors found']);
    expect(r.samples[0]?.values).toEqual({ temp: 21.5, hum: 40 });
    for (const sample of r.samples) expect(sample.units).toEqual({ temp: 'C', hum: '%' });
  });

  it.each([
    ['temp:21.5C', { temp: 'C' }, { temp: 21.5 }],
    ['temp: 21.5 C, hum: 40 %', { temp: 'C', hum: '%' }, { temp: 21.5, hum: 40 }],
    ['v=3.3V', { v: 'V' }, { v: 3.3 }],
    ['a:1 b:2', undefined, { a: 1, b: 2 }],
    ['a:1 Sensor 2:5', undefined, { a: 1, 'Sensor 2': 5 }],
    ['a:1 V:2', undefined, { a: 1, V: 2 }],
    ['V = 3.3 A = 0.5 W = 1.6', undefined, { V: 3.3, A: 0.5, W: 1.6 }],
    ['V : 3.3 A : 0.5', undefined, { V: 3.3, A: 0.5 }],
    ['val:1 min : 2', undefined, { val: 1, min: 2 }],
    ['V = 3.3 V A = 0.5 A', { V: 'V', A: 'A' }, { V: 3.3, A: 0.5 }],
    ['t:1e3V', { t: 'V' }, { t: 1000 }],
    ['a:nanV b:2', { a: 'V' }, { a: null, b: 2 }],
  ])('labelled %j', (line, units, values) => {
    const [sample] = samplesOf(forced('labelled', line));
    expect(sample?.values).toEqual(values);
    expect(sample?.units).toEqual(units);
    if (units === undefined) expect(sample).not.toHaveProperty('units');
  });

  it('does not take a unit across a comma in a labelled line', () => {
    expect(forced('labelled', 'a:1, V')).toEqual([{ kind: 'log', t: 0, line: 'a:1, V' }]);
  });

  it.each([
    ['21.5C,40%', { ch0: 'C', ch1: '%' }, { ch0: 21.5, ch1: 40 }],
    ['21.5 C,40 %', { ch0: 'C', ch1: '%' }, { ch0: 21.5, ch1: 40 }],
    ['21.5 C\t40 %', { ch0: 'C', ch1: '%' }, { ch0: 21.5, ch1: 40 }],
    ['12.5 ms', { ch0: 'ms' }, { ch0: 12.5 }],
    ['12.5 ms 3.3 V', { ch0: 'ms', ch1: 'V' }, { ch0: 12.5, ch1: 3.3 }],
    ['12.5ms 3.3V', { ch0: 'ms', ch1: 'V' }, { ch0: 12.5, ch1: 3.3 }],
    ['1e3V', { ch0: 'V' }, { ch0: 1000 }],
    ['1.5e3', undefined, { ch0: 1500 }],
    ['1 2 3', undefined, { ch0: 1, ch1: 2, ch2: 3 }],
    ['nan V, 2', { ch0: 'V' }, { ch0: null, ch1: 2 }],
    ['5 m/s², 2 °C', { ch0: 'm/s²', ch1: '°C' }, { ch0: 5, ch1: 2 }],
  ])('csv %j', (line, units, values) => {
    const [sample] = samplesOf(forced('csv', line));
    expect(sample?.values).toEqual(values);
    expect(sample?.units).toEqual(units);
  });

  it.each([
    'V 12',
    '12 V V',
    '5eV',
    '5 a day',
    '5 in queue',
    '5 errors',
    '3 retries',
    '2 sensors found',
    'Free heap: 12345 bytes',
    '12345 bytes',
    '0x3f V',
    '2024-01-02',
    '12:34:56',
    'V',
    'nan V',
  ])('keeps %j a log line in csv mode', (line) => {
    expect(samplesOf(forced('csv', line))).toEqual([]);
  });

  it.each(['id:12ab', 'Build:2021a', 'Free heap: 12345 bytes', 'n:5 a day', 'Time: 12:34:56'])(
    'keeps %j a log line in labelled mode',
    (line) => {
      expect(samplesOf(forced('labelled', line))).toEqual([]);
    },
  );

  it('keeps "Free heap: 12345 bytes" a log line in auto mode', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['Free heap: 12345 bytes', 'Free heap: 12344 bytes']);
    expect(samplesOf(out)).toEqual([]);
    expect(logsOf(out)).toHaveLength(2);
  });

  it('names a unit after the header column it sits under', () => {
    const p = new TelemetryLineParser();
    const out = feedAll(p, ['temp,hum', '21.5C,40%']);
    expect(samplesOf(out)[0]).toEqual({
      kind: 'sample',
      t: 1,
      values: { temp: 21.5, hum: 40 },
      units: { temp: 'C', hum: '%' },
    });
  });

  it('names a unit after an explicit channel name', () => {
    const p = new TelemetryLineParser({ parser: 'csv', channelNames: ['dt'] });
    expect(samplesOf(p.feed('12.5 ms', 0))[0]?.units).toEqual({ dt: 'ms' });
  });

  it('keeps an own __proto__ units entry without touching the prototype', () => {
    const [sample] = samplesOf(forced('labelled', '__proto__:1V'));
    expect(Object.hasOwn(sample?.units ?? {}, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(sample?.units)).toBe(Object.prototype);
  });

  it('ignores json string values, so a unit string never becomes a unit', () => {
    const [sample] = samplesOf(forced('json', '{"temp":21.5,"unit":"C"}'));
    expect(sample).toEqual({ kind: 'sample', t: 0, values: { temp: 21.5 } });
  });

  it('lets matching units confirm a csv shape', () => {
    const out = feedAll(new TelemetryLineParser(), ['12.5 ms', '13.1 ms']);
    expect(samplesOf(out)).toHaveLength(2);
    expect(samplesOf(out)[1]?.units).toEqual({ ch0: 'ms' });
  });

  it('does not let a csv line with different units confirm another', () => {
    const p = new TelemetryLineParser();
    expect(samplesOf(feedAll(p, ['12 ms', '3 V']))).toEqual([]);
    expect(p.parser).toBeUndefined();
  });

  it('fits a locked csv line of the same width even when its units differ', () => {
    const p = new TelemetryLineParser();
    feedAll(p, ['12.5 ms', '13.1 ms']);
    expect(samplesOf(p.feed('1.2 s', 9))[0]?.units).toEqual({ ch0: 's' });
  });

  it('keeps the same-names rule for labelled candidates whatever the units', () => {
    const out = feedAll(new TelemetryLineParser(), ['a:1V', 'a:2A']);
    expect(samplesOf(out)).toHaveLength(2);
  });

  it('finishes 4 KiB lines of digits and of unit-like text quickly', () => {
    const lines = [
      '1'.repeat(4096),
      `${'1'.repeat(4095)}V`,
      `${'1 '.repeat(2047)}V`,
      `${'1 V '.repeat(1000)}`,
      `1,${'m/s'.repeat(1365)}`,
      `a:1${' '.repeat(4000)}V`,
      'a:1 '.repeat(1000),
      `${'V'.repeat(4096)}`,
      `1${'e'.repeat(4000)}`,
    ];
    const started = performance.now();
    for (const kind of [undefined, 'csv', 'labelled'] as const) {
      feedAll(new TelemetryLineParser(kind ? { parser: kind } : {}), lines);
    }
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe('validateTelemetryOptions', () => {
  it('accepts no names, a forced kind, and valid names', () => {
    expect(() => validateTelemetryOptions({})).not.toThrow();
    expect(() => validateTelemetryOptions({ parser: 'json' })).not.toThrow();
    expect(() =>
      validateTelemetryOptions({ channelNames: ['a', 'b', 'x'.repeat(MAX_NAME_CHARS)] }),
    ).not.toThrow();
  });

  it.each([
    ['an empty name', ['a', '']],
    ['a duplicate', ['a', 'a']],
    ['a too-long name', ['x'.repeat(MAX_NAME_CHARS + 1)]],
    ['too many names', Array.from({ length: MAX_CHANNELS + 1 }, (_, i) => `c${i}`)],
    ['a control character', ['a\nb']],
    ['a DEL character', ['a\u007fb']],
  ])('rejects %s with INVALID_ARGUMENT and a remediation', (_label, channelNames) => {
    try {
      validateTelemetryOptions({ channelNames });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(EmbeddedError);
      const e = err as EmbeddedError;
      expect(e.code).toBe('INVALID_ARGUMENT');
      expect(e.remediation?.length).toBeGreaterThan(0);
    }
  });
});
