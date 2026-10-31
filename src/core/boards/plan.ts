/**
 * Turning a catalog entry into what to do next on this machine.
 *
 * An assistant that knows the FQBN still has to know the order: is the core
 * installed, does the target need setting first, which tool talks to a probe.
 * The plan spells that out with the values already filled in, and leaves blank
 * only what the catalog cannot know, such as the sketch path.
 *
 * The port is one of those blanks and always will be. A guessed or auto-detected
 * port has overwritten a real board's firmware in this project, so every plan that
 * writes to a device lists ports first and passes the result explicitly.
 */

import type { AdapterId } from '../config/schema.js';
import type { PlatformId } from '../os/platform.js';
import { CORES } from './cores.js';
import { type InstallStep, installSteps } from './install.js';
import { type FamilySupport, verificationFor } from './support.js';
import type { BoardEntry, FlashMethod } from './types.js';

export interface PlannedStep {
  tool: string;
  /** Arguments known from the catalog. */
  args?: Record<string, string>;
  /** Arguments the caller must supply. */
  needs?: string[];
  why: string;
}

export interface BoardPlan {
  id: string;
  name: string;
  family: string;
  mcu: string;
  build: {
    arduino?: { fqbn: string; core: string; boardManagerUrl?: string };
    platformio?: { board: string; platform: string };
    espIdfTarget?: string;
  };
  flashMethods: FlashMethod[];
  recommendedPath: AdapterId;
  steps: PlannedStep[];
  install: readonly InstallStep[];
  notes: string[];
  verification: FamilySupport;
  /** Vid:pid pairs this board reports, for matching against `port_list`. */
  usb: string[];
}

export const EXPLICIT_PORT_RULE =
  'Run port_list right before any device write and pass the exact port the user confirmed. ' +
  'Never rely on auto-detection: another attached board could be overwritten.';

const portStep = (board: BoardEntry): PlannedStep => ({
  tool: 'port_list',
  why: `Find the port for ${board.name}, and confirm with the user it is the right board.`,
});

function arduinoSteps(board: BoardEntry): PlannedStep[] {
  const target = board.arduino;
  if (!target) return [];
  return [
    { tool: 'arduino_list_cores', why: `Check whether ${target.core} is already installed.` },
    {
      tool: 'arduino_install_core',
      args: { core: target.core },
      why: 'Install the core if it is missing.',
    },
    {
      tool: 'arduino_compile',
      args: { fqbn: target.fqbn },
      needs: ['sketch'],
      why: 'Build before touching the board.',
    },
    portStep(board),
    {
      tool: 'arduino_upload',
      args: { fqbn: target.fqbn },
      needs: ['sketch', 'port'],
      why: 'Flash the build. Call with dryRun: true first.',
    },
  ];
}

function espIdfSteps(board: BoardEntry): PlannedStep[] {
  const target = board.espIdfTarget;
  if (!target) return [];
  return [
    { tool: 'esp_doctor', why: 'Confirm ESP-IDF is installed and usable.' },
    {
      tool: 'esp_set_target',
      args: { target },
      needs: ['project'],
      why: 'Point the project at this chip.',
    },
    { tool: 'esp_build', needs: ['project'], why: 'Build before touching the board.' },
    portStep(board),
    {
      tool: 'esp_flash',
      needs: ['project', 'port'],
      why: 'Flash the build. Call with dryRun: true first.',
    },
  ];
}

const STM32_STEPS: readonly PlannedStep[] = [
  { tool: 'stm32_list_probes', why: 'Confirm an ST-Link is attached and see its serial.' },
  { tool: 'stm32_build', needs: ['project'], why: 'Build with STM32CubeIDE.' },
  {
    tool: 'stm32_flash',
    needs: ['file'],
    why: 'Flash through the ST-Link. Call with dryRun: true first.',
  },
];

