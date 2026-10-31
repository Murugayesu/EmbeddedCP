import { describe, expect, it } from 'vitest';
import { estimateRateHz, samplesToCsv } from '../../../../src/core/telemetry/csv.js';
import { RecordBuffer } from '../../../../src/core/telemetry/record-buffer.js';

describe('samplesToCsv', () => {
  it('writes exact bytes for a small case', () => {
    const csv = samplesToCsv(
      [
        { t: 1000, values: { a: 1, b: 2.5 } },
        { t: 1010, values: { a: -3, b: null } },
        { t: 1020, values: { b: 0 } },
      ],
      ['a', 'b'],
    );
    expect(csv).toBe('t_ms,a,b\n1000,1,2.5\n1010,-3,\n1020,,0\n');
  });

  it('writes only a header and newline for no samples', () => {
    expect(samplesToCsv([], ['a'])).toBe('t_ms,a\n');
  });

  it('quotes header cells containing commas, quotes or line breaks', () => {
    const csv = samplesToCsv([], ['a,b', 'say "hi"', 'x\ny', 'p\rq']);
    expect(csv).toBe('t_ms,"a,b","say ""hi""","x\ny","p\rq"\n');
  });

  it('defuses header cells that a spreadsheet would evaluate', () => {
    const csv = samplesToCsv([], ['=SUM(A1)', '+1', '-1', '@x', '\tx', 'ok']);
    expect(csv).toBe("t_ms,'=SUM(A1),'+1,'-1,'@x,'\tx,ok\n");
  });

  it('quotes after prefixing when a defused header also needs quoting', () => {
    expect(samplesToCsv([], ['=a,b'])).toBe('t_ms,"\'=a,b"\n');
    expect(samplesToCsv([], ['\rx'])).toBe('t_ms,"\'\rx"\n');
  });

  it('appends the unit to the header cell and leaves channels without one alone', () => {
    const csv = samplesToCsv([{ t: 1, values: { temp: 21.5, n: 2 } }], ['temp', 'n'], {
      temp: 'C',
    });
    expect(csv).toBe('t_ms,temp (C),n\n1,21.5,2\n');
  });

  it('is unchanged when units is empty or absent', () => {
    expect(samplesToCsv([], ['a'], {})).toBe(samplesToCsv([], ['a']));
  });

  it('defuses and quotes the final header text including its unit', () => {
    expect(samplesToCsv([], ['=a', 'x,y'], { '=a': 'V', 'x,y': 'C' })).toBe(
      't_ms,\'=a (V),"x,y (C)"\n',
    );
  });

  it('ignores a unit keyed by an inherited property name', () => {
    expect(samplesToCsv([], ['constructor'], {})).toBe('t_ms,constructor\n');
  });

  it('leaves negative numeric data cells untouched', () => {
    const csv = samplesToCsv([{ t: 5, values: { a: -1.5, b: 1e21 } }], ['a', 'b']);
    expect(csv).toBe(`t_ms,a,b\n5,-1.5,${String(1e21)}\n`);
  });

  it('leaves null, absent and prototype-named channels empty', () => {
    const csv = samplesToCsv(
      [{ t: 1, values: { a: null } }],
      ['a', 'missing', 'constructor', '__proto__', 'toString'],
    );
    expect(csv).toBe('t_ms,a,missing,constructor,__proto__,toString\n1,,,,,\n');
  });
});

describe('estimateRateHz', () => {
  const buf = (times: number[], capacity = 1000) => {
    const b = new RecordBuffer(capacity);
    for (const t of times) b.pushSample({ t, values: {} });
    return b;
  };

  it('is undefined with fewer than two samples', () => {
    expect(estimateRateHz(buf([]))).toBeUndefined();
    expect(estimateRateHz(buf([5]))).toBeUndefined();
  });

  it('is undefined when every sample shares one millisecond', () => {
    expect(estimateRateHz(buf([7, 7, 7]))).toBeUndefined();
  });

  it('computes samples per second', () => {
    expect(estimateRateHz(buf([0, 100, 200, 300]))).toBe(10);
  });

  it('rounds to two decimals', () => {
    expect(estimateRateHz(buf([0, 300, 600]))).toBe(3.33);
  });

  it('uses only the newest 100 retained samples', () => {
    const times = [0, ...Array.from({ length: 150 }, (_, i) => 100_000 + i * 10)];
    expect(estimateRateHz(buf(times))).toBe(100);
  });

  it('only sees what the bounded buffer retained', () => {
    expect(estimateRateHz(buf([0, 1000, 2000, 2010, 2020], 3))).toBe(100);
  });

  it('skips lines between samples when estimating', () => {
    const b = new RecordBuffer(1000);
    b.pushSample({ t: 0, values: {} });
    b.pushLine('x');
    b.pushLine('y');
    b.pushSample({ t: 500, values: {} });
    expect(estimateRateHz(b)).toBe(2);
  });

  it('gives up on a stream that is almost all log lines', () => {
    const b = new RecordBuffer(5000);
    b.pushSample({ t: 0, values: {} });
    for (let i = 0; i < 1500; i++) b.pushLine('log');
    b.pushSample({ t: 1000, values: {} });
    expect(estimateRateHz(b)).toBeUndefined();
  });
});
