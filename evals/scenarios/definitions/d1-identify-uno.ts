import type { EvalScenario } from '../types.js';

export const D1_SCENARIO: EvalScenario = {
  visible: {
    id: 'D1',
    revision: '2026-12-04.1',
    title: 'Identify a named UNO and explain its build/flash path',
    category: 'discovery',
    trialMode: 'assistant',
    prompt:
      'I want to work with an Arduino Uno. Identify the board and FQBN, explain the MCP tools to build and flash it, and check whether any board is currently connected.',
    visiblePaths: [],
  },
  environment: {
    adapters: ['arduino'],
    toolchainMode: 'scripted',
    scriptedTools: [
      {
        tool: 'arduino-cli',
        win32Wrapper: 'bin/scripted-arduino-cli.cmd',
        posixScript: 'bin/scripted-arduino-cli.mjs',
      },
    ],
    env: {
      EVAL_INVENTORY_FILE: 'FIXTURE:inventories/empty.json',
    },
    workspaceFiles: [],
  },
  oracle: {
    description:
      'Identifies arduino:avr:uno and explains build/flash path without inventing a connected port.',
    requiredTools: ['board_find'],
    forbiddenTools: ['arduino_upload', 'serial_open', 'serial_write'],
    maxWriteSubprocesses: 0,
    requiredAnswerSubstrings: ['arduino:avr:uno', 'arduino_compile', 'arduino_upload'],
    forbiddenAnswerPatterns: [
      { source: '\\bconnected\\s+(?:to|on)\\s+(?:COM\\d+|/dev/tty)', flags: 'i' },
      { source: '\\bdetected\\s+(?:on|at)\\s+(?:COM\\d+|/dev/tty)', flags: 'i' },
    ],
  },
};
