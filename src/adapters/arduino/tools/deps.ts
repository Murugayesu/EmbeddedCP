/**
 * What every arduino_* tool is handed, and the small pieces they all repeat.
 */

import type { ToolContext } from '../../../mcp/registrar.js';
import type { AdapterContext } from '../../types.js';
import type { BuildLedger } from '../build-guard.js';
import type { CallOptions } from '../cli.js';
import type { ArduinoRuntime } from '../locate.js';

export interface ArduinoToolDeps {
  ctx: AdapterContext;
  runtime: ArduinoRuntime;
  /** Compile outcomes, so an upload can refuse binaries a failed compile left behind. */
  builds: BuildLedger;
}

/** Carries the request's cancellation into the subprocess. */
export function callOptions(tool: ToolContext, timeoutMs: number): CallOptions {
  return { timeoutMs, signal: tool.signal };
}

/** `Showing 25 of 176.` — appended whenever a listing was capped. */
export function truncationNote(shown: number, total: number, noun: string): string | undefined {
  if (shown >= total) return undefined;
  return `Showing ${shown} of ${total} ${noun}. Narrow the query to see the rest.`;
}
