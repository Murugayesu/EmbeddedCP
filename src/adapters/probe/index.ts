/**
 * The vendor-neutral debug-probe adapter.
 *
 * Every other adapter flashes through a vendor's own tool, which leaves nRF, SAM,
 * RP2 and other ARM users, and anyone on macOS or Linux who will not install ST's
 * tools, with no way to program a chip. Four tools cover that. probe-rs does the
 * work: one binary for ST-Link, J-Link and CMSIS-DAP on every OS. OpenOCD is a
 * flashing fallback from a fixed template (see `openocd.ts`).
 *
 * Never exposed, by design: chip erase, `--allow-erase-all`, nrf-recover, option
 * bytes, APPROTECT, probe-rs `debug`, `run`, `gdb`, `read` and `write`, and any
 * free-form argument, Tcl or debugger command.
 *
 * nrfutil is not used. Nordic's reference pages could not be read when this was
 * written, and second-hand reports say `device program` defaults to erasing the
 * whole chip, which is too dangerous to get wrong from a forum post. [R]
 */

import type { DoctorReport } from '../../core/diagnostics.js';
import { OPENOCD } from '../../core/toolchain/candidates.js';
import type { ToolRegistrar } from '../../mcp/registrar.js';
import type { AdapterContext, DiscoveryReport, ToolchainAdapter } from '../types.js';
import { discoverProbe, probeDoctor } from './doctor.js';
import { runtimeFor } from './runtime.js';
import { PROBE_RS } from './specs.js';
import type { ProbeToolDeps } from './tools/common.js';
import { registerFlashTool } from './tools/flash.js';
import { registerInfoTool } from './tools/info.js';
import { registerListTool } from './tools/list.js';
import { registerResetTool } from './tools/reset.js';

export const probeAdapter: ToolchainAdapter = {
  id: 'probe',
  displayName: 'Debug probes',
  toolPrefixes: ['probe_'],
  toolSpecs: [PROBE_RS, OPENOCD],

  discover(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DiscoveryReport> {
    return discoverProbe(ctx, options ?? {});
  },

  doctor(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DoctorReport> {
    return probeDoctor(ctx, options ?? {});
  },

  registerTools(reg: ToolRegistrar, ctx: AdapterContext): void {
    const deps: ProbeToolDeps = { ctx, runtime: runtimeFor(ctx) };
    registerListTool(reg, deps);
    registerInfoTool(reg, deps);
    registerFlashTool(reg, deps);
    registerResetTool(reg, deps);
  },
};

export { PROBE_RS } from './specs.js';
