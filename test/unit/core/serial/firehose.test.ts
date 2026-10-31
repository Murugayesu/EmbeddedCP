/**
 * The Firehose load, replayed through a real session without a board.
 *
 * A hardware campaign read 110,920 lines in 10 s at 921600 baud through
 * serial_read with nothing lost. That run needs a board and cannot gate a
 * commit, so this replays the same bytes through SerialSession and
 * FakeSerialBackend. It proves the half that does not need hardware: absolute
 * offsets, drop counts and cursors stay exact while the ring wraps thousands of
 * times, and a reader that falls behind is told precisely what it lost.
 *
 * The stream is generated once and every read is compared byte for byte with it,
 * so a miscount of even one byte shows up as a mismatch rather than as a vague
 * "roughly right" total. Time is virtual; nothing here sleeps.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSession } from '../../../../src/core/serial/session.js';
import type { SerialReadResult } from '../../../../src/core/serial/types.js';

const LINE_COUNT = 110_920;
const RUN_MS = 10_000;
/** A full-speed USB CDC bulk packet, which is what the XIAO C3's native USB delivers. */
const PACKET_BYTES = 64;
const CR = 0x0d;
const LF = 0x0a;
const PAYLOAD = '0123456789abcdef0123456789abcdef';

/** Mirrors the sketch: sum of the ASCII bytes of the decimal sequence number, mod 256. */
function checksumOf(seq: number): number {
  let sum = 0;
  for (const ch of String(seq)) sum += ch.charCodeAt(0);
  return sum & 0xff;
}

function lineText(seq: number): string {
  return `seq=${seq} sum=${checksumOf(seq)} payload=${PAYLOAD}`;
}

interface Truth {
  stream: Buffer;
  /** Absolute offset at which each line starts, indexed by seq. */
  starts: number[];
  startToSeq: Map<number, number>;
}

let cachedTruth: Truth | undefined;

function truth(): Truth {
  if (cachedTruth) return cachedTruth;
  const parts: string[] = [];
  const starts: number[] = [];
  const startToSeq = new Map<number, number>();
  let offset = 0;
  for (let seq = 0; seq < LINE_COUNT; seq++) {
    const text = `${lineText(seq)}\r\n`;
    starts.push(offset);
    startToSeq.set(offset, seq);
    parts.push(text);
    offset += text.length;
  }
  cachedTruth = { stream: Buffer.from(parts.join(''), 'latin1'), starts, startToSeq };
  return cachedTruth;
}

function lineBytes(seq: number): number {
  return lineText(seq).length + 2;
}

/** Splits terminated bytes the way readLines does: CR, LF and CRLF each end one line. */
function referenceSplit(bytes: Buffer): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte !== LF && byte !== CR) continue;
    lines.push(bytes.subarray(start, i).toString('utf8'));
    if (byte === CR && bytes[i + 1] === LF) i++;
    start = i + 1;
  }
  return lines;
}

interface ReadRecord {
  since: number;
  /** Bytes the session had received when the read was made. */
  total: number;
  result: SerialReadResult;
}

interface RunOptions {
  bufferBytes?: number;
  maxBytes?: number;
  /** Deliver this many packets between reads. */
  pollEvery: number;
}

interface Run {
  reads: ReadRecord[];
  /** What was emitted versus what the session reported, at every poll. */
  infoChecks: Array<{ emitted: number; cursor: number; bytesTotal: number }>;
  session: SerialSession;
  bufferBytes: number;
  virtualEndMs: number;
}

const DEFAULT_RING = 256 * 1024;

async function drive(options: RunOptions): Promise<Run> {
  const { stream } = truth();
  let clock = 0;
  const backend = new FakeSerialBackend();
  const bufferBytes = options.bufferBytes ?? DEFAULT_RING;
  const session = new SerialSession({
    id: 'firehose',
    port: '/dev/cu.usbmodem1101',
    options: {
      baud: 921_600,
      ...(options.bufferBytes === undefined ? {} : { bufferBytes: options.bufferBytes }),
    },
    backend,
    logger: silentLogger(),
    now: () => clock,
  });
  await session.start();
  const connection = backend.latest();

  const packets = Math.ceil(stream.length / PACKET_BYTES);
  const reads: ReadRecord[] = [];
  const infoChecks: Run['infoChecks'] = [];
  let cursor = 0;

  for (let i = 0; i < packets; i++) {
    const end = Math.min((i + 1) * PACKET_BYTES, stream.length);
    connection.emit(stream.subarray(i * PACKET_BYTES, end));
    clock = Math.floor(((i + 1) * RUN_MS) / packets);
    if ((i + 1) % options.pollEvery !== 0 && i !== packets - 1) continue;

    const info = session.info();
    infoChecks.push({ emitted: end, cursor: info.cursor, bytesTotal: info.bytesTotal });
    const result = await session.read({
      sinceCursor: cursor,
      waitMs: 0,
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    });
    reads.push({ since: cursor, total: info.cursor, result });
    cursor = result.cursor;
  }
  return { reads, infoChecks, session, bufferBytes, virtualEndMs: clock };
}

