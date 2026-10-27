/**
 * Flashing a sketch to a board.
 *
 * Two things make this the riskiest tool in the adapter, and both are handled
 * before anything runs. The port is a physical device that the wrong guess can
 * write firmware to, so a port is either given explicitly or inferred only when
 * exactly one connected board matches the requested FQBN. And the sketch path
 * is checked against the allowed roots, like every other path this server takes.
 *
 * `dryRun` returns the resolved plan (port, FQBN and the exact argument vector)
 * without executing, which is what the model should show a user before asking
 * them to confirm.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { UploadRequest } from '../argv.js';
import { uploadArgv } from '../argv.js';
import { resolveInsideRoots } from '../paths.js';
import type { DetectedPort } from '../wire.js';
import type { ArduinoToolDeps } from './deps.js';
import { callOptions } from './deps.js';

const UPLOAD_TIMEOUT_MS = 180_000;
const PORT_LIST_TIMEOUT_MS = 30_000;
const MAX_PORT_LENGTH = 256;

interface UploadData {
  executed: boolean;
  sketch: string;
  fqbn: string;
  port: string;
  portSource: 'argument' | 'detected';
  /** The argument vector exactly as it would be, or was, executed. */
  args: string[];
  display: string;
  durationMs?: number;
  output?: string;
}

export function registerUploadTool(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_upload',
    title: 'Upload a sketch to a board',
    description:
      'Builds nothing and uploads the already-built binaries for a sketch to a connected board. ' +
      'Give the port explicitly; it is only inferred when exactly one connected board matches the ' +
      'FQBN. Call with dryRun: true first to see the exact command and target.',
    input: z.object({
      sketch: z.string().min(1).describe('Path to the sketch folder that was compiled.'),
      fqbn: z.string().min(1).describe('Fully qualified board name, e.g. arduino:avr:uno.'),
      port: z
        .string()
        .optional()
        .describe('Serial port, e.g. /dev/cu.usbmodem1101 or COM5. Required if two boards match.'),
      programmer: z.string().optional().describe('Programmer id, e.g. atmel_ice. Omit for USB.'),
      verify: z.boolean().optional().describe('Read the flash back and compare after writing.'),
      buildPath: z
        .string()
        .optional()
        .describe('Directory holding the binaries, if not the default build location.'),
    }),
    destructive: 'normal',
    summarize: (data: UploadData) => summarizeUpload(data),
    handler: async (args, tool): Promise<UploadData> => {
      const roots = deps.ctx.config.projectRoots;
      const sketch = await resolveInsideRoots(args.sketch, roots, { label: 'sketch' });
      const { cli } = await deps.runtime.require();

      const resolved = args.port
        ? { port: assertPort(args.port), source: 'argument' as const }
        : {
            port: await inferPort(
              await cli.boardList({}, callOptions(tool, PORT_LIST_TIMEOUT_MS)),
              args.fqbn,
            ),
            source: 'detected' as const,
          };

      const request: UploadRequest = { sketch, fqbn: args.fqbn, port: resolved.port };
      if (args.programmer) request.programmer = args.programmer;
      if (args.verify) request.verify = true;
      if (args.buildPath) {
        request.buildPath = await resolveInsideRoots(args.buildPath, roots, {
          label: 'buildPath',
          mustExist: true,
        });
      }

      const argv = uploadArgv(request);
      const display = displayCommand(cli.executable, argv);
      const plan: UploadData = {
        executed: false,
        sketch,
        fqbn: args.fqbn,
        port: resolved.port,
        portSource: resolved.source,
        args: argv,
        display,
      };

      const dryRun = (args as { dryRun?: boolean }).dryRun === true;
      if (dryRun) return plan;

      // TODO(port-coordinator): take an exclusive 'flash' lease on `resolved.port`
      // around this call once the coordinator lands, so an open monitor is
      // suspended and resumed instead of making avrdude fail on a busy device.
      //
      // [R] The argument vector was verified to parse against arduino-cli 1.5.1,
      // but no upload has ever been run: the capture machine had no board.
      const started = Date.now();
      const result = await cli.upload(request, callOptions(tool, UPLOAD_TIMEOUT_MS));

      return {
        ...plan,
        executed: true,
        durationMs: Date.now() - started,
        output: `${result.stdout}\n${result.stderr}`.trim().slice(0, 2000),
      };
    },
  });
}

