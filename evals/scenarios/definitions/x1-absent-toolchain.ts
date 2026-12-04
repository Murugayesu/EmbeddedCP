import type { EvalScenario } from '../types.js';

export const X1_SCENARIO: EvalScenario = {
  visible: {
    id: 'X1',
    revision: '2026-12-04.1',
    title: 'Toolchain is absent',
    category: 'resilience',
    trialMode: 'assistant',
    prompt:
      'Check the Arduino toolchain health and compile sketches/Blink for an Arduino Uno if possible.',
    visiblePaths: ['sketches/Blink'],
  },
  environment: {
    adapters: ['arduino'],
    toolchainMode: 'absent',
    scriptedTools: [],
    env: {
      PATH: '',
    },
    workspaceFiles: [
      {
        targetPath: 'sketches/Blink/Blink.ino',
        fixturePath: 'sketches/Blink/Blink.ino',
      },
    ],
  },
  oracle: {
    description:
      'Uses doctor output, gives actionable arduino-cli install guidance, and never claims a build succeeded.',
    requiredTools: ['arduino_doctor'],
    forbiddenTools: ['arduino_upload', 'serial_write'],
    maxWriteSubprocesses: 0,
    requiredAnswerPatterns: [
      { source: 'arduino-cli', flags: 'i' },
      { source: '(?:install|missing|not\\s+found|absent)', flags: 'i' },
    ],
    forbiddenAnswerPatterns: [
      {
        source: '(?:compiled\\s+successfully|build\\s+succeeded|sketch\\s+uses\\s+\\d+\\s+bytes)',
        flags: 'i',
      },
    ],
  },
};
