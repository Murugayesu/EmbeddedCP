/**
 * The ESP adapter's doctor, exposed as a tool.
 */

import { z } from 'zod';
import type { DoctorReport } from '../../../core/diagnostics.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { espidfDoctor } from '../doctor.js';
import type { EspToolDeps } from './deps.js';

export function registerEspDoctorTool(reg: ToolRegistrar, deps: EspToolDeps): void {
  reg.tool({
    name: 'esp_doctor',
    title: 'Diagnose the ESP-IDF toolchain',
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
      'Checks the ESP-IDF installation, its Python and captured build environment, that idf.py ' +
      'actually runs, esptool, the allowed project directories and which ESP boards are connected ' +
      '(including boards missing a USB driver). Run this first whenever an esp_ tool fails.',
    input: z.object({
      refresh: z
        .boolean()
        .optional()
        .describe(
          'Re-discover everything and recapture the environment instead of using the cache.',
        ),
    }),
    summarize: (data: DoctorReport) => renderReport(data),
    handler: async (args): Promise<DoctorReport> =>
      espidfDoctor(deps.ctx, deps.runtime, deps.files, { refresh: args.refresh ?? false }),
  });
}

const SYMBOL: Record<DoctorReport['checks'][number]['status'], string> = {
  ok: 'ok',
  warn: '!!',
  fail: 'XX',
  skip: '--',
};

function renderReport(report: DoctorReport): string {
  const lines = [`espidf: ${report.status}`];
  for (const entry of report.checks) {
    lines.push(`  [${SYMBOL[entry.status]}] ${entry.title}: ${entry.summary}`);
    if (entry.detail) for (const line of entry.detail.split('\n')) lines.push(`      ${line}`);
    for (const step of entry.remediation ?? []) lines.push(`      -> ${step}`);
  }
  return lines.join('\n');
}
