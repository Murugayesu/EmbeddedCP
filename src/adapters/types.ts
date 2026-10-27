/**
 * The adapter contract.
 *
 * A toolchain adapter wraps one family of command-line tools. It is handed
 * everything it needs through `AdapterContext` rather than reaching for globals,
 * which is what lets an adapter be tested against recorded tool output on a
 * machine where that toolchain is not installed.
 *
 * Adapters never import the MCP SDK. They register through `ToolRegistrar` and
 * receive our own `ToolContext`, so the SDK stays confined to `src/mcp/`.
 */

import type { Config } from '../core/config/schema.js';
import type { DoctorReport } from '../core/diagnostics.js';
import type { Logger } from '../core/logging.js';
import type { OsInfo } from '../core/os/platform.js';
import type { PortCoordinator } from '../core/ports/types.js';
import type { ProcessRunner } from '../core/process/runner.js';
import type { SerialPortEnumerator } from '../core/serial/enumerator.js';
import type { SerialSessionManager } from '../core/serial/types.js';
import type { LocatedTool, ToolchainLocator, ToolSpec } from '../core/toolchain/locator.js';
import type { ToolRegistrar } from '../mcp/registrar.js';

export type AdapterId = 'arduino' | 'espidf' | 'stm32';

export interface AdapterContext {
  os: OsInfo;
  config: Config;
  logger: Logger;
  runner: ProcessRunner;
  locator: ToolchainLocator;
  enumerator: SerialPortEnumerator;
  serial: SerialSessionManager;
  ports: PortCoordinator;
  cacheDir: string;
}

export interface DiscoveryReport {
  adapter: AdapterId;
  /** Keyed by tool id; a missing entry means the tool was not found. */
  tools: Record<string, LocatedTool | undefined>;
  /** Tool ids this adapter needs but could not find. */
  missing: string[];
  /** Captured environment, for toolchains that need one (ESP-IDF). */
  env?: Record<string, string>;
  notes: string[];
}

export interface ToolchainAdapter {
  readonly id: AdapterId;
  readonly displayName: string;
  /** Tool-name prefixes this adapter may claim. Enforced at registration. */
  readonly toolPrefixes: readonly string[];
  /** The binaries this adapter looks for, so the core doctor can list them. */
  readonly toolSpecs: readonly ToolSpec[];
  /** Must never throw; a missing toolchain is a result, not an error. */
  discover(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DiscoveryReport>;
  doctor(ctx: AdapterContext, options?: { refresh?: boolean }): Promise<DoctorReport>;
  registerTools(reg: ToolRegistrar, ctx: AdapterContext): void;
  /** Stops any long-lived helper process this adapter started. */
  shutdown?(): Promise<void>;
}

/**
 * A structured compiler or linker message.
 *
 * Adapters parse their toolchain's output into this so the model gets a file
 * and a line rather than a wall of text it has to re-read.
 */
export interface Diagnostic {
  severity: 'error' | 'warning' | 'note';
  message: string;
  file?: string;
  line?: number;
  column?: number;
  /** Include chains and template instantiation traces. */
  context?: Array<{ file: string; line?: number; message: string }>;
  /** A structured error code when the adapter recognises the message. */
  code?: string;
}
