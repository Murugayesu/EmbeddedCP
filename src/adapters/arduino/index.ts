/**
 * The Arduino toolchain adapter.
 *
 * Wraps arduino-cli: discovering boards and cores, compiling a sketch into
 * structured diagnostics, and uploading firmware. Everything it runs goes
 * through the injected `ProcessRunner` as an argument vector, and every path it
 * accepts is checked against the configured project roots first.
 *
 * The whole surface is exported as one `ToolchainAdapter` so the server can
 * register it without knowing anything about Arduino.
 */

import type { DoctorReport } from '../../core/diagnostics.js';
import { ARDUINO_CLI } from '../../core/toolchain/candidates.js';
import type { ToolRegistrar } from '../../mcp/registrar.js';
import type { AdapterContext, DiscoveryReport, ToolchainAdapter } from '../types.js';
import { BuildLedger } from './build-guard.js';
import { arduinoDoctor } from './doctor.js';
import { ArduinoRuntime, discoverArduino } from './locate.js';
import { registerBoardTools } from './tools/boards.js';
import { registerChipInfoTool } from './tools/chip-info.js';
import { registerCompileTool } from './tools/compile.js';
import { registerCoreTools } from './tools/cores.js';
import type { ArduinoToolDeps } from './tools/deps.js';
import { registerArduinoDoctorTool } from './tools/doctor.js';
import { registerIdeTools } from './tools/ide.js';
import { registerLibraryTools } from './tools/libraries.js';
import { registerResolveLibrariesTool } from './tools/resolve-libraries.js';
import { registerUploadTool } from './tools/upload.js';

export const arduinoAdapter: ToolchainAdapter = {
  id: 'arduino',
  displayName: 'Arduino',
  toolPrefixes: ['arduino_'],
  toolSpecs: [ARDUINO_CLI],

  discover(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DiscoveryReport> {
    return discoverArduino(ctx, options ?? {});
  },

  doctor(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DoctorReport> {
    return arduinoDoctor(ctx, options ?? {});
  },

  registerTools(reg: ToolRegistrar, ctx: AdapterContext): void {
    // One runtime per registration, so the located binary and the sketchbook
    // paths are probed once and shared by every tool below.
    const deps: ArduinoToolDeps = {
      ctx,
      runtime: new ArduinoRuntime(ctx),
      // The default filesystems on Windows and macOS ignore case, so `Blink`
      // and `blink` are one sketch there.
      builds: new BuildLedger(ctx.os.platform !== 'linux'),
    };

    registerBoardTools(reg, deps);
    registerCoreTools(reg, deps);
    registerLibraryTools(reg, deps);
    registerResolveLibrariesTool(reg, deps);
    registerCompileTool(reg, deps);
    registerUploadTool(reg, deps);
    registerChipInfoTool(reg, deps);
    registerArduinoDoctorTool(reg, deps);
    registerIdeTools(reg, deps);
  },
};

export { ArduinoRuntime } from './locate.js';
export { parseCompileEnvelope } from './parse.js';
export { resolveInsideRoots } from './paths.js';
