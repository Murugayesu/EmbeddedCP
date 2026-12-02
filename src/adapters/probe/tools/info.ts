/**
 * Identifying what is on the end of a debug probe.
 *
 * Takes a 'probe' lease: the attach occupies the probe, but a monitor on the
 * board's serial port can stay open, because nothing is being rewritten.
 * [R] probe-rs has never been run here; only its source was read.
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { infoArgv } from '../argv.js';
import { compactOutput, parseDetectedChip } from '../parse.js';
import type { ProbeToolDeps } from './common.js';
import {
  acquireProbe,
  connectUnderResetField,
  leaseKey,
  probeField,
  protocolField,
  resolveProbe,
  speedField,
} from './common.js';

const INFO_TIMEOUT_MS = 45_000;

interface InfoData {
  probe: string;
  detectedChip?: string;
  output: string;
}

export function registerInfoTool(reg: ToolRegistrar, deps: ProbeToolDeps): void {
  reg.tool({
    name: 'probe_info',
    title: 'Identify the chip on a debug probe',
    description:
      'Attaches through a debug probe and reports the chip it detects. Read-only. Needs probe-rs. ' +
      'Run this before flashing an unfamiliar board, and to find the name to pass as `chip`.',
    input: z.object({
      chip: z.string().optional().describe('Chip name, if detection needs help.'),
      probe: probeField,
      protocol: protocolField,
      speedKHz: speedField,
      connectUnderReset: connectUnderResetField,
    }),
    output: z.object({
      probe: z.string(),
      detectedChip: z.string().optional(),
      output: z.string(),
    }),
    summarize: (data: InfoData) => summarizeInfo(data),
    handler: async (args, tool): Promise<InfoData> => {
      const cli = await deps.runtime.requireProbeRs();
      const target = await resolveProbe(deps, args.probe, { dryRun: false, signal: tool.signal });
      const argv = infoArgv({
        ...(args.chip !== undefined ? { chip: args.chip } : {}),
        ...(target.selector !== undefined ? { selector: target.selector } : {}),
        ...(args.protocol !== undefined ? { protocol: args.protocol } : {}),
        ...(args.speedKHz !== undefined ? { speedKHz: args.speedKHz } : {}),
        ...(args.connectUnderReset === true ? { connectUnderReset: true } : {}),
      });

      const lease = await acquireProbe(deps, leaseKey(target.probe ?? {}), 'probe', []);
      try {
        const { stdout, stderr } = await deps.runtime.run('probe-rs', cli, argv, {
          timeoutMs: INFO_TIMEOUT_MS,
          signal: tool.signal,
          operation: 'target identification',
        });
        const output = `${stdout}\n${stderr}`;
        const data: InfoData = {
          probe: target.selector ?? 'unknown',
          output: compactOutput(output),
        };
        const chip = parseDetectedChip(output);
        if (chip) data.detectedChip = chip;
        return data;
      } finally {
        await lease.release();
      }
    },
  });
}

function summarizeInfo(data: InfoData): string {
  return data.detectedChip
    ? `Detected ${data.detectedChip} through probe ${data.probe}.`
    : `Attached through probe ${data.probe}, but could not name the chip:\n${data.output}`;
}
