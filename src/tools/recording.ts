/**
 * What `telemetry_start` and `serial_open` share about recording to disk: the
 * argument, its root check, and the sentence that has to accompany it.
 *
 * Both tools write files only when `recordTo` is present, so they gate that one
 * argument rather than the whole tool. Keeping the pieces here stops the two
 * descriptions and checks from drifting apart.
 */

import path from 'node:path';
import { z } from 'zod';
import type { Config } from '../core/config/schema.js';
import { EmbeddedError } from '../core/errors.js';
import { resolveInsideRoots } from '../core/paths.js';
import type { RecordingStatus, TelemetryRecorders } from '../core/telemetry/index.js';

/**
 * Appended to every description that lets a board's output reach a file. It names
 * the port because a report records it, and on Linux a by-id path carries the USB
 * serial number.
 */
export const SECRETS_WARNING =
  'Saved files contain whatever the board printed, which can include credentials, and the ' +
  'port name, which can include a USB serial number, so check them before sharing.';

export const RECORD_TO = z
  .string()
  .min(1)
  .max(1024)
  .optional()
  .describe(
    'An absolute path to a folder inside a project directory. Every sample and text line is appended to a CSV there ' +
      'as it arrives, however long the run, and an HTML report is written beside it when the ' +
      `recording ends (telemetry_stop, or the session closing). Needs confirm: true. ${SECRETS_WARNING}`,
  );

export const RECORD_CONFIRM_HINT =
  'Only with recordTo: this writes a CSV, and a report when the recording ends, into that folder.';

export function requireRecorders(recorders: TelemetryRecorders | undefined): TelemetryRecorders {
  if (recorders) return recorders;
  throw new EmbeddedError('INVALID_ARGUMENT', 'Recording is not available on this server.', {
    remediation: ['Call the tool without recordTo, and use telemetry_export to save the buffer.'],
  });
}

/**
 * A relative path would resolve against the server's working directory, which the
 * client cannot see and a host chooses, so where a file lands would be a guess.
 */
export function requireAbsolute(value: string, label: string): void {
  if (path.isAbsolute(value)) return;
  throw new EmbeddedError('INVALID_ARGUMENT', `${label} must be an absolute path.`, {
    remediation: ['Pass the full path, inside a project directory.'],
    details: { argument: label, path: value },
  });
}

/** Resolves without creating anything, so a dry run can report the folder. */
export function resolveRecordTo(recordTo: string, config: Config): Promise<string> {
  requireAbsolute(recordTo, 'recordTo');
  return resolveInsideRoots(recordTo, config.projectRoots, {
    label: 'recordTo folder',
    mustExist: false,
  });
}

export function recordingSentence(recording: RecordingStatus): string {
  return (
    `Recording to ${recording.csv}. A report is written beside it when you call ` +
    `telemetry_stop with sessionId ${recording.sessionId}, or when the session ends.`
  );
}