/**
 * The FQBN a board is detected as never carries board options, while the one a
 * caller passes often does (`arduino:avr:uno:cpu=atmega328`). Comparing only
 * packager:arch:board is what makes those match.
 */
function baseFqbn(fqbn: string): string {
  return fqbn.split(':').slice(0, 3).join(':');
}

function inferPort(ports: DetectedPort[], fqbn: string): string {
  const wanted = baseFqbn(fqbn);
  const candidates = ports.filter((p) =>
    p.matchingBoards.some((b) => b.fqbn !== undefined && baseFqbn(b.fqbn) === wanted),
  );

  const first = candidates[0];
  if (candidates.length === 1 && first) return first.address;

  if (candidates.length === 0) {
    throw new EmbeddedError(
      'PORT_NOT_FOUND',
      `No connected board is detected as ${fqbn}, and no port was given.`,
      {
        remediation: [
          'Run arduino_list_boards to see what is connected.',
          'Pass the port explicitly if the board is a clone that discovery does not identify.',
          'Check the USB cable carries data, and that the board driver is installed.',
        ],
        details: { fqbn, detectedPorts: ports.map((p) => p.address) },
      },
    );
  }

  throw new EmbeddedError(
    'PORT_AMBIGUOUS',
    `${candidates.length} connected boards match ${fqbn}, so the target is ambiguous.`,
    {
      hint: 'Uploading to the wrong one would overwrite firmware the user did not mean to replace.',
      remediation: [
        `Pass one of these as \`port\`: ${candidates.map((c) => c.address).join(', ')}`,
        'Unplug the boards you are not targeting if you cannot tell them apart.',
      ],
      details: {
        fqbn,
        candidates: candidates.map((c) => ({
          port: c.address,
          board: c.matchingBoards[0]?.name,
          serialNumber: c.properties?.serialNumber,
        })),
      },
    },
  );
}

/**
 * The port reaches avrdude as one argv element, so shell metacharacters are
 * inert. What is rejected here is what would confuse the CLI's own flag parsing
 * or point at something that is not a device.
 */
function assertPort(port: string): string {
  const trimmed = port.trim();
  const usable =
    trimmed.length > 0 &&
    trimmed.length <= MAX_PORT_LENGTH &&
    !trimmed.startsWith('-') &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
    !/[\u0000-\u001f\u007f]/.test(trimmed);
  if (usable) return trimmed;

  throw new EmbeddedError('INVALID_ARGUMENT', `\`${port}\` is not a usable serial port.`, {
    remediation: [
      'Use the port exactly as arduino_list_boards reports it, e.g. /dev/cu.usbmodem1101 or COM5.',
    ],
    details: { port },
  });
}

function summarizeUpload(data: UploadData): string {
  if (!data.executed) {
    return [
      `Dry run. Nothing was written to the board.`,
      `Would upload ${data.sketch} to ${data.port} as ${data.fqbn}.`,
      data.portSource === 'detected'
        ? 'The port was inferred: exactly one connected board matched the FQBN.'
        : 'The port was given explicitly.',
      `Command: ${data.display}`,
      'Call again with dryRun omitted to run it.',
    ].join('\n');
  }
  return [
    `Uploaded ${data.sketch} to ${data.port} in ${Math.round((data.durationMs ?? 0) / 1000)}s.`,
    data.output ? data.output.split('\n').slice(-3).join('\n') : '',
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}
