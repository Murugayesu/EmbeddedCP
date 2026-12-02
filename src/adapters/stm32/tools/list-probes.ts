/**
 * What STM32 hardware is attached, and whether the toolchain can drive it.
 *
 * The first call for any STM32 work. It reports each ST-Link with its serial,
 * firmware and board, pairs it with its virtual COM port so a serial monitor
 * can be opened on the right port, and says where STM32_Programmer_CLI was
 * found. With nothing attached it also asks the operating system whether an
 * ST-Link is plugged in with a driver fault, which `-l` alone cannot see. Chips
 * sitting in USB DFU mode are listed too, because they are a target with no probe
 * at all: a Black Pill is otherwise invisible here.
 *
 * Takes no lease. Listing does not attach to a target; it does occupy the
 * probe for a moment, which the adapter's own queue already serialises.
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { DfuDevice, StLinkProbe } from '../parse.js';
import type { VcpMatch } from '../vcp.js';
import { isStLinkVcp, resolveVcp } from '../vcp.js';
import type { Stm32ToolDeps } from './common.js';
import { stLinkDriverFaults, vcpCandidates } from './common.js';

interface ProbeEntry {
  serial: string;
  firmware?: string;
  board?: string;
  /** Whether this kind of ST-Link has a virtual COM port, inferred from its firmware string. */
  hasVcp?: boolean;
  vcpPorts: string[];
  vcpMatch: VcpMatch;
}

interface ListData {
  programmer: { path: string; version?: string; source: string };
  cubeIde?: { path: string; version?: string };
  probes: ProbeEntry[];
  /** Chips in USB DFU mode; pass `port` to stm32_flash to use one. */
  dfuDevices: DfuDevice[];
  /** ST-Link VCPs the serial layer sees that no listed probe claimed. */
  unpairedVcpPorts: string[];
  /** ST devices Windows or macOS sees but cannot use, with the reason. */
  driverProblems: Array<{ description: string; reason: string; remediation: string[] }>;
  notes: string[];
}

export function registerListProbesTool(reg: ToolRegistrar, deps: Stm32ToolDeps): void {
  reg.tool({
    name: 'stm32_list_probes',
    title: 'List ST-Link probes and DFU devices',
    output: z.object({
      programmer: z.object({
        path: z.string(),
        version: z.string().optional(),
        source: z.string(),
      }),
      cubeIde: z.object({ path: z.string(), version: z.string().optional() }).optional(),
      probes: z.array(
        z.object({
          serial: z.string(),
          firmware: z.string().optional(),
          board: z.string().optional(),
          hasVcp: z.boolean().optional(),
          vcpPorts: z.array(z.string()),
          vcpMatch: z.enum(['serial', 'only-candidate', 'none']),
        }),
      ),
      dfuDevices: z.array(
        z.object({
          port: z.string(),
          serial: z.string().optional(),
          productId: z.string().optional(),
          deviceId: z.string().optional(),
          firmware: z.string().optional(),
        }),
      ),
      unpairedVcpPorts: z.array(z.string()),
      driverProblems: z.array(
        z.object({
          description: z.string(),
          reason: z.string(),
          remediation: z.array(z.string()),
        }),
      ),
      notes: z.array(z.string()),
    }),
    description:
      'Lists the attached ST-Link debug probes (on-board on Nucleo/Discovery boards, or a separate ' +
      'dongle for a Blue Pill) with serial number, firmware, board name and the virtual COM port ' +
      'to open for serial output, any chip in USB DFU mode, and where STM32CubeProgrammer was ' +
      'found. Run this first.',
    input: z.object({
      refresh: z
        .boolean()
        .optional()
        .describe('Search for STM32CubeProgrammer again instead of using the cached location.'),
    }),
    summarize: (data: ListData) => summarizeList(data),
    handler: async (args, tool): Promise<ListData> => {
      if (args.refresh) await deps.runtime.programmer({ refresh: true });
      const cli = await deps.runtime.requireProgrammer();
      const listing = await deps.runtime.listProbes(tool.signal);
      const ports = await vcpCandidates(deps.ctx);

      const probes = listing.probes.map((p) => entryFor(p, ports, listing.probes.length));
      const claimed = new Set(probes.flatMap((p) => p.vcpPorts));
      const data: ListData = {
        programmer: {
          path: cli.path,
          source: cli.source,
          ...(cli.version ? { version: cli.version } : {}),
        },
        probes,
        dfuDevices: await deps.runtime.listDfu(tool.signal),
        unpairedVcpPorts: ports
          .filter((p) => isStLinkVcp(p) && !claimed.has(p.path))
          .map((p) => p.path),
        driverProblems: [],
        notes: [],
      };

      const ide = await deps.runtime.cubeIde();
      if (ide) data.cubeIde = { path: ide.path, ...(ide.version ? { version: ide.version } : {}) };
      else
        data.notes.push(
          'STM32CubeIDE was not found, so stm32_build is unavailable; flashing still works.',
        );

      if (probes.length === 0 && data.dfuDevices.length === 0) {
        data.driverProblems = (await stLinkDriverFaults(deps.ctx)).map((d) => ({
          description: d.description,
          reason: d.reason,
          remediation: d.remediation,
        }));
      }
      for (const p of probes) {
        if (p.hasVcp && p.vcpPorts.length === 0) {
          data.notes.push(
            `ST-Link ${p.serial} should have a virtual COM port but none was matched to it; check port_list.`,
          );
        }
      }
      return data;
    },
  });
}

