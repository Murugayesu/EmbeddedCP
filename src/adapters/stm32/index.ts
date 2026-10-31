/**
 * The STM32 toolchain adapter.
 *
 * Drives ST's own tools: STM32_Programmer_CLI for every device operation
 * (list, identify, flash, erase, reset) through an ST-Link, or with no probe
 * through the chip's USB DFU or UART bootloader, and STM32CubeIDE's headless
 * builder for builds. Six tools, because some clients cap the total
 * across every server a user has installed. There is no stm32_doctor tool:
 * stm32_list_probes reports where the toolchain was found and what is attached,
 * and the full report is available through `ToolchainAdapter.doctor`.
 *
 * Never exposed, by design: readout protection level 2, option-byte and OTP
 * writes, RDP regression, external loaders, and free-form CLI arguments or
 * debugger commands.
 */

import type { DoctorReport } from '../../core/diagnostics.js';
import type { ToolRegistrar } from '../../mcp/registrar.js';
import type { AdapterContext, DiscoveryReport, ToolchainAdapter } from '../types.js';
import { discoverStm32, stm32Doctor } from './doctor.js';
import { runtimeFor } from './runtime.js';
import { STM32_PROGRAMMER_CLI, STM32CUBEIDE_HEADLESS } from './specs.js';
import { registerBuildTool } from './tools/build.js';
import type { Stm32ToolDeps } from './tools/common.js';
import { registerEraseTool } from './tools/erase.js';
import { registerFlashTool } from './tools/flash.js';
import { registerInfoTool } from './tools/info.js';
import { registerListProbesTool } from './tools/list-probes.js';
import { registerResetTool } from './tools/reset.js';

export const stm32Adapter: ToolchainAdapter = {
  id: 'stm32',
  displayName: 'STM32',
  toolPrefixes: ['stm32_'],
  toolSpecs: [STM32_PROGRAMMER_CLI, STM32CUBEIDE_HEADLESS],

  discover(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DiscoveryReport> {
    return discoverStm32(ctx, options ?? {});
  },

  doctor(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DoctorReport> {
    return stm32Doctor(ctx, options ?? {});
  },

  registerTools(reg: ToolRegistrar, ctx: AdapterContext): void {
    const deps: Stm32ToolDeps = { ctx, runtime: runtimeFor(ctx) };
    registerListProbesTool(reg, deps);
    registerInfoTool(reg, deps);
    registerBuildTool(reg, deps);
    registerFlashTool(reg, deps);
    registerEraseTool(reg, deps);
    registerResetTool(reg, deps);
  },
};

export { STM32_PROGRAMMER_CLI, STM32CUBEIDE_HEADLESS } from './specs.js';
