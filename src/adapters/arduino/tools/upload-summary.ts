/**
 * What an upload tells the caller, as data and as text.
 *
 * Split from `upload.ts` because the wording is where the guarantees are stated
 * to a model: whether anything was written, what was flashed, which port it went
 * to and where the board is now.
 */

import path from 'node:path';
import type { BuildReport } from '../build-guard.js';
import type { SectionSize } from '../parse.js';
import type { BoardCheck } from './upload-board-check.js';
import type { PortSource } from './upload-target.js';

export interface SuspendedSession {
  sessionId: string;
  /** Where the session stood once the upload had finished and the lease was released. */
  stateAfter: string;
  /** The session now reading the board, when it came back on another port. */
  movedTo?: { port: string; sessionId: string };
}

export interface UploadData {
  executed: boolean;
  sketch: string;
  fqbn: string;
  /** Absent for a `noPort` upload, where the uploader chooses the device itself. */
  port?: string;
  portSource: PortSource;
  /** What `board list` said about the port, when the caller named it. */
  boardCheck?: BoardCheck;
  /** The platform's upload tool, when `board details` could be read. */
  uploader?: string;
  /** The board can return on another port, and arduino-cli then writes to that one. */
  portMayChange?: boolean;
  /** What the recipe does besides writing the sketch, such as erasing or writing fuses. */
  beyondSketch?: string;
  /** True when the current sources are (or would be) compiled first, in this call. */
  compileFirst: boolean;
  /** The compile argument vector, when compiling first. */
  compileArgs?: string[];
  compileDisplay?: string;
  /** The upload argument vector exactly as it would be, or was, executed. */
  args: string[];
  display: string;
  /**
   * The binary that was, or would be, flashed. Absent on a dry run that
   * compiles first, because that binary does not exist until the compile runs.
   */
  build?: BuildReport;
  /** Memory use of the build that was flashed, when this call compiled it. */
  sections?: SectionSize[];
  compileWarnings?: number;
  durationMs?: number;
  compileMs?: number;
  uploadMs?: number;
  /** The uploader's own output, without arduino-cli's JSON around it. Usually empty. */
  output?: string;
  /** Where the board is after the upload, when that differs from `port`. */
  portAfter?: string;
  /** Our serial sessions on this port that were paused for the upload. */
  suspendedSessions?: SuspendedSession[];
}

function seconds(ms: number | undefined): string {
  return `${Math.round((ms ?? 0) / 1000)}s`;
}

function describeBuild(build: BuildReport | undefined): string | undefined {
  const artifact = build?.artifact;
  if (!build || !artifact) return undefined;
  return (
    `${path.basename(artifact.path)} (${artifact.size} bytes, built ${artifact.modified}, ` +
    `sha256 ${artifact.sha256.slice(0, 12)}) from ${build.buildPath}`
  );
}

function describeSections(sections: SectionSize[] | undefined): string | undefined {
  if (!sections || sections.length === 0) return undefined;
  return sections
    .map((s) =>
      s.maxSize === undefined
        ? `${s.name} ${s.size} bytes`
        : `${s.name} ${s.size} of ${s.maxSize} bytes (${s.percentUsed}%)`,
    )
    .join(', ');
}

/** avrdude's quiet mode prints nothing on success; with -v these are its closing lines. */
const UPLOADER_RESULT_LINE = /bytes of flash (?:written|verified)|verified|verification/i;

function describeBoardCheck(data: UploadData): string | undefined {
  const check = data.boardCheck;
  const where = data.port ?? 'the port';
  if (!check) return undefined;
  switch (check.status) {
    case 'matched':
      return `${where} is detected as ${check.detected.join(' or ')}, which fits ${data.fqbn}.`;
    case 'overridden':
      return `WARNING: ${where} is detected as ${check.detected.join(' or ')}, not ${data.fqbn}; uploading anyway because confirm: true was passed.`;
    case 'unidentified':
      return `WARNING: arduino-cli does not identify any board on ${where}, so it could not be checked against ${data.fqbn}. Confirm with the user that this is the right board.`;
    case 'unchecked':
      return `WARNING: the connected boards could not be listed, so ${where} was not checked against ${data.fqbn}.`;
  }
}

