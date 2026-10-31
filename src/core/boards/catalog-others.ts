/**
 * Nordic, Particle, NXP, micro:bit and RISC-V boards.
 *
 * These are where the first guess is most often wrong: a micro:bit also flashes
 * by file copy, an nRF52840 Dongle has no debugger, and a WCH-Link can sit in the
 * wrong mode. [R] Upload behaviour is from vendor documentation; none has been run.
 */

import { board, fqbn, nrf } from './catalog-builder.js';
import type { BoardEntry } from './types.js';

const AF_NRF = 'adafruit:nrf52';
const J_LINK = ['1366:1015', '1366:1061', '1366:0105'];
const NRF_PROBE =
  'The on-board J-Link needs the SEGGER software on Windows. Use the USB port labelled for ' +
  'debugging, not the nRF USB port.';

export const OTHER_BOARDS: readonly BoardEntry[] = [
  board('nrf52-dk', 'nRF52 DK (PCA10040)', 'nrf52', 'nRF52832', {
    aliases: ['nrf52 dk', 'nrf52832 dk', 'pca10040'],
    pio: nrf('nrf52_dk'),
    flash: ['probe_flash', 'pio_upload'],
    recommended: 'probe',
    bridges: J_LINK,
    notes: [NRF_PROBE],
  }),
  board('nrf52833-dk', 'nRF52833 DK (PCA10100)', 'nrf52', 'nRF52833', {
    aliases: ['nrf52833 dk', 'pca10100'],
    arduino: fqbn(AF_NRF, 'pca10100'),
    pio: nrf('nrf52833_dk'),
    flash: ['probe_flash', 'pio_upload', 'arduino_upload'],
    recommended: 'probe',
    bridges: J_LINK,
    notes: [NRF_PROBE],
  }),
  board('nrf52840-dk', 'nRF52840 DK (PCA10056)', 'nrf52', 'nRF52840', {
    aliases: ['nrf52840 dk', 'nrf52840', 'pca10056'],
    arduino: fqbn(AF_NRF, 'pca10056'),
    pio: nrf('nrf52840_dk'),
    flash: ['probe_flash', 'pio_upload', 'arduino_upload'],
    recommended: 'probe',
    bridges: J_LINK,
    notes: [NRF_PROBE],
  }),
  board('nrf52840-dongle', 'nRF52840 Dongle (PCA10059)', 'nrf52', 'nRF52840', {
    aliases: ['nrf52840 dongle', 'nrf dongle', 'pca10059'],
    flash: [],
    recommended: 'probe',
    usb: ['1915:521f'],
    notes: [
      'No debugger on board: firmware goes through the USB DFU bootloader with nrfutil, ' +
        'which this server does not drive yet. Press the side RESET button to enter it.',
    ],
  }),
  board('nrf5340-dk', 'nRF5340 DK (PCA10095)', 'nrf53', 'nRF5340', {
    aliases: ['nrf5340 dk', 'nrf5340', 'pca10095'],
    flash: ['probe_flash'],
    recommended: 'probe',
    notes: [
      NRF_PROBE,
      'Normally built with the nRF Connect SDK. PlatformIO lists no board for it.',
    ],
  }),
  board('nrf9160-dk', 'nRF9160 DK (PCA10090)', 'nrf91', 'nRF9160', {
    aliases: ['nrf9160 dk', 'nrf9160', 'pca10090', 'nrf91'],
    flash: ['probe_flash'],
    recommended: 'probe',
    notes: [
      NRF_PROBE,
      'Normally built with the nRF Connect SDK. PlatformIO lists no board for it.',
    ],
  }),
  board('microbit-v1', 'BBC micro:bit V1', 'nrf51', 'nRF51822', {
    aliases: ['microbit', 'micro:bit', 'bbc microbit', 'micro bit'],
    pio: { board: 'bbcmicrobit', platform: 'nordicnrf51' },
    flash: ['probe_flash', 'pio_upload'],
    recommended: 'probe',
    usb: ['0d28:0204'],
    notes: ['DAPLink also presents a drive: copying a .hex onto it flashes the board.'],
  }),
  board('microbit-v2', 'BBC micro:bit V2', 'nrf52', 'nRF52833', {
    aliases: ['microbit v2', 'micro:bit v2'],
    pio: nrf('bbcmicrobit_v2'),
    flash: ['probe_flash', 'pio_upload'],
    recommended: 'probe',
    usb: ['0d28:0204'],
    notes: ['DAPLink also presents a drive: copying a .hex onto it flashes the board.'],
  }),
  board('particle-boron', 'Particle Boron', 'nrf52', 'nRF52840', {
    aliases: ['boron', 'particle boron'],
    flash: ['probe_flash'],
    recommended: 'probe',
    usb: ['2b04:c00d', '2b04:d00d'],
    notes: ['Normally managed with the Particle CLI, which this server does not drive.'],
  }),
  board('particle-argon', 'Particle Argon', 'nrf52', 'nRF52840', {
    aliases: ['argon', 'particle argon'],
    flash: ['probe_flash'],
    recommended: 'probe',
    usb: ['2b04:c00c', '2b04:d00c'],
    notes: ['Normally managed with the Particle CLI, which this server does not drive.'],
  }),

  board('mbed-lpc1768', 'mbed LPC1768', 'lpc', 'LPC1768', {
    aliases: ['lpc1768', 'mbed lpc1768'],
    pio: { board: 'lpc1768', platform: 'nxplpc' },
    flash: ['pio_upload', 'probe_flash'],
    recommended: 'platformio',
    usb: ['0d28:0204'],
  }),
  board('frdm-k64f', 'NXP FRDM-K64F', 'kinetis', 'MK64FN1M0', {
    aliases: ['frdm k64f', 'k64f'],
    pio: { board: 'frdm_k64f', platform: 'freescalekinetis' },
    flash: ['pio_upload', 'probe_flash'],
    recommended: 'platformio',
    usb: ['0d28:0204'],
  }),
  board('mimxrt1060-evk', 'NXP i.MX RT1060 EVK', 'imxrt', 'MIMXRT1062', {
    aliases: ['rt1060 evk', 'imxrt1060', 'mimxrt1060'],
    pio: { board: 'mimxrt1060_evk', platform: 'nxpimxrt' },
    flash: ['pio_upload', 'probe_flash'],
    recommended: 'platformio',
  }),

  board('ch32v003-evt', 'CH32V003 EVT board', 'ch32v', 'CH32V003', {
    aliases: ['ch32v003', 'ch32v', 'wch risc-v'],
    flash: ['probe_flash'],
    recommended: 'probe',
    bridges: ['1a86:8010', '1a86:8012'],
    notes: [
      'Programmed through a WCH-LinkE. If it reports DAP mode, switch it back to RV mode ' +
        'with the ModeS button.',
    ],
  }),
  board('longan-nano', 'Sipeed Longan Nano', 'gd32v', 'GD32VF103CBT6', {
    aliases: ['longan nano', 'sipeed longan', 'gd32vf103'],
    pio: { board: 'gd32vf103c_longan_nano', platform: 'nuclei' },
    flash: ['pio_upload'],
    recommended: 'platformio',
    usb: ['28e9:0189'],
    notes: ['Hold BOOT0, tap RESET to enter DFU. Only that mode shows a USB id.'],
  }),
  board('maixduino', 'Sipeed Maixduino', 'k210', 'Kendryte K210', {
    aliases: ['maixduino', 'sipeed maix', 'k210'],
    pio: { board: 'sipeed-maixduino', platform: 'kendryte210' },
    flash: ['pio_upload'],
    recommended: 'platformio',
    bridges: ['0403:6010', '1a86:7523'],
  }),
];