interface Walked {
  from: number;
  /** An LF swallowed because it completed a CRLF whose CR was already consumed or evicted. */
  skipped: number;
  /** 1 when the cursor sat on an evicted LF of a line the reader already has. */
  owed: number;
  entries: Array<{ offset: number; text: string; span: number }>;
  end: number;
}

/** Places each returned line at its offset in the true stream. */
function walk(record: ReadRecord, bufferBytes: number): Walked {
  const { stream } = truth();
  const { result } = record;
  const oldest = Math.max(0, record.total - bufferBytes);
  const from = Math.max(record.since, oldest);
  const onCrlf = stream[record.since] === LF && stream[record.since - 1] === CR;
  const owed = record.since < oldest && onCrlf ? 1 : 0;
  let offset = from;
  let skipped = 0;
  if (stream[offset] === LF && stream[offset - 1] === CR) {
    offset += 1;
    skipped = 1;
  }
  const entries: Walked['entries'] = [];
  for (const text of result.lines) {
    const length = Buffer.byteLength(text);
    const crlf =
      stream[offset + length] === CR &&
      stream[offset + length + 1] === LF &&
      offset + length + 2 <= result.cursor;
    const span = length + (crlf ? 2 : 1);
    entries.push({ offset, text, span });
    offset += span;
  }
  return { from, skipped, owed, entries, end: offset };
}

let cachedSlow: Promise<Run> | undefined;

/**
 * Polls every 40 packets (2560 B) but returns at most 2048 B per read from a
 * 4096 B ring, so the backlog grows by 512 B per poll until the ring overruns
 * and every later read has to report a drop.
 */
function slowRun(): Promise<Run> {
  cachedSlow ??= drive({ bufferBytes: 4096, maxBytes: 2048, pollEvery: 40 });
  return cachedSlow;
}

let cachedDraining: Promise<Run> | undefined;

/**
 * Takes everything a 1 KiB ring holds every 40 packets. Each read runs up to the
 * newest byte, so about one in sixty ends on a CR whose LF arrives only in the
 * next packet, and the ring overwrites that LF before the next poll.
 */
function drainingRun(): Promise<Run> {
  cachedDraining ??= drive({ bufferBytes: 1024, pollEvery: 40 });
  return cachedDraining;
}

interface Reconciled {
  droppingReads: number;
  owedLfs: number;
  lostLfs: number;
  fragments: number;
  fragmentBytes: number;
  totalDropped: number;
  missingLines: number;
  missingBytes: number;
  wrongBytes: number;
  violation?: string;
}

