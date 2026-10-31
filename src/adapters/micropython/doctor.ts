/**
 * Why the mpy_* tools will or will not work on this machine.
 *
 * A missing mpremote warns rather than fails when a CircuitPython drive is
 * mounted, because that board needs nothing but a file copy. Having no board
 * attached is the normal state of a desk, so it is not a failure either.
 */

import type { DoctorCheck, DoctorReport } from '../../core/diagnostics.js';
import { check, summarize } from '../../core/diagnostics.js';
import type { AdapterContext, DiscoveryReport } from '../types.js';
import type { DriveOptions } from './drive.js';
import { DEFAULT_DRIVE_OPTIONS, detectVolumes } from './drive.js';
import { runtimeFor } from './runtime.js';
import { installSteps, MPREMOTE } from './specs.js';

export async function discoverMicropython(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DiscoveryReport> {
  const cli = await runtimeFor(ctx).locate(options);
  const located = await ctx.locator.locate(MPREMOTE);
  return {
    adapter: 'micropython',
    tools: { [MPREMOTE.id]: located },
    missing: cli ? [] : [MPREMOTE.id],
    notes: [
      cli
        ? `mpremote ${cli.version ?? 'version unknown'} at ${cli.path}${cli.prefix.length > 0 ? ' (as a Python module)' : ''}.`
        : 'mpremote was not found; MicroPython boards cannot be reached over serial.',
    ],
  };
}

export async function micropythonDoctor(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
  drive: DriveOptions = DEFAULT_DRIVE_OPTIONS,
): Promise<DoctorReport> {
  const refresh = options.refresh ?? false;
  const cli = await runtimeFor(ctx).locate({ refresh });
  const volumes = await detectVolumes(ctx.os, drive);
  const checks: DoctorCheck[] = [];

  if (cli) {
    checks.push(
      check('mpremote', 'mpremote', 'ok', `${cli.version ?? 'version unknown'} at ${cli.path}`, {
        detail: cli.prefix.length > 0 ? 'Run as `python -m mpremote`.' : `Found via ${cli.source}.`,
      }),
    );
  } else {
    const trace = await ctx.locator.explain(MPREMOTE, { refresh });
    const nearMisses = trace.attempts.filter((a) => a.outcome !== 'missing');
    checks.push(
      check(
        'mpremote',
        'mpremote',
        volumes.length > 0 ? 'warn' : 'fail',
        'mpremote was not found.',
        {
          detail: [
            `Looked in ${trace.attempts.length} location(s).`,
            ...nearMisses.map((a) => `${a.path}: ${a.outcome}${a.detail ? ` (${a.detail})` : ''}`),
          ].join('\n'),
          remediation: installSteps(ctx.os),
        },
      ),
    );
  }

  checks.push(
    check(
      'circuitpy',
      'CircuitPython drives',
      'ok',
      volumes.length > 0
        ? volumes.map((v) => `${v.path} (${v.version ?? 'version unknown'})`).join(', ')
        : 'None mounted.',
    ),
  );

  const noRoots = ctx.config.projectRoots.length === 0;
  checks.push(
    check(
      'mpy-roots',
      'Allowed project directories',
      noRoots ? 'warn' : 'ok',
      noRoots
        ? 'None configured, so mpy_put and mpy_run cannot use local files.'
        : ctx.config.projectRoots.join(', '),
      noRoots
        ? {
            remediation: [
              'Set EMBEDDED_MCP_PROJECT_ROOTS to the folder holding your Python programs, then restart the MCP host.',
            ],
          }
        : {},
    ),
  );

  return { scope: 'micropython', status: summarize(checks), checks };
}
