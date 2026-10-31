/**
 * The MicroPython and CircuitPython adapter.
 *
 * Four tools. MicroPython boards are driven through `mpremote` over serial;
 * CircuitPython boards, which mpremote does not reliably support, through their
 * CIRCUITPY USB drive. No tool deletes a file or opens a REPL, `mip` is not offered,
 * and there is no way to pass mpremote a command of the caller's choosing. Python
 * given to `mpy_run` is the exception by design: it can do anything on the board.
 */

import type { DoctorReport } from '../../core/diagnostics.js';
import type { ToolRegistrar } from '../../mcp/registrar.js';
import type { AdapterContext, DiscoveryReport, ToolchainAdapter } from '../types.js';
import { discoverMicropython, micropythonDoctor } from './doctor.js';
import type { DriveOptions } from './drive.js';
import { DEFAULT_DRIVE_OPTIONS } from './drive.js';
import { runtimeFor } from './runtime.js';
import { MPREMOTE } from './specs.js';
import { registerInfoTool } from './tools/info.js';
import { registerLsTool } from './tools/ls.js';
import { registerPutTool } from './tools/put.js';
import { registerRunTool } from './tools/run.js';

/** Separate from the adapter so a test can substitute a drive that never answers. */
export function registerMicropythonTools(
  reg: ToolRegistrar,
  ctx: AdapterContext,
  drive: DriveOptions = DEFAULT_DRIVE_OPTIONS,
): void {
  const deps = { ctx, runtime: runtimeFor(ctx), drive };
  registerInfoTool(reg, deps);
  registerLsTool(reg, deps);
  registerPutTool(reg, deps);
  registerRunTool(reg, deps);
}

export const micropythonAdapter: ToolchainAdapter = {
  id: 'micropython',
  displayName: 'MicroPython / CircuitPython',
  toolPrefixes: ['mpy_'],
  toolSpecs: [MPREMOTE],

  discover(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DiscoveryReport> {
    return discoverMicropython(ctx, options ?? {});
  },

  doctor(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DoctorReport> {
    return micropythonDoctor(ctx, options ?? {});
  },

  registerTools(reg: ToolRegistrar, ctx: AdapterContext): void {
    registerMicropythonTools(reg, ctx);
  },
};

export { MPREMOTE } from './specs.js';