function entryFor(
  probe: StLinkProbe,
  ports: Parameters<typeof resolveVcp>[1],
  count: number,
): ProbeEntry {
  const vcp = resolveVcp(probe.serial, ports, count, probe);
  const entry: ProbeEntry = { serial: probe.serial, vcpPorts: vcp.ports, vcpMatch: vcp.match };
  if (probe.firmware) entry.firmware = probe.firmware.raw;
  if (probe.firmware?.hasVcp !== undefined) entry.hasVcp = probe.firmware.hasVcp;
  if (probe.boardName) entry.board = probe.boardName;
  return entry;
}

function summarizeList(data: ListData): string {
  const lines = [
    `STM32CubeProgrammer ${data.programmer.version ?? '(version unknown)'} at ${data.programmer.path}.`,
  ];
  for (const d of data.dfuDevices) {
    lines.push(
      `A chip is in USB DFU mode as ${d.port}${d.deviceId ? ` (device id ${d.deviceId})` : ''}; use port: "${d.port}".`,
    );
  }
  if (data.probes.length === 0) {
    lines.push('No ST-Link probe is attached.');
    for (const d of data.driverProblems) {
      lines.push(`${d.description} is plugged in but unusable: ${d.reason}`);
      for (const step of d.remediation) lines.push(`  -> ${step}`);
    }
    if (data.driverProblems.length === 0) {
      lines.push(
        'Nucleo/Discovery: connect the USB port marked ST-LINK. Blue Pill: connect the ST-Link dongle to USB and wire SWDIO, SWCLK, GND and 3.3V.',
      );
    }
  }
  for (const p of data.probes) {
    const vcp =
      p.vcpPorts.length > 0
        ? `serial output on ${p.vcpPorts.join(', ')}`
        : p.hasVcp === false
          ? 'no virtual COM port on this probe type; use a USB-serial adapter on the UART pins'
          : 'no virtual COM port matched';
    const name = p.board ? `${p.serial} (${p.board})` : p.serial;
    lines.push(`ST-Link ${name}, firmware ${p.firmware ?? '?'}: ${vcp}.`);
  }
  if (data.unpairedVcpPorts.length > 0) {
    lines.push(`ST-Link VCP port(s) not paired with a probe: ${data.unpairedVcpPorts.join(', ')}.`);
  }
  lines.push(...data.notes);
  return lines.join('\n');
}
