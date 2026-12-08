export const FIREHOSE_LINE: RegExp;
export const MAX_SAMPLES: number;
export const MAX_SAMPLE_CHARS: number;

export function parseIntOption(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  bounds: { min: number; max: number },
): number;
export function formatSampleText(line: string, maxChars?: number): string;
export function normalizePortKey(port: string): string;

export interface FirehoseAccumulator {
  received: number;
  intact: number;
  garbledPre: number;
  garbledMid: number;
  reversals: number;
  dropped: number;
  bytes: number;
  first: number;
  last: number;
  preSamples: string[];
  midSamples: Array<{ seqBefore: number; text: string }>;
  reversalSamples: Array<{ prevSeq: number; nextSeq: number }>;
}

export interface FirehoseRunSummary {
  durationMs: number;
  bytes: number;
  received: number;
  intact: number;
  garbledPre: number;
  garbledMid: number;
  reversals: number;
  missing: number | null;
  dropped: number;
  first: number;
  last: number;
  linesPerSec: number;
  preSamples: string[];
  midSamples: Array<{ seqBefore: number; text: string }>;
  reversalSamples: Array<{ prevSeq: number; nextSeq: number }>;
  passed: boolean;
  [key: string]: unknown;
}

export function toOpenPath(port: string): string;
export function firehoseChecksum(seq: number): number;
export function createFirehoseAccumulator(): FirehoseAccumulator;
export function tallyFirehoseLines(acc: FirehoseAccumulator, lines: readonly string[]): void;
export function splitCompleteLines(chunks: readonly Buffer[]): {
  lines: string[];
  totalBytes: number;
};
export function summarizeFirehoseRun(
  acc: FirehoseAccumulator,
  durationMs: number,
  extra?: Record<string, unknown>,
): FirehoseRunSummary;
