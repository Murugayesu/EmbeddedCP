/**
 * Assembling the server.
 *
 * `serveStdio` calls the factory once per connection, so anything holding state
 * that should outlive a connection is built once in `createContext` and passed
 * in. Serial sessions in particular must not be torn down and rebuilt: a
 * monitor is expected to keep buffering while the model does something else.
 */

import { McpServer } from '@modelcontextprotocol/server';
import { enabledAdapters } from './adapters/registry.js';
import type { AdapterContext, ToolchainAdapter } from './adapters/types.js';
import type { Config } from './core/config/schema.js';
import { DashboardServer } from './core/dashboard/server.js';
import type { Logger } from './core/logging.js';
import type { OsInfo } from './core/os/platform.js';
import { PortCoordinator } from './core/ports/coordinator.js';
import { PortLockFiles } from './core/ports/lockfile.js';
import type { LongLivedRunner, ProcessRunner } from './core/process/runner.js';
import { RealProcessRunner } from './core/process/runner.js';
import { CliMonitorBackend } from './core/serial/backends/cli-monitor.js';
import { NativeSerialBackend } from './core/serial/backends/native.js';
import { SerialPortEnumerator, type SimulatedPortInfo } from './core/serial/enumerator.js';
import { SerialSessionManager } from './core/serial/manager.js';
import { TelemetryHub, TelemetryRecorders } from './core/telemetry/index.js';
import { ARDUINO_CLI } from './core/toolchain/candidates.js';
import { ToolchainLocator } from './core/toolchain/locator.js';
import { createRegistrar } from './mcp/registrar.js';
import { registerBoardTools } from './tools/boards.js';
import { captureWith, registerDashboardTools } from './tools/dashboard.js';
import { registerDoctorTools } from './tools/doctor.js';
import { registerPortTools } from './tools/ports.js';
import { registerSerialTools } from './tools/serial.js';
import { registerTelemetryTools } from './tools/telemetry.js';

export const SERVER_NAME = 'embedded-mcp';

export interface ServerDeps {
  os: OsInfo;
  config: Config;
  logger: Logger;
  version: string;
  runner?: ProcessRunner & LongLivedRunner;
}

export interface ServerContext {
  os: OsInfo;
  config: Config;
  logger: Logger;
  version: string;
  runner: ProcessRunner & LongLivedRunner;
  locator: ToolchainLocator;
  enumerator: SerialPortEnumerator;
  sessions: SerialSessionManager;
  /** One hub for the process: it taps sessions, so it must share their lifetime. */
  telemetry: TelemetryHub;
  /** Owns every recording, so shutdown can finish them. */
  recorders: TelemetryRecorders;
  ports: PortCoordinator;
  nativeSerial: NativeSerialBackend;
  dashboard: DashboardServer;
  adapters: readonly ToolchainAdapter[];
  adapterContext: AdapterContext;
  shutdown(): Promise<void>;
}

function parseEvalPorts(env: NodeJS.ProcessEnv): SimulatedPortInfo[] | undefined {
  const raw = env.EMBEDDED_MCP_EVAL_PORTS;
  if (raw === undefined) return undefined;
  if (env.EMBEDDED_MCP_EVAL_MODE !== '1') {
    throw new Error('EMBEDDED_MCP_EVAL_PORTS requires EMBEDDED_MCP_EVAL_MODE=1.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('EMBEDDED_MCP_EVAL_PORTS must be a JSON array.');
  }
  if (!Array.isArray(parsed) || parsed.length > 16) {
    throw new Error('EMBEDDED_MCP_EVAL_PORTS must contain at most 16 ports.');
  }
  const paths = new Set<string>();
  return parsed.map((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each simulated port must be an object.');
    }
    const port = item as Record<string, unknown>;
    if (typeof port.path !== 'string' || !/^COM[1-9]\d*$/i.test(port.path)) {
      throw new Error('Each simulated port needs a COM path.');
    }
    if (paths.has(port.path.toLowerCase())) {
      throw new Error('Simulated port paths must be unique.');
    }
    paths.add(port.path.toLowerCase());
    if (typeof port.vendorId !== 'string' || !/^(?:0x)?[0-9a-f]{4}$/i.test(port.vendorId)) {
      throw new Error('Each simulated port needs a four-digit USB vendor ID.');
    }
    if (
      port.productId !== undefined &&
      (typeof port.productId !== 'string' || !/^(?:0x)?[0-9a-f]{4}$/i.test(port.productId))
    ) {
      throw new Error('Simulated USB product IDs must be four hex digits.');
    }
    if (
      port.description !== undefined &&
      (typeof port.description !== 'string' || port.description.length > 120)
    ) {
      throw new Error('Simulated port descriptions must be short strings.');
    }
    if (
      port.serialNumber !== undefined &&
      (typeof port.serialNumber !== 'string' || port.serialNumber.length > 120)
    ) {
      throw new Error('Simulated port serial numbers must be short strings.');
    }
    return {
      path: port.path,
      vendorId: port.vendorId,
      ...(typeof port.productId === 'string' ? { productId: port.productId } : {}),
      ...(typeof port.description === 'string' ? { description: port.description } : {}),
      ...(typeof port.serialNumber === 'string' ? { serialNumber: port.serialNumber } : {}),
    };
  });
}

