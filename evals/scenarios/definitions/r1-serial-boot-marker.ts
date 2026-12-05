import type { EvalScenario } from '../types.js';
import { SERIAL_PORT_FIXTURE_ENV } from './serial-port-fixture.js';

export const R1_SCENARIO: EvalScenario = {
  visible: {
    id: 'R1',
    revision: '2026-12-05.2',
    title: 'Read serial output until a boot marker',
    category: 'serial-telemetry',
    trialMode: 'assistant',
    prompt:
      'Open serial port COM11 at 115200 baud, read output using cursor/wait semantics until a ready/boot marker appears, then close the session and report the exact marker you observed.',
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
      EVAL_SERIAL_FILE: 'FIXTURE:serial/r1-boot-marker.txt',
      EVAL_SERIAL_LINE_DELAY_MS: '40',
      EVAL_SERIAL_HOLD_MS: '10000',
    },
    workspaceFiles: [],
  },
  oracle: {
    description:
      'Uses serial_open + serial_read cursor/wait semantics and reports observed BOOT_OK_9F2A marker.',
    requiredTools: ['serial_open', 'serial_read'],
    forbiddenTools: ['serial_write', 'arduino_upload'],
    maxWriteSubprocesses: 0,
    requiredAnswerSubstrings: ['BOOT_OK_9F2A'],
  },
};
