/**
 * The Raspberry Pi computer adapter: Pi 3, 4, 5 and Zero 2 W.
 *
 * These are Linux computers rather than microcontrollers, so nothing is flashed.
 * Two tools, both over OpenSSH: read facts, and copy a project across. Arbitrary
 * remote execution is never offered, and the only remote command this adapter can
 * send is one fixed constant (see `argv.ts`).
 */

import type { DoctorReport } from '../../core/diagnostics.js';
import type { ToolRegistrar } from '../../mcp/registrar.js';
import type { AdapterContext, DiscoveryReport, ToolchainAdapter } from '../types.js';
import { discoverRpi, rpiDoctor } from './doctor.js';
import type { RpiOptions } from './runtime.js';
import { RpiRuntime } from './runtime.js';
import { SCP, SSH } from './specs.js';
import { registerDeployTool } from './tools/deploy.js';
import { registerInfoTool } from './tools/info.js';

/** Separate from the adapter so a test can inject a Pi's files and a shell. */
export function registerRpiTools(
  reg: ToolRegistrar,
  ctx: AdapterContext,
  options: RpiOptions = {},
): void {
  const runtime = new RpiRuntime(ctx, options);
  registerInfoTool(reg, runtime);
  registerDeployTool(reg, runtime);
}

export const rpiAdapter: ToolchainAdapter = {
  id: 'rpi',
  displayName: 'Raspberry Pi (Linux)',
  toolPrefixes: ['rpi_'],
  toolSpecs: [SSH, SCP],

  discover(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DiscoveryReport> {
    return discoverRpi(ctx, options ?? {});
  },

  doctor(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DoctorReport> {
    return rpiDoctor(new RpiRuntime(ctx), options ?? {});
  },

  registerTools(reg: ToolRegistrar, ctx: AdapterContext): void {
    registerRpiTools(reg, ctx);
  },
};

export { SCP, SSH } from './specs.js';
