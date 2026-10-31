/**
 * Why the probe tools will or will not work on this machine.
 *
 * Either backend is enough to flash, so only having neither is a failure. probe-rs
 * alone can list, identify and reset, so its absence is a warning next to OpenOCD.
 * No probe attached is the normal state of a desk, and it warns rather than fails.
 */

import type { DoctorCheck, DoctorReport } from '../../core/diagnostics.js';
import { check, summarize, timedCheck } from '../../core/diagnostics.js';
import { OPENOCD } from '../../core/toolchain/candidates.js';
import type { AdapterContext, DiscoveryReport } from '../types.js';
import { installSteps, runtimeFor } from './runtime.js';
import { PROBE_RS } from './specs.js';

export async function discoverProbe(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DiscoveryReport> {
  const runtime = runtimeFor(ctx);
  const refresh = options.refresh ?? false;
  const probeRs = await runtime.probeRs({ refresh });
  const openocd = await runtime.openocd({ refresh });
  const notes: string[] = [];
  if (probeRs) notes.push(`probe-rs ${probeRs.version ?? 'version unknown'} at ${probeRs.path}.`);
  if (openocd) notes.push(`OpenOCD ${openocd.version ?? 'version unknown'} at ${openocd.path}.`);
  if (!probeRs && !openocd) notes.push('Neither probe-rs nor OpenOCD was found.');
  return {
    adapter: 'probe',
    tools: { [PROBE_RS.id]: probeRs, [OPENOCD.id]: openocd },
    missing: [...(probeRs ? [] : [PROBE_RS.id]), ...(openocd ? [] : [OPENOCD.id])],
    notes,
  };
}

export async function probeDoctor(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DoctorReport> {
  const runtime = runtimeFor(ctx);
  const refresh = options.refresh ?? false;
  const checks: DoctorCheck[] = [];
  const probeRs = await runtime.probeRs({ refresh });
  const openocd = await runtime.openocd({ refresh });

  checks.push(
    probeRs
      ? check(
          'probe-rs',
          'probe-rs',
          'ok',
          `${probeRs.version ?? 'version unknown'} at ${probeRs.path}`,
        )
      : check(
          'probe-rs',
          'probe-rs',
          openocd ? 'warn' : 'fail',
          openocd
            ? 'Not found, so probe_list, probe_info and probe_reset are unavailable.'
            : 'Not found, and neither is OpenOCD, so no probe tool can run.',
          { remediation: installSteps(ctx.os.platform) },
        ),
  );
  checks.push(
    openocd
      ? check(
          'openocd',
          'OpenOCD',
          'ok',
          `${openocd.version ?? 'version unknown'} at ${openocd.path}`,
        )
      : check('openocd', 'OpenOCD', 'warn', 'Not found; probe_flash has no fallback backend.'),
  );
  checks.push(
    check(
      'probe-roots',
      'Allowed project directories',
      ctx.config.projectRoots.length === 0 ? 'fail' : 'ok',
      ctx.config.projectRoots.length === 0
        ? 'None configured, so no firmware may be flashed.'
        : ctx.config.projectRoots.join(', '),
      ctx.config.projectRoots.length === 0
        ? {
            remediation: [
              'Set EMBEDDED_MCP_PROJECT_ROOTS to the folder holding your firmware, then restart the MCP host.',
            ],
          }
        : {},
    ),
  );
  if (probeRs) {
    checks.push(
      await timedCheck('probe-attached', 'Debug probes', async () => {
        const probes = await runtime.listProbes();
        if (probes.length > 0) {
          return { status: 'ok', summary: probes.map((p) => p.name).join(', ') };
        }
        return {
          status: 'warn',
          summary: 'No debug probe is attached.',
          remediation: ['Connect a probe with a data-capable cable.'],
        };
      }),
    );
  }
  return { scope: 'probe', status: summarize(checks), checks };
}