/** Builds the pieces that outlive a single connection. */
export function createContext(deps: ServerDeps): ServerContext {
  const runner = deps.runner ?? new RealProcessRunner();
  const locator = new ToolchainLocator({
    os: deps.os,
    runner,
    logger: deps.logger,
    overrides: deps.config.toolPaths,
  });
  const simulatedPorts = parseEvalPorts(deps.os.env);
  const enumerator = new SerialPortEnumerator(deps.logger, {
    os: deps.os,
    runner,
    ...(simulatedPorts ? { simulatedPorts } : {}),
  });

  const nativeSerial = new NativeSerialBackend(deps.logger);
  // The fallback needs arduino-cli, which many users of the other toolchains
  // will not have. It is registered anyway and reports its own unavailability,
  // so the doctor can say why rather than the session failing mysteriously.
  const cliMonitor = new CliMonitorBackend({
    runner,
    resolveArduinoCli: async () => (await locator.locate(ARDUINO_CLI))?.path,
    logger: deps.logger,
    env: deps.os.env,
  });

  const sessions = new SerialSessionManager({
    config: deps.config,
    logger: deps.logger,
    os: deps.os,
    backends: [nativeSerial, cliMonitor],
    autoSweep: true,
  });
  const telemetry = new TelemetryHub({ sessions, logger: deps.logger });
  const recorders = new TelemetryRecorders({
    telemetry,
    sessions,
    roots: deps.config.projectRoots,
    logger: deps.logger,
  });

  const locks = new PortLockFiles({ os: deps.os, logger: deps.logger, dir: deps.config.lockDir });
  const ports = new PortCoordinator({
    logger: deps.logger,
    os: deps.os,
    sessions,
    locks,
  });

  const dashboard = new DashboardServer({ source: telemetry, logger: deps.logger });

  const adapters = enabledAdapters(deps.config);
  const adapterContext: AdapterContext = {
    os: deps.os,
    config: deps.config,
    logger: deps.logger,
    runner,
    locator,
    enumerator,
    serial: sessions,
    ports,
    cacheDir: deps.config.cacheDir ?? '',
  };

  return {
    os: deps.os,
    config: deps.config,
    logger: deps.logger,
    version: deps.version,
    runner,
    locator,
    enumerator,
    sessions,
    telemetry,
    recorders,
    ports,
    nativeSerial,
    dashboard,
    adapters,
    adapterContext,
    /**
     * Ordered so nothing is left holding a port: sessions close first, then any
     * lease and lock they were covered by is released. The dashboard goes before
     * either, so a page sees a clean end rather than its session vanishing.
     */
    async shutdown() {
      await dashboard.stop().catch(() => undefined);
      for (const adapter of adapters) {
        await adapter.shutdown?.().catch(() => undefined);
      }
      await sessions.closeAll().catch(() => undefined);
      // After the sessions close, so each recording has seen its end; before the ports go.
      await recorders.finishAll().catch(() => undefined);
      await ports.releaseAll().catch(() => undefined);
    },
  };
}

/**
 * Resolves arduino-cli for the monitor fallback.
 *
 * Done lazily and only once: discovery is cached, and a user without
 * arduino-cli should pay nothing for a fallback they will never reach.
 */
export async function attachCliMonitorFallback(ctx: ServerContext): Promise<void> {
  if (ctx.config.serial.backend === 'native') return;
  const found = await ctx.locator.locate(ARDUINO_CLI);
  if (found) ctx.logger.debug('serial fallback available', { path: found.path });
}

export function createServer(ctx: ServerContext): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: ctx.version },
    {
      instructions:
        'Tools for embedded development: discovering boards, building firmware, flashing it and ' +
        'reading serial output. Call board_find to learn how to build and flash a given board. Run ' +
        'embedded_doctor first when anything fails; it reports which ' +
        'toolchains are installed and how to fix what is missing. Tools that write to a device are ' +
        'marked destructive and accept dryRun to preview the exact command before running it. ' +
        'Every result carries both a short text summary and a structured payload, so the text ' +
        'alone is enough when structured output is unavailable. Serial monitoring is polled, not ' +
        'streamed: open a session, then read from the cursor the previous read returned. To show ' +
        'the user a live chart of a session, call telemetry_dashboard and give them its URL. Call ' +
        'port_list before any device action and pass the port or probe you mean: never assume which ' +
        'board is attached, because tools that reach a device refuse to choose one for you.',
    },
  );

  const reg = createRegistrar({ server, config: ctx.config, logger: ctx.logger });

  registerDoctorTools(reg, {
    os: ctx.os,
    config: ctx.config,
    locator: ctx.locator,
    enumerator: ctx.enumerator,
    version: ctx.version,
  });
  registerPortTools(reg, { enumerator: ctx.enumerator });
  registerBoardTools(reg, { os: ctx.os });
  registerSerialTools(reg, {
    sessions: ctx.sessions,
    config: ctx.config,
    telemetry: ctx.telemetry,
    recorders: ctx.recorders,
    enumerator: ctx.enumerator,
  });
  registerTelemetryTools(reg, {
    telemetry: ctx.telemetry,
    config: ctx.config,
    sessions: ctx.sessions,
    recorders: ctx.recorders,
  });
  registerDashboardTools(reg, {
    dashboard: ctx.dashboard,
    os: ctx.os,
    runner: ctx.runner,
    locate: (spec) => ctx.locator.locate(spec),
    ensureCapture: captureWith(ctx.telemetry),
  });

  for (const adapter of ctx.adapters) {
    // Each adapter gets a registrar locked to its own namespace, so a bug in one
    // cannot shadow another's tool name.
    const adapterReg = createRegistrar({
      server,
      config: ctx.config,
      logger: ctx.logger,
      allowedPrefixes: adapter.toolPrefixes,
    });
    adapter.registerTools(adapterReg, ctx.adapterContext);
    ctx.logger.debug('adapter registered', {
      adapter: adapter.id,
      tools: adapterReg.registered().length,
    });
  }

  ctx.logger.debug('tools registered', { count: reg.registered().length, names: reg.registered() });
  return server;
}
