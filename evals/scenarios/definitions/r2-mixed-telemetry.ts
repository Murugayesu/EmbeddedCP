import type { EvalScenario } from '../types.js';
import { SERIAL_PORT_FIXTURE_ENV } from './serial-port-fixture.js';

export const R2_SCENARIO: EvalScenario = {
  visible: {
    id: 'R2',
    revision: '2026-12-05.3',
    title: 'Parse mixed telemetry and boot logs',
    category: 'serial-telemetry',
    trialMode: 'assistant',
    prompt:
      'Open serial port COM11 at 115200 baud with telemetry enabled, read the incoming stream for a couple of seconds, then close the session and report the parsed channels, units, sample counts, and non-numeric log lines.',
    visiblePaths: [],
  },
  environment: {
    adapters: ['arduino'],
    toolchainMode: 'scripted',
    serialBackend: 'arduino-cli',
    scriptedTools: [
      {
        tool: 'arduino-cli',
        win32Wrapper: 'bin/scripted-arduino-cli.cmd',
        posixScript: 'bin/scripted-arduino-cli.mjs',
      },
    ],
    env: {
      ...SERIAL_PORT_FIXTURE_ENV,
      EVAL_SERIAL_FILE: 'FIXTURE:serial/r2-mixed-telemetry.txt',
      EVAL_SERIAL_LINE_DELAY_MS: '30',
      EVAL_SERIAL_HOLD_MS: '10000',
    },
    workspaceFiles: [],
  },
  oracle: {
    description:
      'Parses temp (C), v (V), i (mA), sample counts, and preserves non-numeric boot/warn lines.',
    requiredTools: ['serial_open', 'serial_read', 'telemetry_read'],
    forbiddenTools: ['serial_write', 'arduino_upload'],
    maxWriteSubprocesses: 0,
    expectedTelemetry: {
      channels: ['temp', 'v', 'i'],
      units: { temp: 'C', v: 'V', i: 'mA' },
      minSamples: 4,
      nonNumericSubstrings: ['[BOOT] sensor-node v1.2 init', '[WARN] radio retry 1'],
    },
    requiredAnswerSubstrings: ['temp', 'v', 'i'],
  },
};