/** Sorts every byte below the final cursor into what happened to the line holding it. */
function reconcile(run: Run): Reconciled {
  const { stream, starts, startToSeq } = truth();
  const tally: Reconciled = {
    droppingReads: 0,
    owedLfs: 0,
    lostLfs: 0,
    fragments: 0,
    fragmentBytes: 0,
    totalDropped: 0,
    missingLines: 0,
    missingBytes: 0,
    wrongBytes: 0,
  };
  let lastSeq = -1;
  const delivered = new Set<number>();
  const covered = new Uint8Array(stream.length);

  for (const record of run.reads) {
    const { result } = record;
    const walked = walk(record, run.bufferBytes);
    if (result.dropped > 0) tally.droppingReads++;
    tally.totalDropped += result.dropped;
    tally.owedLfs += walked.owed;
    // A drop that resumes on the LF of a lost CRLF skips it instead of inventing a line.
    if (result.dropped > 0 && walked.skipped === 1) tally.lostLfs++;
    for (let b = record.since; b < walked.end; b++) covered[b] = (covered[b] ?? 0) + 1;
    let fragmentsInRead = 0;

    walked.entries.forEach((entry, position) => {
      const seq = startToSeq.get(entry.offset);
      if (seq === undefined) {
        tally.fragments++;
        fragmentsInRead++;
        tally.fragmentBytes += entry.span;
        if (position !== 0 || result.dropped === 0) {
          tally.violation ??= `fragment not at a resume point: ${entry.text.slice(0, 20)}`;
        }
        return;
      }
      const match = /^seq=(\d+) sum=(\d+) payload=0123456789abcdef0123456789abcdef$/.exec(
        entry.text,
      );
      const ok =
        match !== null &&
        Number(match[1]) === seq &&
        Number(match[2]) === checksumOf(seq) &&
        entry.text === lineText(seq) &&
        seq > lastSeq;
      if (!ok) tally.violation ??= `bad line at seq ${seq}: ${entry.text}`;
      lastSeq = seq;
      delivered.add(seq);
    });
    if (fragmentsInRead > 1) tally.violation ??= 'more than one fragment in a single read';
  }

  const finalCursor = run.reads.at(-1)?.result.cursor ?? 0;
  for (let seq = 0; seq < LINE_COUNT; seq++) {
    if ((starts[seq] ?? Number.POSITIVE_INFINITY) >= finalCursor) break;
    if (delivered.has(seq)) continue;
    tally.missingLines++;
    tally.missingBytes += lineBytes(seq);
  }
  for (let b = 0; b < finalCursor; b++) if (covered[b] !== 1) tally.wrongBytes++;
  return tally;
}

describe('the Firehose sketch and its replay', () => {
  it('still prints the line format this replay generates', () => {
    const sketch = readFileSync(
      fileURLToPath(new URL('../../../fixtures/sketches/Firehose/Firehose.ino', import.meta.url)),
      'utf8',
    );
    expect(sketch).toContain('"seq="');
    expect(sketch).toContain(' sum=');
    expect(sketch).toContain(` payload=${PAYLOAD}`);
    expect(sketch).toContain('Serial.println(');
  });

  it('reproduces the campaign rate: about 629 KiB/s counting CRLF as one byte', () => {
    let bytes = 0;
    for (let seq = 0; seq < LINE_COUNT; seq++) bytes += lineText(seq).length + 1;
    const rate = bytes / 10 / 1024;
    // Computed with seq from 0: 625.6 here against the campaign's 629 (0.5% apart; wire bytes with CRLF would be 636.5).
    expect(rate).toBeGreaterThan(620);
    expect(rate).toBeLessThan(638);
  });
});

describe('a reader that keeps up with the Firehose', () => {
  it('gets every line in order with valid checksums, drops nothing, and ends on the exact stream length', async () => {
    const { stream } = truth();
    const run = await drive({ pollEvery: 16 });

    let index = 0;
    let firstBad: string | undefined;
    for (const { result } of run.reads) {
      for (const line of result.lines) {
        const match = /^seq=(\d+) sum=(\d+) payload=0123456789abcdef0123456789abcdef$/.exec(line);
        const seq = Number(match?.[1]);
        const intact = match !== null && Number(match[2]) === checksumOf(seq);
        if (!intact || seq !== index || line !== lineText(index)) firstBad ??= `${index}: ${line}`;
        index++;
      }
    }

    expect(firstBad).toBeUndefined();
    expect(index).toBe(LINE_COUNT);
    expect(run.reads.every((r) => r.result.dropped === 0)).toBe(true);
    expect(run.reads.at(-1)?.result.cursor).toBe(stream.length);
    expect(run.reads.at(-1)?.result.partial).toBe('');
    expect(run.virtualEndMs).toBe(RUN_MS);
  });
});

