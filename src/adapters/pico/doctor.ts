/**
 * Why the Pico tools will or will not work on this machine.
 *
 * picotool is optional, so its absence can only ever warn: a machine with nothing
 * installed can still flash any `.uf2`. The report says so before it says anything
 * else, because the usual reading of "tool not found" is that nothing will work.
 * Where picotool is present, the check that matters is whether it can actually
 * reach a board, since on Windows and Linux it often cannot while the drive works.
 */

import type { DoctorCheck, DoctorReport } from '../../core/diagnostics.js';
import { check, summarize, timedCheck } from '../../core/diagnostics.js';
import type { AdapterContext, DiscoveryReport } from '../types.js';
import { installSteps, runtimeFor } from './runtime.js';
import { PICOTOOL } from './specs.js';
import { mountRemediation } from './volumes.js';

export async function discoverPico(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DiscoveryReport> {
  const tool = await runtimeFor(ctx).picotool({ refresh: options.refresh ?? false });
  return {
    adapter: 'pico',
    tools: tool ? { [PICOTOOL.id]: tool } : {},
    // Optional, so it is never reported as something this adapter needs.
    missing: [],
    notes: [
      tool
        ? `picotool ${tool.version ?? '(version unknown)'} at ${tool.path} (via ${tool.source}).`
        : 'picotool was not found. It is optional: .uf2 files flash by copying to the BOOTSEL drive.',
    ],
  };
}

export async function picoDoctor(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DoctorReport> {
  const runtime = runtimeFor(ctx);
  const refresh = options.refresh ?? false;
  const checks: DoctorCheck[] = [];

  checks.push(
    await timedCheck('pico-volumes', 'UF2 drives', async () => {
      const scan = await runtime.scanVolumes();
      const unmounted = scan.unmounted[0];
      if (scan.volumes.length > 0) {
        return {
          status: 'ok',
          summary: scan.volumes
            .map((v) => `${v.path} (${v.board.chip ?? v.info.boardId ?? 'unidentified'})`)
            .join(', '),
        };
      }
      if (unmounted) {
        return {
          status: 'warn',
          summary: 'A board is in BOOTSEL but its drive is not mounted.',
          remediation: mountRemediation(unmounted),
        };
      }
      return {
        status: 'warn',
        summary: 'No UF2 drive is attached.',
        detail: `Looked in ${scan.searched.length} place(s).`,
        remediation: [
          'Hold BOOTSEL while plugging a Pico in, or double-tap reset on other boards.',
        ],
      };
    }),
  );

  const tool = await runtime.picotool({ refresh });
  if (!tool) {
    const trace = await ctx.locator.explain(PICOTOOL, { refresh });
    const nearMisses = trace.attempts.filter((a) => a.outcome !== 'missing');
    checks.push(
      check(
        'pico-picotool',
        'picotool (optional)',
        'warn',
        'Not found. .uf2 files still flash through the drive; .elf, .bin and picotool reboots need it.',
        {
          detail: [
            `Looked in ${trace.attempts.length} location(s).`,
            ...nearMisses.map((a) => `${a.path}: ${a.outcome}${a.detail ? ` (${a.detail})` : ''}`),
          ].join('\n'),
          remediation: installSteps(ctx),
        },
      ),
    );
  } else {
    checks.push(
      check(
        'pico-picotool',
        'picotool (optional)',
        'ok',
        `${tool.version ?? 'version unknown'} at ${tool.path}`,
        { detail: `Found via ${tool.source}.` },
      ),
    );
    checks.push(
      await timedCheck('pico-picotool-access', 'picotool device access', async () => {
        const query = await runtime.queryDevices({ detail: 'device' });
        const blocked = query.blocked.filter(
          (b) => b.reason === 'bootsel-no-access' || b.reason === 'stdio-no-access',
        );
        if (blocked.length > 0) {
          return {
            status: 'warn',
            summary: `picotool sees ${blocked.length} board(s) but cannot open them.`,
            remediation: installSteps(ctx).slice(1),
          };
        }
        return {
          status: 'ok',
          summary:
            query.devices.length > 0
              ? `Reaches ${query.devices.map((d) => d.chip ?? 'a board').join(', ')}.`
              : 'No board in BOOTSEL to test against.',
        };
      }),
    );
  }

  const roots = ctx.config.projectRoots;
  checks.push(
    check(
      'pico-roots',
      'Allowed project directories',
      roots.length === 0 ? 'warn' : 'ok',
      roots.length === 0 ? 'None configured, so no firmware may be flashed.' : roots.join(', '),
      roots.length === 0
        ? {
            remediation: [
              'Set EMBEDDED_MCP_PROJECT_ROOTS to the folder holding your firmware, then restart the MCP host.',
            ],
          }
        : {},
    ),
  );

  return { scope: 'pico', status: summarize(checks), checks };
}
