/**
 * Port listing, the first thing anyone asks for.
 *
 * An empty list is a normal answer, not an error: no board is plugged in. The
 * distinction that matters is between "nothing connected" and "something
 * connected that this machine cannot talk to", so the result says which of
 * those it is.
 */

import { z } from 'zod';
import type { PortEntry, SerialPortEnumerator } from '../core/serial/enumerator.js';
import type { ToolRegistrar } from '../mcp/registrar.js';

export interface PortToolDeps {
  enumerator: SerialPortEnumerator;
}

interface PortListData {
  ports: PortEntry[];
  backend: { native: string; detail?: string };
  hint?: string;
}

export function registerPortTools(reg: ToolRegistrar, deps: PortToolDeps): void {
  reg.tool({
    name: 'port_list',
    title: 'List serial ports',
    description:
      'Lists the serial ports on this machine, with the USB chip and likely board for each. ' +
      'Returns an empty list when no board is connected, which is not an error.',
    input: z.object({
      includeAll: z
        .boolean()
        .optional()
        .describe('Include Bluetooth and console pseudo-ports that are never development boards.'),
      refresh: z.boolean().optional().describe('Bypass the short enumeration cache.'),
    }),
    summarize: (data: PortListData) => {
      if (data.ports.length === 0) {
        return [
          'No serial ports found.',
          data.hint ?? 'Connect a board over USB, then list the ports again.',
        ].join('\n');
      }
      const lines = data.ports.map((p) => {
        const bits = [p.path, p.friendlyName];
        if (p.serialNumber) bits.push(`serial ${p.serialNumber}`);
        return `- ${bits.join(' — ')}`;
      });
      return [`${data.ports.length} serial port(s):`, ...lines].join('\n');
    },
    handler: async (args): Promise<PortListData> => {
      const ports = await deps.enumerator.list({
        includeAll: args.includeAll ?? false,
        refresh: args.refresh ?? false,
      });
      const backend = await deps.enumerator.backendStatus();

      const data: PortListData = { ports, backend };
      if (ports.length === 0) {
        data.hint =
          backend.native === 'available'
            ? 'No board is connected, or its USB driver is missing. Run embedded_doctor for driver diagnosis.'
            : 'The native serial backend could not be loaded, so no ports can be listed. Run embedded_doctor.';
      }
      return data;
    },
  });
}
