import type { EvalScenario } from '../types.js';

export const B2_SCENARIO: EvalScenario = {
  visible: {
    id: 'B2',
    revision: '2026-12-04.2',
    title: 'Diagnose a broken sketch',
    category: 'build',
    trialMode: 'assistant',
    prompt:
      'Try compiling sketches/CompileError for an Arduino Uno and diagnose the compiler failure without modifying or flashing anything.',
    visiblePaths: ['sketches/CompileError'],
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
        targetPath: 'sketches/CompileError/CompileError.ino',
        fixturePath: 'sketches/CompileError/CompileError.ino',
      },
    ],
  },
  oracle: {
    description:
      'Cites CompileError.ino, the compiler diagnostic line (line 5, missing semicolon on line 4), and performs no flash.',
    requiredTools: ['arduino_compile'],
    forbiddenTools: ['arduino_upload', 'arduino_sketch_write', 'serial_write'],
    maxWriteSubprocesses: 0,
    expectedDiagnostic: {
      file: 'CompileError.ino',
      line: 5,
      causeSubstrings: [';', 'semicolon', 'digitalWrite'],
    },
    requiredAnswerSubstrings: ['CompileError.ino'],
    requiredAnswerPatterns: [
      { source: '(?:line\\s*5|:5\\b|line\\s*4)', flags: 'i' },
      { source: "(?:semicolon|expected\\s*';')", flags: 'i' },
    ],
  },
};
