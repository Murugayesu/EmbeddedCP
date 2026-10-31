/**
 * The ESP-IDF toolchain adapter.
 *
 * Builds ESP-IDF projects with `idf.py` and drives ESP chips with esptool. Seven
 * tools, kept few because some clients cap the total tool count across every
 * server a user has installed:
 *
 *   esp_build             none   idf.py build -> diagnostics, sizes, memory, images
 *   esp_set_target        local  idf.py set-target (replaces sdkconfig)
 *   esp_flash             normal write a built project, or raw images (+confirm)
 *   esp_chip_info         none   chip, revision, MAC, flash size (resets the chip)
 *   esp_erase_flash       high   erase the whole flash
 *   esp_decode_backtrace  none   panic text + ELF -> function, file and line
 *   esp_doctor            none   why any of the above does not work
 *
 * The ESP8266 is a device-only citizen: esptool drives it, ESP-IDF cannot build
 * for it, so esp_build and esp_set_target send the caller to arduino_compile or
 * pio_build.
 *
 * Serial monitoring is the core `serial_*` tools' job. eFuse burning, secure
 * boot and flash encryption are never exposed.
 *
 * The ESP-IDF environment is captured without a shell (see `env.ts`), because
 * a GUI-launched MCP host never sees the variables an ESP-IDF terminal sets.
 */

import type { DoctorReport } from '../../core/diagnostics.js';
import { ESPTOOL } from '../../core/toolchain/candidates.js';
import type { ToolRegistrar } from '../../mcp/registrar.js';
import type { AdapterContext, DiscoveryReport, ToolchainAdapter } from '../types.js';
import { espidfDoctor } from './doctor.js';
import { realIdfFs } from './files.js';
import { IdfRuntime } from './runtime.js';
import { IDF_PYTHON } from './specs.js';
import { registerBuildTool } from './tools/build.js';
import { registerChipInfoTool } from './tools/chip-info.js';
import { registerDecodeBacktraceTool } from './tools/decode-backtrace.js';
import type { EspToolDeps } from './tools/deps.js';
import { registerEspDoctorTool } from './tools/doctor.js';
import { registerEraseTool } from './tools/erase.js';
import { registerFlashTool } from './tools/flash.js';
import { registerSetTargetTool } from './tools/set-target.js';

export const espidfAdapter: ToolchainAdapter = {
  id: 'espidf',
  displayName: 'ESP-IDF',
  toolPrefixes: ['esp_'],
  toolSpecs: [ESPTOOL, IDF_PYTHON],

  async discover(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DiscoveryReport> {
    const runtime = new IdfRuntime(ctx);
    const notes: string[] = [];
    const tools: DiscoveryReport['tools'] = {};
    const missing: string[] = [];
    try {
      const probe = await runtime.probe(options ?? {});
      if (probe.install) {
        notes.push(
          `ESP-IDF ${probe.install.version ?? probe.install.name} at ${probe.install.idfPath}.`,
        );
      }
      if (probe.python) tools[IDF_PYTHON.id] = probe.python;
      else missing.push(IDF_PYTHON.id);
      if (probe.problem) notes.push(probe.problem.message);
      const esptool = await ctx.locator.locate(ESPTOOL, options ?? {});
      if (esptool) tools[ESPTOOL.id] = esptool;
      else missing.push(ESPTOOL.id);

      const report: DiscoveryReport = { adapter: 'espidf', tools, missing, notes };
      // Only what was captured: the host environment may hold secrets and is
      // not this adapter's to report.
      if (probe.env) {
        report.env = { ...probe.env.vars, PATH: probe.env.pathEntries.join(ctx.os.delimiter) };
      }
      return report;
    } catch (err) {
      // discover() must never throw: a broken toolchain is a result.
      notes.push(`Discovery failed: ${err instanceof Error ? err.message : String(err)}`);
      return { adapter: 'espidf', tools, missing: [IDF_PYTHON.id, ESPTOOL.id], notes };
    }
  },

  doctor(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DoctorReport> {
    return espidfDoctor(ctx, new IdfRuntime(ctx), realIdfFs, options ?? {});
  },

  registerTools(reg: ToolRegistrar, ctx: AdapterContext): void {
    // One runtime per registration, so the installation, its Python and the
    // captured environment are probed once and shared by every tool.
    registerEspTools(reg, { ctx, runtime: new IdfRuntime(ctx), files: realIdfFs });
  },
};

/** Separate from `registerTools` so tests can hand in an in-memory filesystem. */
export function registerEspTools(reg: ToolRegistrar, deps: EspToolDeps): void {
  registerBuildTool(reg, deps);
  registerSetTargetTool(reg, deps);
  registerFlashTool(reg, deps);
  registerChipInfoTool(reg, deps);
  registerEraseTool(reg, deps);
  registerDecodeBacktraceTool(reg, deps);
  registerEspDoctorTool(reg, deps);
}

export { buildChildEnv, parsePowerShellActivation } from './env.js';
export type { IdfFs } from './files.js';
export { IdfRuntime } from './runtime.js';