export function summarizeUpload(data: UploadData): string {
  const name = path.basename(data.sketch);
  const where = data.port ?? 'the board the uploader finds';
  const portLine = portExplanation(data);

  if (!data.executed) {
    const lines = ['Dry run. Nothing was written to the board.'];
    if (data.compileFirst) {
      lines.push(
        `Would compile ${name} for ${data.fqbn} from its current sources, then upload that ` +
          `build to ${where} only if the compile succeeds.`,
        portLine,
        `Compile: ${data.compileDisplay ?? ''}`,
      );
    } else {
      lines.push(
        `Would upload the existing build of ${name} to ${where} as ${data.fqbn}, without ` +
          'compiling. It was checked against the current sources and matches.',
        `Binary: ${describeBuild(data.build) ?? 'unknown'}`,
        portLine,
      );
    }
    if (data.portMayChange) {
      lines.push(
        'This board drops off USB for the upload, so arduino-cli may write to the port it comes ' +
          `back on rather than ${where}.`,
      );
    }
    if (data.beyondSketch) lines.push(data.beyondSketch);
    const boardLine = describeBoardCheck(data);
    if (boardLine) lines.push(boardLine);
    lines.push(`Command: ${data.display}`, 'Call again with dryRun omitted to run it.');
    return lines.join('\n');
  }

  const timing = data.compileFirst
    ? `${seconds(data.durationMs)} (compile ${seconds(data.compileMs)}, upload ${seconds(data.uploadMs)})`
    : seconds(data.durationMs);
  const lines = [`Uploaded ${name} to ${where} as ${data.fqbn} in ${timing}.`];
  if (data.boardCheck?.status === 'overridden') lines.push(describeBoardCheck(data) ?? '');
  const binary = describeBuild(data.build);
  if (binary) lines.push(`Flashed ${binary}.`);
  if (data.beyondSketch) lines.push(`As confirmed: ${data.beyondSketch}`);
  if (data.compileFirst) {
    const sizes = describeSections(data.sections);
    lines.push(
      `Built from the current sources in this call${sizes ? `: ${sizes}` : ''}.` +
        (data.compileWarnings ? ` ${data.compileWarnings} compiler warning(s).` : ''),
    );
  } else {
    lines.push(
      'Uploaded existing binaries without compiling, after checking they match the sources.',
    );
  }
  if (data.portAfter) {
    lines.push(
      `The board came back as ${data.portAfter} after the upload; use that port from now on.`,
    );
  }
  const resultLines = (data.output ?? '')
    .split('\n')
    .filter((line) => UPLOADER_RESULT_LINE.test(line))
    .map((line) => line.trim());
  lines.push(...resultLines);
  if (data.args.includes('--verify') && resultLines.length === 0) {
    // A mismatch fails the upload, so reaching here means none was found.
    lines.push('Verification was requested and the uploader reported no mismatch.');
  }
  lines.push(...summarizeSessions(data));
  return lines.join('\n');
}

function portExplanation(data: UploadData): string {
  switch (data.portSource) {
    case 'none':
      return (
        `No port is used: ${data.uploader ?? 'the uploader'} chooses the device itself, so it ` +
        'writes to whichever matching board is in bootloader mode.'
      );
    case 'suggested':
      return (
        'SUGGESTED port, not chosen: it is the only connected board matching the FQBN. A real ' +
        'upload will not use it unless it is passed as `port`, so confirm it is the board meant.'
      );
    default:
      return 'The port was given explicitly.';
  }
}

function summarizeSessions(data: UploadData): string[] {
  const suspended = data.suspendedSessions ?? [];
  if (suspended.length === 0) return [];
  const resumed = suspended.filter((s) => s.stateAfter === 'open');
  const lines: string[] = [];
  if (resumed.length > 0) {
    lines.push(
      `Paused serial session(s) ${resumed.map((s) => s.sessionId).join(', ')} on ${data.port} ` +
        'for the upload, then resumed them; read one to see the board boot.',
    );
  }
  for (const s of suspended) {
    if (s.stateAfter === 'open') continue;
    if (s.movedTo) {
      lines.push(
        `Serial session ${s.sessionId} could not resume on ${data.port} because the board moved. ` +
          `Session ${s.movedTo.sessionId} is now open on ${s.movedTo.port}; read that one.`,
      );
      continue;
    }
    lines.push(
      `Serial session ${s.sessionId} on ${data.port} was paused for the upload but is now ` +
        `${s.stateAfter}; read it for the reason, or open the port again.`,
    );
  }
  return lines;
}
