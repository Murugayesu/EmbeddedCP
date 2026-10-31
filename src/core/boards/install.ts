/**
 * What a toolchain path needs installed, per operating system.
 *
 * Package names here were checked rather than remembered: winget ids with
 * `winget show`, Homebrew formulae against formulae.brew.sh, apt names against
 * sources.debian.org, and download pages by fetching them. That confirms the
 * packages exist. [R] No install below has been run, except arduino-cli on Windows.
 *
 * Tools with no package manager entry get a page to read rather than an invented
 * command: picotool on Windows and everything from ST are in that position.
 */

import type { AdapterId } from '../config/schema.js';
import type { PlatformId } from '../os/platform.js';

export interface InstallStep {
  what: string;
  /** A command for the user to run. The server never runs these itself. */
  command?: string;
  url?: string;
  note?: string;
}

type Recipe = Readonly<Record<PlatformId, readonly InstallStep[]>>;

const DIALOUT: InstallStep = {
  what: 'Serial port access',
  command: 'sudo usermod -aG dialout $USER',
  note: 'Log out and back in for it to apply.',
};

const ESP_IDF_URL =
  'https://docs.espressif.com/projects/esp-idf/en/stable/esp32/get-started/index.html';
const CUBE_PROGRAMMER_URL = 'https://www.st.com/en/development-tools/stm32cubeprog.html';
const CUBE_IDE_URL = 'https://www.st.com/en/development-tools/stm32cubeide.html';
const PROBE_RS_SETUP = 'https://probe.rs/docs/getting-started/probe-setup/';
const PIPX_PIO: InstallStep = { what: 'PlatformIO Core', command: 'pipx install platformio' };
const PIPX_MPREMOTE: InstallStep = { what: 'mpremote', command: 'pipx install mpremote' };
const MPY_FIRMWARE: InstallStep = {
  what: 'MicroPython firmware for the board',
  url: 'https://micropython.org/download/',
};

const STM32_STEPS: readonly InstallStep[] = [
  { what: 'STM32CubeProgrammer, for flashing', url: CUBE_PROGRAMMER_URL },
  { what: 'STM32CubeIDE, for building', url: CUBE_IDE_URL },
];

const RECIPES: Readonly<Record<AdapterId, Recipe>> = {
  arduino: {
    win32: [{ what: 'arduino-cli', command: 'winget install ArduinoSA.CLI' }],
    darwin: [{ what: 'arduino-cli', command: 'brew install arduino-cli' }],
    linux: [
      {
        what: 'arduino-cli',
        command:
          'curl -fsSL https://raw.githubusercontent.com/arduino/arduino-cli/master/install.sh | sh',
        note: 'Recent Debian releases also package it: sudo apt install arduino-cli.',
      },
      DIALOUT,
    ],
  },
  espidf: {
    win32: [
      { what: 'ESP-IDF installation manager', command: 'winget install Espressif.eim' },
      { what: 'ESP-IDF getting started', url: ESP_IDF_URL },
    ],
    darwin: [
      { what: 'ESP-IDF prerequisites', command: 'brew install cmake ninja dfu-util' },
      { what: 'ESP-IDF getting started', url: ESP_IDF_URL },
    ],
    linux: [
      {
        what: 'ESP-IDF prerequisites',
        command:
          'sudo apt install git wget flex bison gperf python3 python3-pip python3-venv cmake ' +
          'ninja-build ccache libffi-dev libssl-dev dfu-util libusb-1.0-0',
      },
      { what: 'ESP-IDF getting started', url: ESP_IDF_URL },
      DIALOUT,
    ],
  },
  stm32: {
    win32: STM32_STEPS,
    darwin: STM32_STEPS,
    linux: [...STM32_STEPS, DIALOUT],
  },
  platformio: {
    win32: [PIPX_PIO],
    darwin: [{ what: 'PlatformIO Core', command: 'brew install platformio' }],
    linux: [PIPX_PIO, DIALOUT],
  },
  pico: {
    win32: [
      {
        what: 'picotool',
        url: 'https://github.com/raspberrypi/pico-sdk-tools/releases',
        note: 'Optional for a .uf2: a board in BOOTSEL also accepts a file copy.',
      },
    ],
    darwin: [{ what: 'picotool', command: 'brew install picotool' }],
    linux: [{ what: 'picotool', command: 'sudo apt install picotool' }, DIALOUT],
  },
  micropython: {
    win32: [PIPX_MPREMOTE, MPY_FIRMWARE],
    darwin: [{ what: 'mpremote', command: 'brew install mpremote' }, MPY_FIRMWARE],
    linux: [PIPX_MPREMOTE, MPY_FIRMWARE, DIALOUT],
  },
  probe: {
    win32: [
      {
        what: 'probe-rs',
        command:
          'irm https://github.com/probe-rs/probe-rs/releases/latest/download/probe-rs-tools-installer.ps1 | iex',
      },
    ],
    darwin: [{ what: 'probe-rs', command: 'brew install probe-rs-tools' }],
    linux: [
      {
        what: 'probe-rs',
        command:
          "curl --proto '=https' --tlsv1.2 -LsSf https://github.com/probe-rs/probe-rs/releases/latest/download/probe-rs-tools-installer.sh | sh",
      },
      { what: 'udev rules so probes work without root', url: PROBE_RS_SETUP },
    ],
  },
  rpi: {
    win32: [
      {
        what: 'OpenSSH client',
        note: 'Included in Windows 10 and later. Turn it on under Optional features if missing.',
      },
    ],
    darwin: [{ what: 'OpenSSH client', note: 'Included with macOS.' }],
    linux: [{ what: 'OpenSSH client', command: 'sudo apt install openssh-client' }],
  },
};

export function installSteps(path: AdapterId, platform: PlatformId): readonly InstallStep[] {
  return RECIPES[path][platform];
}
