/**
 * The Raspberry Pi Pico and generic UF2 adapter.
 *
 * Two independent ways to reach a board, because each covers the other's gap. A
 * mounted UF2 drive needs nothing installed and works for every UF2 bootloader,
 * Adafruit's nRF52 and SAMD boards and the ESP32-S2/S3 included, which is why it
 * stays first-class rather than being a fallback. picotool adds `.elf` and `.bin`
 * loading and resets a running board.
 *
 * Four tools, because some clients cap the total across every server a user has.
 * There is no pico_doctor: pico_list reports what is attached and whether picotool
 * was found, and the full report comes through `ToolchainAdapter.doctor`.
 *
 * Never exposed, by design: picotool's `otp`, `seal`, `encrypt`, `partition`,
 * `erase` and `config` commands, and free-form arguments. RP2350 OTP writes cannot
 * be undone.
 */

import type { DoctorReport } from '../../core/diagnostics.js';
import type { ToolRegistrar } from '../../mcp/registrar.js';
import type { AdapterContext, DiscoveryReport, ToolchainAdapter } from '../types.js';
import { discoverPico, picoDoctor } from './doctor.js';
import type { PicoPlatform } from './runtime.js';
import { runtimeFor } from './runtime.js';
import { PICOTOOL } from './specs.js';
import type { PicoToolDeps } from './tools/common.js';
import { registerFlashTool } from './tools/flash.js';
import { registerInfoTool } from './tools/info.js';
import { registerListTool } from './tools/list.js';
import { registerRebootTool } from './tools/reboot.js';

/** Registers the tools with a chosen platform, which is how tests avoid real drives. */
export function registerPicoTools(
  reg: ToolRegistrar,
  ctx: AdapterContext,
  platform?: PicoPlatform,
): void {
  const deps: PicoToolDeps = { ctx, runtime: runtimeFor(ctx, platform) };
  registerListTool(reg, deps);
  registerInfoTool(reg, deps);
  registerFlashTool(reg, deps);
  registerRebootTool(reg, deps);
}

export const picoAdapter: ToolchainAdapter = {
  id: 'pico',
  displayName: 'Raspberry Pi Pico and UF2 boards',
  toolPrefixes: ['pico_'],
  toolSpecs: [PICOTOOL],

  discover(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DiscoveryReport> {
    return discoverPico(ctx, options ?? {});
  },

  doctor(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DoctorReport> {
    return picoDoctor(ctx, options ?? {});
  },

  registerTools(reg: ToolRegistrar, ctx: AdapterContext): void {
    registerPicoTools(reg, ctx);
  },
};

export { PICOTOOL } from './specs.js';
