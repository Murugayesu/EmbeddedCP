/**
 * The `telemetry_dashboard` tool: a live chart in the user's browser.
 *
 * A model cannot draw a streaming chart in chat, so the tool starts a loopback
 * web page and hands back its link. One tool name covers three actions with
 * different risk, so the confirmation tier is chosen per call: only `start`
 * binds a socket and needs the user's consent.
 */

import { z } from 'zod';
import type { BrowserOpenResult } from '../core/dashboard/opener.js';
import { openInBrowser } from '../core/dashboard/opener.js';
import type { DashboardControl, DashboardStatus } from '../core/dashboard/types.js';
import { EmbeddedError } from '../core/errors.js';
import type { OsInfo } from '../core/os/platform.js';
import type { ProcessRunner } from '../core/process/runner.js';
import type { TelemetryHub } from '../core/telemetry/index.js';
import type { LocatedTool, ToolSpec } from '../core/toolchain/locator.js';
import type { ToolRegistrar } from '../mcp/registrar.js';

export interface DashboardToolDeps {
  dashboard: DashboardControl;
  os: OsInfo;
  runner: ProcessRunner;
  locate: (spec: ToolSpec) => Promise<LocatedTool | undefined>;
  /**
   * Makes sure the session is being parsed. Without this a page on a session
   * nobody called telemetry_start for would wait for numbers that never come.
   */
  ensureCapture: (sessionId: string) => void;
  /** Test seam for the opener's grace period. */
  graceMs?: number;
}

interface DashboardData {
  action: 'start' | 'stop' | 'status';
  status: DashboardStatus;
  url?: string;
  browser?: BrowserOpenResult;
}

/**
 * Starts parsing unless it is running already.
 *
 * Not unconditional: starting again with default options would discard a parser
 * the user forced through telemetry_start.
 */
export function captureWith(
  telemetry: Pick<TelemetryHub, 'start' | 'status'>,
): (sessionId: string) => void {
  return (sessionId) => {
    if (!telemetry.status(sessionId).running) telemetry.start(sessionId);
  };
}

export function registerDashboardTools(reg: ToolRegistrar, deps: DashboardToolDeps): void {
  reg.tool({
    name: 'telemetry_dashboard',
    title: 'Live telemetry dashboard',
    output: z.object({
      action: z.enum(['start', 'stop', 'status']),
      status: z.object({
        running: z.boolean(),
        host: z.string().optional(),
        port: z.number().optional(),
        sessions: z.array(z.object({ sessionId: z.string(), url: z.string() })),
        clients: z.number(),
        idleStopMs: z.number(),
      }),
      url: z.string().optional(),
      browser: z
        .object({
          opened: z.boolean(),
          display: z.string().optional(),
          error: z.string().optional(),
        })
        .optional(),
    }),
    description:
      "Serves a live chart of an open serial session's telemetry in the browser. You cannot draw " +
      'a live chart in chat, so show the user the returned URL (start also opens it when ' +
      'openBrowser is true). The server listens on loopback only, behind a secret token in the ' +
      'URL, and no data leaves the machine. It stops itself when no page has been connected ' +
      'for a while. openBrowser hands the browser a single-use link that expires in 60 seconds, ' +
      'because a command line can be read by other users; the returned URL is the real one, so ' +
      'on a shared computer treat it as a password. action start needs a sessionId from serial_list and confirm: true, and ' +
      'begins parsing the session if telemetry_start has not; stop and status need no ' +
      'confirmation.',
    destructive: 'local',
    tierForCall: (args) => (args.action === 'start' ? 'local' : 'none'),
    confirmHint:
      'Start only: this starts a local web server on 127.0.0.1 and, with openBrowser, opens the ' +
      'default browser.',
    // It binds a loopback socket and destroys nothing.
    annotations: { destructiveHint: false, openWorldHint: false },
    input: z.object({
      action: z.enum(['start', 'stop', 'status']),
      sessionId: z
        .string()
        .optional()
        .describe('Required for start. A session id from serial_list.'),
      openBrowser: z
        .boolean()
        .optional()
        .describe('Start only: also open the default browser. Ignored by stop and status.'),
    }),
    summarize: summarizeDashboard,
    handler: async (args): Promise<DashboardData> => {
      if (args.action === 'stop') {
        await deps.dashboard.stop();
        return { action: 'stop', status: deps.dashboard.status() };
      }
      if (args.action === 'status') {
        return { action: 'status', status: deps.dashboard.status() };
      }
      if (args.sessionId === undefined || args.sessionId === '') {
        throw new EmbeddedError('INVALID_ARGUMENT', 'start needs a sessionId.', {
          remediation: [
            'Call serial_list and pass the sessionId of the open session to chart.',
            'If no session is open, call serial_open first.',
          ],
        });
      }
      deps.ensureCapture(args.sessionId);
      const link = await deps.dashboard.start(args.sessionId);
      const data: DashboardData = {
        action: 'start',
        status: deps.dashboard.status(),
        url: link.url,
      };
      if (args.openBrowser === true) {
        data.browser = await openInBrowser(deps.dashboard.launchUrl(args.sessionId), {
          os: deps.os,
          runner: deps.runner,
          locate: deps.locate,
          ...(deps.graceMs === undefined ? {} : { graceMs: deps.graceMs }),
        });
      }
      return data;
    },
  });
}

function summarizeDashboard(data: DashboardData): string {
  if (data.action === 'start') return summarizeStart(data);
  if (data.action === 'stop') return 'The telemetry dashboard is stopped.';
  return summarizeStatus(data.status);
}

function summarizeStart(data: DashboardData): string {
  const lines = ['The telemetry dashboard is running. Open this link to see the live chart:'];
  lines.push(data.url ?? '');
  if (data.browser?.opened === true) {
    lines.push('The default browser was asked to open it.');
  } else if (data.browser) {
    lines.push(
      `The browser could not be opened (${data.browser.error ?? 'unknown reason'}). ` +
        'Ask the user to open the link above by hand.',
    );
  }
  return lines.join('\n');
}

function summarizeStatus(status: DashboardStatus): string {
  if (!status.running) return 'The telemetry dashboard is not running.';
  const idleSeconds = Math.round(status.idleStopMs / 1000);
  return [
    'The telemetry dashboard is running.',
    ...status.sessions.map((s) => `Session ${s.sessionId}: ${s.url}`),
    `Connected pages: ${status.clients}.`,
    `It stops itself after ${idleSeconds} s with no page connected.`,
  ].join('\n');
}
