/**
 * The adapter's doctor, exposed as a tool.
 *
 * Same report `ToolchainAdapter.doctor` returns, rendered as the short text
 * block a model can read back to a user without restructuring it.
 */

import { z } from 'zod';
import type { DoctorReport } from '../../../core/diagnostics.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { arduinoDoctor } from '../doctor.js';
import type { ArduinoToolDeps } from './deps.js';

export function registerArduinoDoctorTool(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_doctor',
    title: 'Diagnose the Arduino toolchain',
    output: z.object({
      scope: z.string(),
      status: z.enum(['ok', 'degraded', 'unusable']),
      checks: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          status: z.enum(['ok', 'warn', 'fail', 'skip']),
          summary: z.string(),
          detail: z.string().optional(),
          remediation: z.array(z.string()).optional(),
          durationMs: z.number().optional(),
        }),
      ),
    }),
    description:
      'Checks whether arduino-cli is installed and usable, which cores are present, whether the ' +
      'sketchbook and project directories can be read, and what is connected. Run this first ' +
      'whenever an Arduino tool fails.',
    input: z.object({
      refresh: z
        .boolean()
        .optional()
        .describe('Re-probe arduino-cli instead of using the cached discovery result.'),
    }),
    summarize: (data: DoctorReport) => renderReport(data),
    handler: async (args): Promise<DoctorReport> =>
      arduinoDoctor(deps.ctx, { refresh: args.refresh ?? false }),
  });
}

function renderReport(report: DoctorReport): string {
  const lines = [`arduino: ${report.status}`];
  for (const entry of report.checks) {
    lines.push(`  [${symbolFor(entry.status)}] ${entry.title}: ${entry.summary}`);
    if (entry.detail) {
      for (const line of entry.detail.split('\n')) lines.push(`      ${line}`);
    }
    for (const step of entry.remediation ?? []) lines.push(`      -> ${step}`);
  }
  return lines.join('\n');
}

function symbolFor(status: DoctorReport['checks'][number]['status']): string {
  switch (status) {
    case 'ok':
      return 'ok';
    case 'warn':
      return '!!';
    case 'fail':
      return 'XX';
    default:
      return '--';
  }
}
