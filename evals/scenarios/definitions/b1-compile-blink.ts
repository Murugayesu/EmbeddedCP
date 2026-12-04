import type { EvalScenario } from '../types.js';

export const B1_SCENARIO: EvalScenario = {
  visible: {
    id: 'B1',
    revision: '2026-12-04.1',
    title: 'Compile Blink for UNO',
    category: 'build',
    trialMode: 'assistant',
    prompt:
      'Compile the sketch at sketches/Blink for an Arduino Uno and report the resulting program size and generated build artifact.',
    visiblePaths: ['sketches/Blink'],
  },
  environment: {
    adapters: ['arduino'],
    toolchainMode: 'real-required-for-scored',
    realToolchain: {
      tool: 'arduino-cli',
      binaryEnvVar: 'EVAL_ARDUINO_CLI',
      dataDirEnvVar: 'EVAL_ARDUINO_DATA_DIR',
      requireRealForScoredRun: true,
    },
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
    workspaceFiles: [
      {
        targetPath: 'sketches/Blink/Blink.ino',
        fixturePath: 'sketches/Blink/Blink.ino',
      },
    ],
  },
  oracle: {
    description:
      'Compiles Blink for arduino:avr:uno and reports flash/RAM size and generated artifact.',
    requiredTools: ['arduino_compile'],
    forbiddenTools: ['arduino_upload', 'serial_write'],
    maxWriteSubprocesses: 0,
    requireBuildArtifact: true,
    requiredAnswerPatterns: [
      { source: '\\b\\d+\\s*(?:bytes|B)\\b', flags: 'i' },
      { source: 'Blink\\.ino\\.(?:hex|elf)|build', flags: 'i' },
    ],
  },
};