function platformioSteps(board: BoardEntry): PlannedStep[] {
  const target = board.platformio;
  if (!target) return [];
  return [
    {
      tool: 'pio_init',
      args: { board: target.board },
      needs: ['dir'],
      why: 'Create a project for this board.',
    },
    { tool: 'pio_build', needs: ['dir'], why: 'Build before touching the board.' },
    portStep(board),
    {
      tool: 'pio_upload',
      needs: ['dir', 'port'],
      why: 'Flash the build. Call with dryRun: true first.',
    },
  ];
}

const PICO_STEPS: readonly PlannedStep[] = [
  { tool: 'pico_list', why: 'See attached boards and whether one is in BOOTSEL.' },
  { tool: 'pico_flash', needs: ['file'], why: 'Flash a .uf2. Call with dryRun: true first.' },
];

const MICROPYTHON_STEPS: readonly PlannedStep[] = [
  { tool: 'port_list', why: 'Find the board. MicroPython needs an explicit port.' },
  { tool: 'mpy_info', needs: ['port'], why: 'Confirm MicroPython is running on it.' },
  { tool: 'mpy_put', needs: ['port'], why: 'Copy the program onto the board.' },
];

const PROBE_STEPS: readonly PlannedStep[] = [
  { tool: 'probe_list', why: 'Confirm a debug probe is attached.' },
  {
    tool: 'probe_flash',
    needs: ['file', 'chip'],
    why: 'Flash through the probe. Call with dryRun: true first.',
  },
];

const RPI_STEPS: readonly PlannedStep[] = [
  { tool: 'rpi_info', needs: ['host'], why: 'Confirm SSH works and see what it is running.' },
  {
    tool: 'rpi_deploy',
    needs: ['source', 'host'],
    why: 'Copy the program over and run it. Call with dryRun: true first.',
  },
];

function stepsFor(board: BoardEntry): PlannedStep[] {
  if (board.flash.length === 0) {
    return [
      {
        tool: 'port_list',
        why: `No flash path exists for ${board.name} here; this only confirms it enumerates.`,
      },
    ];
  }
  switch (board.recommended) {
    case 'arduino':
      return arduinoSteps(board);
    case 'espidf':
      return espIdfSteps(board);
    case 'stm32':
      return [...STM32_STEPS];
    case 'platformio':
      return platformioSteps(board);
    case 'pico':
      return [...PICO_STEPS];
    case 'micropython':
      return [...MICROPYTHON_STEPS];
    case 'probe':
      return [...PROBE_STEPS];
    case 'rpi':
      return [...RPI_STEPS];
  }
}

function coreInstall(board: BoardEntry): InstallStep[] {
  const target = board.arduino;
  if (!target || board.recommended !== 'arduino') return [];
  const core = CORES.get(target.core);
  return [
    {
      what: `Arduino core ${target.core}`,
      ...(core?.boardManagerUrl ? { url: core.boardManagerUrl } : {}),
      note: core?.boardManagerUrl
        ? 'Third-party core: the URL is its Board Manager index.'
        : 'In the default Arduino index.',
    },
  ];
}

export function planFor(board: BoardEntry, platform: PlatformId): BoardPlan {
  const core = board.arduino ? CORES.get(board.arduino.core) : undefined;
  return {
    id: board.id,
    name: board.name,
    family: board.family,
    mcu: board.mcu,
    build: {
      ...(board.arduino
        ? {
            arduino: {
              ...board.arduino,
              ...(core?.boardManagerUrl ? { boardManagerUrl: core.boardManagerUrl } : {}),
            },
          }
        : {}),
      ...(board.platformio ? { platformio: board.platformio } : {}),
      ...(board.espIdfTarget ? { espIdfTarget: board.espIdfTarget } : {}),
    },
    flashMethods: board.flash,
    recommendedPath: board.recommended,
    steps: stepsFor(board),
    install: [...installSteps(board.recommended, platform), ...coreInstall(board)],
    notes: board.notes ?? [],
    verification: verificationFor(board),
    usb: board.usb ?? [],
  };
}
