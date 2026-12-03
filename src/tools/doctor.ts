/**
 * Diagnosing the setup.
 *
 * This is the tool people reach for when something does not work, so it is
 * written to answer "why" rather than "what". Discovery keeps a trace of every
 * candidate path it tried, and the doctor prints that trace: "not found" is
 * rarely actionable, but "looked in these six places, and the Homebrew one
 * exists but is not executable" always is.
 */

import fs from 'node:fs/promises';
import { z } from 'zod';
import type { Config } from '../core/config/schema.js';
import type { DoctorCheck, DoctorReport } from '../core/diagnostics.js';
import { check, summarize, timedCheck } from '../core/diagnostics.js';
import type { HostBoard } from '../core/os/host-board.js';
import { detectHostBoard } from '../core/os/host-board.js';
import type { HostFs, ProcessIdentity } from '../core/os/host-fs.js';
import { currentIdentity, realHostFs } from '../core/os/host-fs.js';
import { linuxHostReport } from '../core/os/linux-doctor.js';
import type { OsInfo } from '../core/os/platform.js';
import type { SerialPortEnumerator } from '../core/serial/enumerator.js';
import { ALL_TOOL_SPECS } from '../core/toolchain/candidates.js';
import type { ToolchainLocator } from '../core/toolchain/locator.js';
import type { ToolRegistrar } from '../mcp/registrar.js';

export interface DoctorDeps {
  os: OsInfo;
  config: Config;
  locator: ToolchainLocator;
  enumerator: SerialPortEnumerator;
  version: string;
  /** Replaces the real `/sys`, `/proc` and `/dev` for tests. */
  hostFs?: HostFs;
  identity?: ProcessIdentity;
}

export interface DoctorData {
  server: {
    version: string;
    node: string;
    platform: string;
    arch: string;
    /** Set on a single-board computer, such as a Raspberry Pi running this server. */
    hostBoard?: HostBoard;
  };
  reports: DoctorReport[];
  toolchains: Array<{
    id: string;
    found: boolean;
    path?: string;
    version?: string;
    source?: string;
  }>;
}

export function registerDoctorTools(reg: ToolRegistrar, deps: DoctorDeps): void {
  reg.tool({
    name: 'embedded_doctor',
    title: 'Diagnose the embedded toolchain setup',
    output: z.object({
      server: z.object({
        version: z.string(),
        node: z.string(),
        platform: z.string(),
        arch: z.string(),
        hostBoard: z
          .object({
            model: z.string(),
            family: z.enum(['raspberry-pi', 'other']),
            armv6: z.boolean(),
          })
          .optional(),
      }),
      reports: z.array(
        z.object({
          scope: z.string(),
          status: z.enum(['ok', 'degraded', 'unusable']),
          checks: z.array(
            z.object({
              id: z.string(),
              title: z.string(),
              status: z.enum(['ok', 'warn', 'fail', 'skip']),
              summary: z.string(),
              detail: z.string().optional(),
              remediation: z.array(z.string()).optional(),
              durationMs: z.number().optional(),
            }),
          ),
        }),
      ),
      toolchains: z.array(
        z.object({
          id: z.string(),
          found: z.boolean(),
          path: z.string().optional(),
          version: z.string().optional(),
          source: z.string().optional(),
        }),
      ),
    }),
    description:
      'Checks which embedded toolchains this server can find, whether serial ports can be listed, ' +
      'and whether the configured project directories are usable. Every problem it reports comes ' +
      'with the steps to fix it. Run this first whenever something does not work.',
    input: z.object({
      refresh: z
        .boolean()
        .optional()
        .describe(
          'Re-probe toolchains and connected ports instead of using recent cached results.',
        ),
    }),
    summarize: (data: DoctorData) => renderDoctor(data),
    handler: async (args, ctx): Promise<DoctorData> =>
      runDoctor(deps, args.refresh ?? false, ctx.signal),
  });
}

export async function runDoctor(
  deps: DoctorDeps,
  refresh: boolean,
  signal?: AbortSignal,
): Promise<DoctorData> {
  const [coreReport, toolchainResult] = await Promise.all([
    coreChecks(deps, refresh, signal),
    toolchainChecks(deps, refresh),
  ]);

  const hostFs = deps.hostFs ?? realHostFs;
  const hostBoard = await detectHostBoard(deps.os, hostFs);
  const reports = [coreReport, toolchainResult.report];
  if (deps.os.platform === 'linux') {
    reports.push(await linuxReport(deps, hostFs, hostBoard, toolchainResult.summary, signal));
  }

  return {
    server: {
      version: deps.version,
      node: process.version,
      platform: deps.os.platform,
      arch: deps.os.arch,
      ...(hostBoard ? { hostBoard } : {}),
    },
    reports,
    toolchains: toolchainResult.summary,
  };
}

