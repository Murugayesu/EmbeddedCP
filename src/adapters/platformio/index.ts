/**
 * The PlatformIO toolchain adapter.
 *
 * PlatformIO reaches well over a thousand boards (ESP8266, ESP32, STM32, nRF52,
 * RP2040, Teensy, SAM, AVR, RISC-V) through one CLI, on every OS, so this is the
 * widest single adapter. Four tools, because some clients cap the total across
 * every server a user has installed. There is no pio_doctor tool: the full report
 * is available through `ToolchainAdapter.doctor`.
 *
 * Never exposed, by design: any `pio run` target other than a build or a firmware
 * upload (`fuses`, `erase`, `bootloader`, `uploadfs`, `nobuild`), free-form CLI
 * arguments, and PlatformIO's own choice of which board to write to.
 */

import type { DoctorReport } from '../../core/diagnostics.js';
import type { ToolRegistrar } from '../../mcp/registrar.js';
import type { AdapterContext, DiscoveryReport, ToolchainAdapter } from '../types.js';
import { discoverPlatformio, platformioDoctor } from './doctor.js';
import { runtimeFor } from './runtime.js';
import { PIO } from './specs.js';
import { registerBoardsTool } from './tools/boards.js';
import { registerBuildTool } from './tools/build.js';
import type { PioToolDeps } from './tools/common.js';
import { registerInitTool } from './tools/init.js';
import { registerUploadTool } from './tools/upload.js';

export const platformioAdapter: ToolchainAdapter = {
  id: 'platformio',
  displayName: 'PlatformIO',
  toolPrefixes: ['pio_'],
  toolSpecs: [PIO],

  discover(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DiscoveryReport> {
    return discoverPlatformio(ctx, options ?? {});
  },

  doctor(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DoctorReport> {
    return platformioDoctor(ctx, options ?? {});
  },

  registerTools(reg: ToolRegistrar, ctx: AdapterContext): void {
    const deps: PioToolDeps = { ctx, runtime: runtimeFor(ctx) };
    registerBoardsTool(reg, deps);
    registerInitTool(reg, deps);
    registerBuildTool(reg, deps);
    registerUploadTool(reg, deps);
  },
};

export { PIO } from './specs.js';
