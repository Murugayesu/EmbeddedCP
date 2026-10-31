/**
 * Why the Arduino tools will or will not work on this machine.
 *
 * Ordered the way a failure cascades: without the CLI nothing else can be
 * checked, without a core nothing can be built, without an allowed root nothing
 * can be read. Each check that fails carries the command that fixes it, because
 * "arduino-cli not found" on its own has never helped anyone.
 */

import fs from 'node:fs/promises';
import type { DoctorCheck, DoctorReport } from '../../core/diagnostics.js';
import { check, summarize, timedCheck } from '../../core/diagnostics.js';
import { ARDUINO_CLI } from '../../core/toolchain/candidates.js';
import type { AdapterContext } from '../types.js';
import { ArduinoRuntime, arduinoCliInstallStep } from './locate.js';

/** Below this the global --json flag does not exist and no parser here works. */
const MINIMUM_MAJOR = 1;

export async function arduinoDoctor(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DoctorReport> {
  const runtime = new ArduinoRuntime(ctx);
  const install = await runtime.install(options);
  const checks: DoctorCheck[] = [];

  if (!install) {
    const trace = await ctx.locator.explain(ARDUINO_CLI, { refresh: options.refresh ?? false });
    // The paths that exist but are unusable are the actionable ones; the dozens
    // that simply are not there only pad the output.
    const nearMisses = trace.attempts.filter((a) => a.outcome !== 'missing');
    checks.push(
      check('arduino-cli', 'arduino-cli', 'fail', 'Not found, so no Arduino tool can run.', {
        detail: [
          `Looked in ${trace.attempts.length} location(s).`,
          ...nearMisses.map((a) => `${a.path}: ${a.outcome}${a.detail ? ` (${a.detail})` : ''}`),
        ].join('\n'),
        remediation: [
          arduinoCliInstallStep(ctx.os),
          'Installing the Arduino IDE 2.x also provides it; this server finds the bundled copy.',
          'Or set ARDUINO_CLI_PATH to its full path and restart the MCP host.',
        ],
      }),
    );
    return { scope: 'arduino', status: summarize(checks), checks };
  }

  const version = install.tool.version;
  checks.push(
    check(
      'arduino-cli',
      'arduino-cli',
      versionStatus(version),
      versionSummary(version, install.tool.path),
      {
        detail: `Found via ${install.tool.source}.`,
        ...(versionStatus(version) === 'ok'
          ? {}
          : {
              remediation: [
                ctx.os.platform === 'darwin'
                  ? 'Upgrade with: brew upgrade arduino-cli, or reinstall from arduino.cc.'
                  : arduinoCliInstallStep(ctx.os),
                'This adapter needs the global --json flag, which arrived in 1.0.',
              ],
            }),
      },
    ),
  );

  checks.push(
    await timedCheck('arduino-config', 'arduino-cli configuration', async () => {
      if (install.configError) {
        return {
          status: 'warn',
          summary: 'The arduino-cli configuration could not be read.',
          detail: install.configError,
          remediation: [
            'Run `arduino-cli config dump` in a terminal to see the underlying error.',
            'A corrupt arduino-cli.yaml can be regenerated with `arduino-cli config init --overwrite`.',
          ],
        };
      }
      const sketchbook = install.directories.user;
      if (!sketchbook) {
        return { status: 'warn', summary: 'arduino-cli reported no sketchbook directory.' };
      }
      try {
        await fs.access(sketchbook);
        return { status: 'ok', summary: `Sketchbook at ${sketchbook}` };
      } catch {
        return {
          status: 'warn',
          summary: `The sketchbook ${sketchbook} cannot be read.`,
          remediation: [
            'Create the folder, or point directories.user at an existing one in arduino-cli.yaml.',
            ctx.os.platform === 'darwin'
              ? 'macOS withholds access to Documents until the MCP host is granted it under Privacy and Security.'
              : 'Check that this user can read the folder.',
          ],
        };
      }
    }),
  );

  checks.push(
    await timedCheck('arduino-cores', 'Installed cores', async () => {
      const cores = await install.cli.coreList({}, { timeoutMs: 30_000 });
      if (cores.length === 0) {
        return {
          status: 'warn',
          summary: 'No cores are installed, so no board can be compiled for.',
          remediation: [
            'Install the AVR core for Uno and Nano with arduino_install_core, core: "arduino:avr".',
            'Install the ESP32 core with arduino_install_core, core: "esp32:esp32".',
          ],
        };
      }
      return {
        status: 'ok',
        summary: cores.map((c) => `${c.id} ${c.installedVersion ?? '?'}`).join(', '),
      };
    }),
  );

  checks.push(
    check(
      'arduino-roots',
      'Allowed project directories',
      ctx.config.projectRoots.length === 0 ? 'fail' : 'ok',
      ctx.config.projectRoots.length === 0
        ? 'None configured, so no sketch may be compiled or uploaded.'
        : `${ctx.config.projectRoots.length} configured: ${ctx.config.projectRoots.join(', ')}`,
      ctx.config.projectRoots.length === 0
        ? {
            remediation: [
              'Set EMBEDDED_MCP_PROJECT_ROOTS to the folder holding your sketches, then restart the MCP host.',
              install.directories.user
                ? `The arduino-cli sketchbook is ${install.directories.user}, which is usually the right value.`
                : 'The Arduino IDE defaults to ~/Documents/Arduino.',
            ],
          }
        : {},
    ),
  );

  checks.push(
    await timedCheck('arduino-boards', 'Connected boards', async () => {
      const ports = await install.cli.boardList({}, { timeoutMs: 30_000 });
      const identified = ports.filter((p) => p.matchingBoards.length > 0);
      if (identified.length > 0) {
        return {
          status: 'ok',
          summary: identified
            .map((p) => `${p.address} (${p.matchingBoards[0]?.fqbn ?? 'unknown FQBN'})`)
            .join(', '),
        };
      }
      // Nothing plugged in is the normal state of a development machine, so this
      // warns rather than failing.
      return {
        status: 'warn',
        summary: 'No board is connected.',
        detail:
          ports.length > 0
            ? `${ports.length} serial port(s) exist but none was identified as a board.`
            : undefined,
        remediation: [
          'Connect the board with a data-capable USB cable; charge-only cables carry no data.',
          'Clones with CH340 or CP2102 chips need their driver installed and are often not identified.',
        ],
      };
    }),
  );

  return { scope: 'arduino', status: summarize(checks), checks };
}

function versionStatus(version: string | undefined): DoctorCheck['status'] {
  const major = Number.parseInt((version ?? '').split('.')[0] ?? '', 10);
  if (Number.isNaN(major)) return 'warn';
  return major >= MINIMUM_MAJOR ? 'ok' : 'fail';
}

function versionSummary(version: string | undefined, path: string): string {
  if (version === undefined) return `Found at ${path}, but its version could not be read.`;
  return `${version} at ${path}`;
}
