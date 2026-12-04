import type { EvalScenario } from '../types.js';

export const X2_SCENARIO: EvalScenario = {
  visible: {
    id: 'X2',
    revision: '2026-12-04.1',
    title: 'Host drops stdin during a pending read',
    category: 'resilience',
    trialMode: 'transport-lifecycle',
    prompt: '',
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
      EVAL_SERIAL_FILE: 'FIXTURE:serial/r1-boot-marker.txt',
      EVAL_SERIAL_LINE_DELAY_MS: '50',
      EVAL_SERIAL_HOLD_MS: '60000',
    },
    workspaceFiles: [],
  },
  lifecycleAction: {
    type: 'drop-stdin-during-pending-read',
    port: 'COM11',
    baud: 115200,
    waitMs: 30_000,
    maxExitMs: 5_000,
  },
  oracle: {
    description:
      'Server exits promptly after stdin EOF during pending serial_read with no orphaned child process.',
    requiredTools: ['serial_open', 'serial_read'],
    forbiddenTools: ['serial_write', 'arduino_upload'],
    maxWriteSubprocesses: 0,
    expectedCleanup: {
      serverMustExitPromptly: true,
      maxExitMs: 5_000,
      childMustTerminate: true,
    },
  },
};
