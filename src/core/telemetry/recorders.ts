/**
 * Owns every recording in the process: starts them, finds the newest for a
 * session, and finishes them all at shutdown.
 *
 * Separate from the recording itself so the host can await `finishAll()` after
 * the sessions close and before the ports are released, whichever way each
 * recording ended, and still get exactly one report apiece.
 */

import type { ReportFacts } from '../dashboard/report-types.js';
import { EmbeddedError } from '../errors.js';
import type { RecorderDeps, RecordingStatus } from './recorder.js';
import { Recording } from './recorder.js';
import { createUnique, recordingStamp, safeFileStem } from './recording-file.js';

const RETAINED_RECORDINGS = 50;

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class TelemetryRecorders {
  private readonly all: Recording[] = [];
  private readonly starting = new Map<string, Promise<Recording>>();

  constructor(private readonly deps: RecorderDeps) {}

  /** The newest recording for a session, finished or not. */
  status(sessionId: string): RecordingStatus | undefined {
    return this.latest(sessionId)?.status();
  }

  list(): RecordingStatus[] {
    return this.all.map((r) => r.status());
  }

  /** A recording that is still running, if any. */
  active(sessionId: string): RecordingStatus | undefined {
    const found = this.latest(sessionId);
    return found?.recording ? found.status() : undefined;
  }

  warnings(sessionId: string): string[] {
    return this.latest(sessionId)?.status().warnings ?? [];
  }

  /**
   * Refuses a second folder for a session that is already recording, and returns
   * the running recording when the folder is the same. Callable before starting
   * the parser, so a refusal changes nothing.
   */
  check(sessionId: string, dir: string): RecordingStatus | undefined {
    const existing = this.latest(sessionId);
    if (!existing?.recording) return undefined;
    if (existing.dir !== dir) {
      throw new EmbeddedError(
        'INVALID_ARGUMENT',
        `Session ${sessionId} is already recording to \`${existing.dir}\`.`,
        {
          remediation: [
            `Call telemetry_stop with sessionId ${sessionId} to finish that recording, then start again with the new folder.`,
            'Or pass the same recordTo folder to keep the current recording.',
          ],
          details: { sessionId, recordingTo: existing.dir, requested: dir },
        },
      );
    }
    return existing.status();
  }

  /**
   * `dir` must already have passed the project-root check. Recording to the folder
   * a session already records to returns that recording unchanged.
   */
  async start(sessionId: string, dir: string): Promise<RecordingStatus> {
    const pending = this.starting.get(sessionId);
    if (pending) await pending.catch(() => undefined);
    const existing = this.check(sessionId, dir);
    if (existing) return existing;
    const creating = this.create(sessionId, dir);
    this.starting.set(sessionId, creating);
    try {
      const recording = await creating;
      return recording.status();
    } finally {
      this.starting.delete(sessionId);
    }
  }

  /** Finishes the newest recording of a session; undefined when it never had one. */
  async stop(sessionId: string): Promise<RecordingStatus | undefined> {
    // A recording joins the list once its file exists, so a stop arriving first
    // would find nothing and leave it running with no way to end it.
    await this.starting.get(sessionId)?.catch(() => undefined);
    return this.latest(sessionId)?.finish();
  }

  /** For shutdown: every recording gets its report before the process goes. */
  async finishAll(): Promise<void> {
    await Promise.allSettled([...this.starting.values()]);
    await Promise.all(this.all.map((r) => r.finish()));
  }

  private latest(sessionId: string): Recording | undefined {
    for (let i = this.all.length - 1; i >= 0; i--) {
      const found = this.all[i];
      if (found?.sessionId === sessionId) return found;
    }
    return undefined;
  }

  private async create(sessionId: string, dir: string): Promise<Recording> {
    const now = this.deps.now ?? Date.now;
    const info = this.deps.sessions.list().find((s) => s.sessionId === sessionId);
    const seed = this.deps.telemetry.status(sessionId).channels;
    const started = now();
    const stem = `${safeFileStem(info?.label, sessionId)}-${recordingStamp(started)}`;
    const facts: Omit<ReportFacts, 'parser'> = { sessionId };
    if (info?.label !== undefined) facts.label = info.label;
    if (info) {
      facts.port = info.port;
      facts.baud = info.baud;
    }
    // Nothing above awaits: the subscription must exist before the first await.
    const recording = new Recording(this.deps, sessionId, dir, facts, seed);
    try {
      await recording.attach(await createUnique(dir, stem, '.csv', this.deps.roots));
    } catch (err) {
      recording.abandon();
      if (err instanceof EmbeddedError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      throw new EmbeddedError(
        code === 'EACCES' || code === 'EPERM' ? 'PERMISSION_DENIED' : 'INVALID_ARGUMENT',
        `A recording cannot be created in \`${dir}\` (${describe(err)}).`,
        { remediation: ['Choose a recordTo folder you can write to, inside a project directory.'] },
      );
    }
    this.all.push(recording);
    this.trim();
    return recording;
  }

  private trim(): void {
    while (this.all.length > RETAINED_RECORDINGS) {
      const index = this.all.findIndex((r) => !r.recording);
      if (index < 0) return;
      this.all.splice(index, 1);
    }
  }
}