async function linuxReport(
  deps: DoctorDeps,
  hostFs: HostFs,
  board: HostBoard | undefined,
  tools: DoctorData['toolchains'],
  signal?: AbortSignal,
): Promise<DoctorReport> {
  const ports = await deps.enumerator.list({
    includeAll: true,
    ...(signal ? { signal } : {}),
  });
  return linuxHostReport({
    os: deps.os,
    fs: hostFs,
    identity: deps.identity ?? currentIdentity(deps.os),
    board,
    ports: ports.map((p) => p.path),
    devices: await deps.enumerator.usbDevices(signal ? { signal } : {}),
    programs: [process.execPath, ...tools.map((t) => t.path)],
  });
}

async function coreChecks(
  deps: DoctorDeps,
  refresh: boolean,
  signal?: AbortSignal,
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  checks.push(
    await timedCheck('node-version', 'Node.js version', async () => {
      const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
      return major >= 22
        ? { status: 'ok', summary: `Node ${process.versions.node}` }
        : {
            status: 'fail',
            summary: `Node ${process.versions.node} is too old; this server needs Node 22 or newer.`,
            remediation: ['Install Node 22 LTS or newer and restart the MCP host.'],
          };
    }),
  );

  checks.push(
    await timedCheck('serial-backend', 'Serial port backend', async () => {
      const status = await deps.enumerator.backendStatus();
      if (status.native === 'available') {
        return { status: 'ok', summary: 'The native serial backend loaded.' };
      }
      return {
        status: 'warn',
        summary:
          'The native serial backend could not be loaded; OS port probing is used as a fallback, but serial monitor I/O and DTR/RTS control are unavailable.',
        detail: status.detail,
        remediation: [
          'Reinstall the server so the platform binary for serialport is fetched.',
          'If npm installed the wrong platform build, check for an `os=` or `cpu=` setting in ~/.npmrc.',
        ],
      };
    }),
  );

  checks.push(
    await timedCheck('project-roots', 'Project directories', async () => {
      const roots = deps.config.projectRoots;
      if (roots.length === 0) {
        return {
          status: 'warn',
          summary:
            'No project directories are configured, so build and flash tools are unavailable.',
          remediation: [
            'Set EMBEDDED_MCP_PROJECT_ROOTS, or pass --allowed-root, to the folder holding your sketches.',
          ],
        };
      }
      const problems: string[] = [];
      for (const root of roots) {
        try {
          await fs.access(root);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          problems.push(
            `${root} (${code === 'EPERM' || code === 'EACCES' ? 'permission denied' : 'not found'})`,
          );
        }
      }
      if (problems.length === 0) {
        return { status: 'ok', summary: `${roots.length} project director(ies) readable.` };
      }
      return {
        status: 'fail',
        summary: `Cannot read: ${problems.join(', ')}`,
        remediation: macosPermissionAdvice(deps.os),
      };
    }),
  );

  checks.push(
    await timedCheck('ports', 'Connected boards', async () => {
      const ports = await deps.enumerator.list({
        refresh,
        ...(signal ? { signal } : {}),
      });
      if (ports.length > 0) {
        const probeIssue = deps.enumerator.probeIssue();
        return {
          status: probeIssue ? 'warn' : 'ok',
          summary: `${ports.length} likely board(s): ${ports
            .map((p) => `${p.path} (${p.chip ?? 'unknown chip'})`)
            .join(
              ', ',
            )}${probeIssue ? '; OS USB probing is unavailable, so other boards may be missing.' : ''}`,
          ...(probeIssue ? { detail: probeIssue } : {}),
        };
      }

      // "No board connected" is the wrong answer when a board is plugged in but
      // has no driver, and it is the answer that sends people looking at the
      // cable instead of Device Manager. Ask the operating system what USB
      // hardware it can see before concluding there is none.
      // `list({ refresh })` already populated or refreshed the probe cache when
      // native returned nothing, so reusing it avoids a second PowerShell PnP run.
      const unattached = await deps.enumerator.devicesWithoutPorts(signal ? { signal } : {});
      if (unattached.length > 0) {
        const first = unattached[0];
        return {
          status: 'fail',
          summary:
            unattached.length === 1
              ? `${first?.description} is connected but has no serial port. ${first?.reason}`
              : `${unattached.length} devices are connected but have no serial port.`,
          detail: unattached
            .map((d) => `${d.description}: ${d.reason}${d.driver.url ? ` (${d.driver.url})` : ''}`)
            .join('\n'),
          remediation: unattached.flatMap((d) => d.remediation),
        };
      }

      const probeIssue = deps.enumerator.probeIssue();
      if (probeIssue) {
        return {
          status: 'warn',
          summary: 'The OS USB probe is unavailable, so connected boards may be missing.',
          detail: probeIssue,
          remediation: ['Retry with refresh: true after checking OS device permissions.'],
        };
      }

      return {
        status: 'warn',
        summary: 'No development board is currently connected.',
        remediation: [
          'Connect the board over USB with a data-capable cable (charge-only cables carry no data).',
          noBoardAdvice(deps.os),
        ],
      };
    }),
  );

  return { scope: 'core', status: summarize(checks), checks };
}