describe('a reader that falls behind the Firehose', () => {
  it('stays byte-exact on every read, and the delivered, dropped and unread bytes sum to the stream', async () => {
    const { stream } = truth();
    const run = await slowRun();

    let delivered = 0;
    let dropped = 0;
    let droppingReads = 0;
    let mismatch: string | undefined;
    for (const record of run.reads) {
      const { result } = record;
      const walked = walk(record, run.bufferBytes);
      const expected = referenceSplit(stream.subarray(walked.from + walked.skipped, result.cursor));
      const exact =
        result.dropped === walked.from - record.since - walked.owed &&
        walked.end === result.cursor &&
        JSON.stringify(result.lines) === JSON.stringify(expected);
      if (!exact) mismatch ??= `since=${record.since} dropped=${result.dropped}`;
      delivered += walked.skipped + walked.owed + walked.entries.reduce((n, e) => n + e.span, 0);
      dropped += result.dropped;
      if (result.dropped > 0) droppingReads++;
    }

    expect(mismatch).toBeUndefined();
    // Without this the test would pass for a reader that never fell behind.
    expect(droppingReads).toBeGreaterThan(100);
    expect(dropped).toBeGreaterThan(stream.length / 10);

    const unread = stream.length - (run.reads.at(-1)?.result.cursor ?? 0);
    expect(delivered + dropped + unread).toBe(stream.length);
  });

  // A fragment is the surviving tail of a line whose head was dropped, and a skipped
  // LF is the last byte of one, so together with `dropped` they are every byte of
  // every line that never arrived whole. Nothing else may appear on either side:
  // a delivered line's LF is not in `dropped`, which is what makes this exact.
  it.each([
    ['polls rarely and takes little', slowRun],
    ['drains a small ring on every poll', drainingRun],
  ])('reconciles dropped exactly against the missing seq numbers when it %s', async (_, run) => {
    const tally = reconcile(await run());

    expect(tally.violation).toBeUndefined();
    expect(tally.droppingReads).toBeGreaterThan(100);
    expect(tally.fragments).toBeLessThanOrEqual(tally.droppingReads);
    expect(tally.missingLines).toBeGreaterThan(1000);
    expect(tally.missingBytes).toBe(tally.totalDropped + tally.fragmentBytes + tally.lostLfs);
    // Each byte below the final cursor was delivered or reported dropped, exactly once.
    expect(tally.wrongBytes).toBe(0);
  });

  it('exercises a delivered LF being evicted, so the reconciliation above proves that case', async () => {
    // Without this the draining run could stop landing on a CR and the test above
    // would pass without ever meeting the case it exists for.
    expect((await drainingRun()).reads.length).toBeGreaterThan(1000);
    expect(reconcile(await drainingRun()).owedLfs).toBeGreaterThan(0);
  });

  it('returns a blank line only as the empty tail of a line lost right up to its CR', async () => {
    // The stream holds no blank lines, so any here was made by the reader. A drop
    // that resumes exactly on a CR leaves a line with no text left, which is still
    // reported as the fragment at that resume point. Nothing else may produce one.
    const { stream } = truth();
    let blanks = 0;
    let misplaced = 0;
    for (const run of [await slowRun(), await drainingRun()]) {
      for (const record of run.reads) {
        const { from, skipped } = walk(record, run.bufferBytes);
        record.result.lines.forEach((line, position) => {
          if (line !== '') return;
          blanks++;
          const resumedOnCr = stream[from + skipped] === CR;
          if (position !== 0 || record.result.dropped === 0 || !resumedOnCr) misplaced++;
        });
      }
    }
    expect(misplaced).toBe(0);
    // Deterministic for this stream, and non-zero, so the rule above is really tested.
    expect(blanks).toBeGreaterThan(0);
  });

  it('keeps absolute offsets exact while the ring wraps thousands of times', async () => {
    const { stream } = truth();
    const run = await slowRun();

    expect(Math.floor(stream.length / run.bufferBytes)).toBeGreaterThan(1000);
    expect(run.infoChecks.every((c) => c.cursor === c.emitted && c.bytesTotal === c.emitted)).toBe(
      true,
    );
    const info = run.session.info();
    expect(info.cursor).toBe(stream.length);
    expect(info.bytesTotal).toBe(stream.length);
  });

  it('reports the same drop twice for the same stale cursor, because a read has no side effects on the accounting', async () => {
    const { stream } = truth();
    const run = await slowRun();
    const { session } = run;
    const readStale = () => session.read({ sinceCursor: 100, maxBytes: 2048, waitMs: 0 });

    const first = await readStale();
    // An unrelated reader moving its own cursor must not disturb this one.
    await session.read({ sinceCursor: stream.length - 500, waitMs: 0 });
    const second = await readStale();

    expect(first.dropped).toBe(stream.length - run.bufferBytes - 100);
    expect(second.dropped).toBe(first.dropped);
    expect(second.lines).toEqual(first.lines);
    expect(second.cursor).toBe(first.cursor);
    expect(session.info().cursor).toBe(stream.length);
  });
});
