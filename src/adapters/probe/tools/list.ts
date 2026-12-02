/**
 * What debug probes are attached.
 *
 * The first call for any non-STM32-specific probe work. No probe attached is a
 * normal, empty answer. OpenOCD has no way to list probes, so without probe-rs the
 * answer says plainly that it cannot tell, rather than claiming there are none,
 * and points at the explicit route `probe_flash` still offers.
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { ListedProbe } from '../parse.js';
import { selectorFor } from '../parse.js';
import { installSteps, probeRsNotFound } from '../runtime.js';
import type { ProbeToolDeps } from './common.js';
import { relatedPorts } from './common.js';

interface ListEntry {
  selector: string;
  name: string;
  serial?: string;
  driver?: string;
  inaccessible: boolean;
  serialPorts: string[];
}

interface ListData {
  /** False when no installed tool can enumerate probes. */
  canList: boolean;
  probeRs?: { path: string; version?: string };
  openocd?: { path: string; version?: string };
  probes: ListEntry[];
  notes: string[];
}

export function registerListTool(reg: ToolRegistrar, deps: ProbeToolDeps): void {
  reg.tool({
    name: 'probe_list',
    title: 'List debug probes',
    description:
      'Lists attached debug probes of any vendor (ST-Link, J-Link, CMSIS-DAP and others) with the ' +
      'selector to pass as `probe`, and where probe-rs and OpenOCD were found. Empty is a normal ' +
      'answer. Use stm32_list_probes instead for ST-Link details on an STM32 board.',
    input: z.object({
      refresh: z
        .boolean()
        .optional()
        .describe('Search for probe-rs and OpenOCD again instead of using the cached location.'),
    }),
    output: z.object({
      canList: z.boolean(),
      probeRs: z.object({ path: z.string(), version: z.string().optional() }).optional(),
      openocd: z.object({ path: z.string(), version: z.string().optional() }).optional(),
      probes: z.array(
        z.object({
          selector: z.string(),
          name: z.string(),
          serial: z.string().optional(),
          driver: z.string().optional(),
          inaccessible: z.boolean(),
          serialPorts: z.array(z.string()),
        }),
      ),
      notes: z.array(z.string()),
    }),
    summarize: (data: ListData) => summarizeList(data),
    handler: async (args, tool): Promise<ListData> => {
      const refresh = args.refresh === true;
      const probeRs = await deps.runtime.probeRs({ refresh });
      const openocd = await deps.runtime.openocd({ refresh });
      if (!probeRs && !openocd) throw probeRsNotFound(deps.ctx.os.platform);

      const data: ListData = { canList: probeRs !== undefined, probes: [], notes: [] };
      if (openocd) {
        data.openocd = {
          path: openocd.path,
          ...(openocd.version ? { version: openocd.version } : {}),
        };
      }
      if (!probeRs) {
        data.notes.push(
          'probe-rs is not installed and OpenOCD cannot list probes, so what is attached is unknown.',
          'probe_flash can still use OpenOCD, given openocdInterface and the probe serial.',
          ...installSteps(deps.ctx.os.platform),
        );
        return data;
      }
      data.probeRs = {
        path: probeRs.path,
        ...(probeRs.version ? { version: probeRs.version } : {}),
      };
      const probes = await deps.runtime.listProbes(tool.signal);
      data.probes = await Promise.all(probes.map((p) => entryFor(deps, p)));
      if (probes.some((p) => p.inaccessible)) {
        data.notes.push(
          'A probe marked inaccessible is plugged in but cannot be opened: usually a udev rule on Linux, or the wrong driver on Windows.',
        );
      }
      return data;
    },
  });
}

async function entryFor(deps: ProbeToolDeps, probe: ListedProbe): Promise<ListEntry> {
  const entry: ListEntry = {
    selector: selectorFor(probe),
    name: probe.name,
    inaccessible: probe.inaccessible,
    serialPorts: await relatedPorts(deps.ctx, probe),
  };
  if (probe.serial) entry.serial = probe.serial;
  if (probe.driver) entry.driver = probe.driver;
  return entry;
}

function summarizeList(data: ListData): string {
  const lines: string[] = [];
  if (data.probeRs) {
    lines.push(`probe-rs ${data.probeRs.version ?? '(version unknown)'} at ${data.probeRs.path}.`);
  }
  if (data.openocd) {
    lines.push(`OpenOCD ${data.openocd.version ?? '(version unknown)'} at ${data.openocd.path}.`);
  }
  if (data.canList && data.probes.length === 0) lines.push('No debug probe is attached.');
  for (const p of data.probes) {
    const ports = p.serialPorts.length > 0 ? `, serial output on ${p.serialPorts.join(', ')}` : '';
    lines.push(`${p.name}: ${p.selector}${p.inaccessible ? ' (inaccessible)' : ''}${ports}.`);
  }
  lines.push(...data.notes);
  return lines.join('\n');
}