async function toolchainChecks(
  deps: DoctorDeps,
  refresh: boolean,
): Promise<{ report: DoctorReport; summary: DoctorData['toolchains'] }> {
  const checks: DoctorCheck[] = [];
  const summaryRows: DoctorData['toolchains'] = [];

  for (const spec of ALL_TOOL_SPECS) {
    const started = Date.now();
    const trace = await deps.locator.explain(spec, { refresh });
    const found = trace.found;

    summaryRows.push({
      id: spec.id,
      found: found !== undefined,
      path: found?.path,
      version: found?.version,
      source: found?.source,
    });

    if (found) {
      checks.push(
        check(
          `tool-${spec.id}`,
          spec.id,
          'ok',
          `${found.version ?? 'version unknown'} at ${found.path}`,
          {
            detail: `Found via ${found.source}.`,
            durationMs: Date.now() - started,
          },
        ),
      );
      continue;
    }

    // A path that exists but failed is far more useful to report than the
    // dozens that simply were not there.
    const nearMisses = trace.attempts.filter((a) => a.outcome !== 'missing');
    checks.push(
      check(`tool-${spec.id}`, spec.id, 'warn', 'Not found.', {
        detail: [
          `Looked in ${trace.attempts.length} location(s).`,
          ...nearMisses.map((a) => `${a.path}: ${a.outcome}${a.detail ? ` (${a.detail})` : ''}`),
        ].join('\n'),
        remediation: installAdvice(spec.id, deps.os),
        durationMs: Date.now() - started,
      }),
    );
  }

  // Missing toolchains are expected: nobody installs all of them.
  const status = checks.every((c) => c.status === 'ok') ? 'ok' : 'degraded';
  return { report: { scope: 'toolchains', status, checks }, summary: summaryRows };
}

function noBoardAdvice(os: OsInfo): string {
  switch (os.platform) {
    case 'win32':
      return 'If the board is connected, check Device Manager for a device with a warning icon: that means a missing USB-to-serial driver.';
    case 'darwin':
      return 'If the board is connected, check that macOS has not blocked the accessory under Privacy and Security.';
    default:
      return 'If the board is connected, run `dmesg | tail -n 30` straight after plugging it in: the kernel says what it found. The checks under `linux` below cover the usual causes.';
  }
}

function installAdvice(id: string, os: OsInfo): string[] {
  const win = os.platform === 'win32';
  const linux = os.platform === 'linux';
  switch (id) {
    case 'arduino-cli':
      return [
        win
          ? 'Install it with: winget install ArduinoSA.CLI'
          : linux
            ? 'Install it from https://arduino.github.io/arduino-cli/latest/installation/ (Arch and Nix also package it).'
            : 'Install it with: brew install arduino-cli',
        'Installing the Arduino IDE 2.x also provides it; this server finds the bundled copy.',
        'If it is installed somewhere unusual, set ARDUINO_CLI_PATH to its full path.',
      ];
    case 'esptool':
      return [
        'Installed automatically with ESP-IDF, or standalone with: pip install esptool',
        'The Arduino ESP32 core also bundles a copy.',
      ];
    case 'openocd':
      return [
        win
          ? 'Install the xPack build of OpenOCD.'
          : linux
            ? 'Install it with your package manager, for example: sudo apt install openocd'
            : 'Install it with: brew install open-ocd',
        'STM32CubeIDE also bundles a copy.',
      ];
    default:
      return [`Install ${id} and make sure it is on PATH.`];
  }
}

function macosPermissionAdvice(os: OsInfo): string[] {
  if (os.platform !== 'darwin') {
    return ['Check that the path exists and this user can read it.'];
  }
  return [
    'macOS blocks access to Desktop, Documents and Downloads until the app is granted permission.',
    'Grant the MCP host access under System Settings, Privacy and Security, Files and Folders.',
    'Alternatively, move the project to a folder outside those three, such as ~/Projects.',
  ];
}

/** Renders the report as the short text block the model reads out. */
export function renderDoctor(data: DoctorData): string {
  const host = data.server.hostBoard ? ` (${data.server.hostBoard.model})` : '';
  const lines: string[] = [
    `embedded-mcp ${data.server.version} on ${data.server.platform}/${data.server.arch}${host}, Node ${data.server.node}`,
  ];

  for (const report of data.reports) {
    lines.push('', `${report.scope}: ${report.status}`);
    for (const c of report.checks) {
      lines.push(`  [${symbolFor(c.status)}] ${c.title}: ${c.summary}`);
      for (const step of c.remediation ?? []) lines.push(`      -> ${step}`);
    }
  }
  return lines.join('\n');
}

function symbolFor(status: DoctorCheck['status']): string {
  switch (status) {
    case 'ok':
      return 'ok';
    case 'warn':
      return '!!';
    case 'fail':
      return 'XX';
    default:
      return '--';
  }
}
