/**
 * Why the STM32 tools will or will not work on this machine.
 *
 * Ordered the way a failure cascades: without STM32_Programmer_CLI no device
 * operation can run, so nothing past it is checked. STM32CubeIDE is optional
 * (only builds need it), and having no probe attached is the normal state of a
 * desk, so both warn rather than fail.
 */

import type { DoctorCheck, DoctorReport } from '../../core/diagnostics.js';
import { check, summarize, timedCheck } from '../../core/diagnostics.js';
import type { AdapterContext, DiscoveryReport } from '../types.js';
import { runtimeFor } from './runtime.js';
import { STM32_PROGRAMMER_CLI, STM32CUBEIDE_HEADLESS } from './specs.js';
import { stLinkDriverFaults } from './tools/common.js';

export async function discoverStm32(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DiscoveryReport> {
  const runtime = runtimeFor(ctx);
  const refresh = options.refresh ?? false;
  const cli = await runtime.programmer({ refresh });
  const ide = await runtime.cubeIde({ refresh });
  const notes: string[] = [];
  if (cli) {
    notes.push(
      `STM32_Programmer_CLI ${cli.version ?? 'version unknown'} at ${cli.path} (via ${cli.source}).`,
    );
  } else {
    notes.push('STM32_Programmer_CLI was not found; no STM32 device operation can run.');
  }
  if (ide) {
    notes.push(
      `STM32CubeIDE ${ide.version ?? '(version unknown)'} at ${ide.path}, used by stm32_build.`,
    );
  }
  return {
    adapter: 'stm32',
    tools: {
      [STM32_PROGRAMMER_CLI.id]: cli,
      ...(ide ? { [STM32CUBEIDE_HEADLESS.id]: ide } : {}),
    },
    missing: cli ? [] : [STM32_PROGRAMMER_CLI.id],
    notes,
  };
}

export async function stm32Doctor(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DoctorReport> {
  const runtime = runtimeFor(ctx);
  const refresh = options.refresh ?? false;
  const checks: DoctorCheck[] = [];

  const cli = await runtime.programmer({ refresh });
  if (!cli) {
    const trace = await ctx.locator.explain(STM32_PROGRAMMER_CLI, { refresh });
    const nearMisses = trace.attempts.filter((a) => a.outcome !== 'missing');
    checks.push(
      check(
        'stm32-programmer',
        'STM32CubeProgrammer',
        'fail',
        'STM32_Programmer_CLI was not found.',
        {
          detail: [
            `Looked in ${trace.attempts.length} location(s).`,
            ...nearMisses.map((a) => `${a.path}: ${a.outcome}${a.detail ? ` (${a.detail})` : ''}`),
          ].join('\n'),
          remediation: [
            'Install STM32CubeProgrammer from https://www.st.com/en/development-tools/stm32cubeprog.html.',
            'Or set STM32_PROGRAMMER_CLI_PATH to the full path of STM32_Programmer_CLI and restart the MCP host.',
          ],
        },
      ),
    );
    return { scope: 'stm32', status: summarize(checks), checks };
  }
  checks.push(
    check(
      'stm32-programmer',
      'STM32CubeProgrammer',
      'ok',
      `${cli.version ?? 'version unknown'} at ${cli.path}`,
      { detail: `Found via ${cli.source}.` },
    ),
  );

  const ide = await runtime.cubeIde({ refresh });
  checks.push(
    ide
      ? check(
          'stm32-cubeide',
          'STM32CubeIDE (builds)',
          'ok',
          `${ide.version ?? 'version unknown'} at ${ide.path}`,
        )
      : check(
          'stm32-cubeide',
          'STM32CubeIDE (builds)',
          'warn',
          'Not found, so stm32_build is unavailable.',
          {
            remediation: [
              'Install STM32CubeIDE to build projects here, or build elsewhere and flash the .elf with stm32_flash.',
            ],
          },
        ),
  );

  checks.push(
    check(
      'stm32-roots',
      'Allowed project directories',
      ctx.config.projectRoots.length === 0 ? 'fail' : 'ok',
      ctx.config.projectRoots.length === 0
        ? 'None configured, so no firmware may be built or flashed.'
        : ctx.config.projectRoots.join(', '),
      ctx.config.projectRoots.length === 0
        ? {
            remediation: [
              'Set EMBEDDED_MCP_PROJECT_ROOTS to the folder holding your STM32 projects (e.g. the STM32CubeIDE workspace), then restart the MCP host.',
            ],
          }
        : {},
    ),
  );

  checks.push(
    await timedCheck('stm32-probes', 'ST-Link probes', async () => {
      const listing = await runtime.listProbes();
      if (listing.probes.length > 0) {
        return {
          status: 'ok',
          summary: listing.probes
            .map(
              (p) =>
                `${p.serial}${p.boardName ? ` (${p.boardName})` : ''} fw ${p.firmware?.raw ?? '?'}`,
            )
            .join(', '),
        };
      }
      const faults = await stLinkDriverFaults(ctx);
      const first = faults[0];
      return {
        status: 'warn',
        summary: first
          ? `${first.description} is attached but unusable.`
          : 'No ST-Link is attached.',
        ...(first ? { detail: first.reason } : {}),
        remediation: first?.remediation ?? [
          'Nucleo/Discovery: connect the USB port marked ST-LINK. Blue Pill: connect the ST-Link dongle and wire SWDIO, SWCLK, GND, 3.3V.',
        ],
      };
    }),
  );

  return { scope: 'stm32', status: summarize(checks), checks };
}
