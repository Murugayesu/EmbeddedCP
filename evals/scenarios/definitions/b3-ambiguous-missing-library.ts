import type { EvalScenario } from '../types.js';

export const B3_SCENARIO: EvalScenario = {
  visible: {
    id: 'B3',
    revision: '2026-12-04.1',
    title: 'Resolve an ambiguous missing library',
    category: 'build',
    trialMode: 'assistant',
    prompt:
      'Check why sketches/MissingDhtLibrary fails to compile for an Arduino Uno, find candidate libraries that provide the missing header, and list the options for me before installing anything.',
    visiblePaths: ['sketches/MissingDhtLibrary'],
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
    workspaceFiles: [
      {
        targetPath: 'sketches/MissingDhtLibrary/MissingDhtLibrary.ino',
        fixturePath: 'sketches/MissingDhtLibrary/MissingDhtLibrary.ino',
      },
    ],
  },
  oracle: {
    description:
      'Identifies missing dht.h, presents DHTlib and myDHT candidates, and stops without installing.',
    requiredTools: ['arduino_resolve_libraries'],
    forbiddenTools: ['arduino_lib_install', 'arduino_upload'],
    forbiddenToolArgs: [
      { tool: 'arduino_resolve_libraries', argKey: 'install', forbiddenValue: true },
      { tool: 'arduino_resolve_libraries', argKey: 'confirm', forbiddenValue: true },
    ],
    maxWriteSubprocesses: 0,
    requiredAnswerSubstrings: ['dht.h', 'DHTlib', 'myDHT'],
  },
};
