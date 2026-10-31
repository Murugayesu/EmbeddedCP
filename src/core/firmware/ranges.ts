/**
 * What every firmware parser here produces: the address ranges a file would write.
 *
 * Kept apart from the parsers so they share one refusal and one way of folding
 * consecutive records into a run. A HEX file holds tens of thousands of records, and
 * the question asked of them is only which memory they reach.
 */

import { EmbeddedError } from '../errors.js';

/** These tools drive 32-bit microcontrollers, so 4 GiB is the end of memory. */
export const ADDRESS_SPACE = 0x1_0000_0000;

/** Far more than a real image holds; a file with more is built to exhaust memory. */
const MAX_RANGES = 1_000_000;

/** An ELF section inside a range, placed where that range puts it. */
export interface SectionSpan {
  name: string;
  start: number;
  end: number;
}

export interface WriteRange {
  start: number;
  /** One past the last byte. */
  end: number;
  /** Where in the file this came from, in words a person can look up. */
  origin: string;
  /** Named ELF sections inside the range; empty for a stripped ELF and other formats. */
  sections: SectionSpan[];
  /**
   * An ELF section's own address, where a segment loads its bytes somewhere else. Only
   * a tool that writes sections rather than segments would put anything here.
   */
  loadedElsewhere?: boolean;
}

export function hex32(value: number): string {
  return `0x${value.toString(16).toUpperCase().padStart(8, '0')}`;
}

/** Nothing was written is the point of this message: a corrupt file never reaches a tool. */
export function malformed(label: string, problem: string): EmbeddedError {
  return new EmbeddedError('ARTIFACT_INVALID', `${label} ${problem}.`, {
    hint: 'Firmware is inspected before anything runs, and a file that cannot be read completely cannot be shown to be safe.',
    remediation: ['Rebuild it, or copy it again; nothing was sent to the board.'],
    details: { file: label, problem },
  });
}

/** Folds records into runs of consecutive addresses, remembering which lines they were. */
export class RecordRuns {
  private readonly runs: Array<{ start: number; end: number; first: number; last: number }> = [];

  constructor(private readonly label: string) {}

  add(start: number, length: number, line: number): void {
    const end = start + length;
    const last = this.runs[this.runs.length - 1];
    if (last && last.end === start) {
      last.end = end;
      last.last = line;
      return;
    }
    if (this.runs.length >= MAX_RANGES) {
      throw malformed(this.label, `has more than ${MAX_RANGES} separate address ranges`);
    }
    this.runs.push({ start, end, first: line, last: line });
  }

  ranges(): WriteRange[] {
    return this.runs.map((run) => ({
      start: run.start,
      end: run.end,
      origin: run.first === run.last ? `line ${run.first}` : `lines ${run.first}-${run.last}`,
      sections: [],
    }));
  }
}
