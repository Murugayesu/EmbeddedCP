/**
 * STM32 boards.
 *
 * STM32duino has one FQBN per board class and selects the actual board through a
 * `pnum` menu option, so a bare `STMicroelectronics:stm32:Nucleo_64` compiles for
 * whichever default the menu has. Every entry here therefore carries its `pnum`.
 * STM32duino also needs STM32CubeProgrammer on the PATH to upload.
 *
 * Nucleo and Discovery boards have an ST-Link on the board, whose id says which
 * generation but never which board: a Nucleo is told apart from the others by
 * asking the target chip through `stm32_info`, not from USB.
 */

import type { BoardEntry, BoardFamily } from './types.js';

const CORE = 'STMicroelectronics:stm32';
const V2_1 = ['0483:374b', '0483:3752'];
const V3E = ['0483:374e', '0483:3754'];

function stm32(
  id: string,
  name: string,
  family: BoardFamily,
  mcu: string,
  aliases: string[],
  boardClass: string,
  pnum: string,
  pioBoard: string,
  bridges: string[],
  extra?: Partial<BoardEntry>,
): BoardEntry {
  return {
    id,
    name,
    aliases,
    family,
    mcu,
    arduino: { fqbn: `${CORE}:${boardClass}:pnum=${pnum}`, core: CORE },
    platformio: { board: pioBoard, platform: 'ststm32' },
    flash: ['stm32_flash', 'arduino_upload', 'pio_upload', 'probe_flash'],
    recommended: 'stm32',
    bridges,
    ...extra,
  };
}

const nucleo = (
  part: string,
  family: BoardFamily,
  mcu: string,
  boardClass: string,
  pnum: string,
  pioBoard: string,
  bridges: string[] = V2_1,
) =>
  stm32(
    `nucleo-${part}`,
    `Nucleo-${part.toUpperCase()}`,
    family,
    mcu,
    [`nucleo ${part}`, `nucleo-${part}`, `nucleo${part}`],
    boardClass,
    pnum,
    pioBoard,
    bridges,
  );

const BLUE_PILL_NOTES = [
  'No on-board probe: wire an ST-Link dongle to SWDIO, SWCLK, GND and 3.3V.',
  'The USB connector is dead until firmware uses it: it identifies nothing with factory firmware.',
  'Fake STM32F103 parts are common. If the probe refuses the id, tell the user rather than ' +
    'forcing it.',
];

const BLACK_PILL_NOTES = [
  'Hold BOOT0, tap NRST, release BOOT0 to enter the ROM DFU bootloader (0483:df11).',
  'Enable USB CDC in the build (usb=CDCgen) or a sketch shows no serial port.',
];

export const STM32_BOARDS: readonly BoardEntry[] = [
  stm32(
    'blue-pill',
    'Blue Pill (STM32F103C8)',
    'stm32f1',
    'STM32F103C8T6',
    ['blue pill', 'bluepill', 'stm32f103c8', 'stm32 blue pill'],
    'GenF1',
    'BLUEPILL_F103C8',
    'bluepill_f103c8',
    ['0483:3748'],
    { usb: ['0483:5740', '1eaf:0003', '1eaf:0004'], notes: BLUE_PILL_NOTES },
  ),
  stm32(
    'blue-pill-cb',
    'Blue Pill (STM32F103CB)',
    'stm32f1',
    'STM32F103CBT6',
    ['blue pill cb', 'stm32f103cb'],
    'GenF1',
    'BLUEPILL_F103CB',
    'bluepill_f103c8_128k',
    ['0483:3748'],
    { usb: ['0483:5740', '1eaf:0003', '1eaf:0004'], notes: BLUE_PILL_NOTES },
  ),
  stm32(
    'black-pill-f103',
    'Black Pill (STM32F103C8)',
    'stm32f1',
    'STM32F103C8T6',
    ['black pill f103', 'blackpill f103'],
    'GenF1',
    'BLACKPILL_F103C8',
    'blackpill_f103c8',
    ['0483:3748'],
    { usb: ['0483:5740'], notes: BLUE_PILL_NOTES },
  ),
  stm32(
    'black-pill-f401cc',
    'Black Pill (STM32F401CC)',
    'stm32f4',
    'STM32F401CCU6',
    ['black pill f401', 'blackpill f401', 'weact f401', 'stm32f401cc'],
    'GenF4',
    'BLACKPILL_F401CC',
    'blackpill_f401cc',
    ['0483:3748'],
    { usb: ['0483:df11', '0483:5740'], notes: BLACK_PILL_NOTES },
  ),
  stm32(
    'black-pill-f411ce',
    'Black Pill (STM32F411CE)',
    'stm32f4',
    'STM32F411CEU6',
    ['black pill', 'blackpill', 'black pill f411', 'blackpill f411', 'weact f411', 'stm32f411ce'],
    'GenF4',
    'BLACKPILL_F411CE',
    'blackpill_f411ce',
    ['0483:3748'],
    { usb: ['0483:df11', '0483:5740'], notes: BLACK_PILL_NOTES },
  ),

  nucleo('f103rb', 'stm32f1', 'STM32F103RBT6', 'Nucleo_64', 'NUCLEO_F103RB', 'nucleo_f103rb'),
  nucleo('f303re', 'stm32f3', 'STM32F303RET6', 'Nucleo_64', 'NUCLEO_F303RE', 'nucleo_f303re'),
  nucleo('f401re', 'stm32f4', 'STM32F401RET6', 'Nucleo_64', 'NUCLEO_F401RE', 'nucleo_f401re'),
  nucleo('f411re', 'stm32f4', 'STM32F411RET6', 'Nucleo_64', 'NUCLEO_F411RE', 'nucleo_f411re'),
  nucleo('f446re', 'stm32f4', 'STM32F446RET6', 'Nucleo_64', 'NUCLEO_F446RE', 'nucleo_f446re'),
  nucleo('g431rb', 'stm32g4', 'STM32G431RBT6', 'Nucleo_64', 'NUCLEO_G431RB', 'nucleo_g431rb'),
  nucleo('g474re', 'stm32g4', 'STM32G474RET6', 'Nucleo_64', 'NUCLEO_G474RE', 'nucleo_g474re'),
  nucleo('l476rg', 'stm32l4', 'STM32L476RGT6', 'Nucleo_64', 'NUCLEO_L476RG', 'nucleo_l476rg'),
  nucleo('l432kc', 'stm32l4', 'STM32L432KCU6', 'Nucleo_32', 'NUCLEO_L432KC', 'nucleo_l432kc'),
  nucleo('f767zi', 'stm32f7', 'STM32F767ZIT6', 'Nucleo_144', 'NUCLEO_F767ZI', 'nucleo_f767zi'),
  nucleo('h743zi', 'stm32h7', 'STM32H743ZIT6', 'Nucleo_144', 'NUCLEO_H743ZI', 'nucleo_h743zi', V3E),
  nucleo('h753zi', 'stm32h7', 'STM32H753ZIT6', 'Nucleo_144', 'NUCLEO_H753ZI', 'nucleo_h753zi', V3E),
  nucleo(
    'u575zi-q',
    'stm32u5',
    'STM32U575ZIT6Q',
    'Nucleo_144',
    'NUCLEO_U575ZI_Q',
    'nucleo_u575zi_q',
    V3E,
  ),

  stm32(
    'disco-f407vg',
    'STM32F4DISCOVERY',
    'stm32f4',
    'STM32F407VGT6',
    ['f4 discovery', 'stm32f4 discovery', 'disco f407', 'stm32f407vg'],
    'Disco',
    'DISCO_F407VG',
    'disco_f407vg',
    ['0483:3748', '0483:374b'],
  ),
  stm32(
    'disco-f429zi',
    '32F429IDISCOVERY',
    'stm32f4',
    'STM32F429ZIT6',
    ['f429 discovery', 'disco f429', 'stm32f429'],
    'Disco',
    'DISCO_F429ZI',
    'disco_f429zi',
    ['0483:3748', '0483:374b'],
  ),
  stm32(
    'disco-f746ng',
    '32F746GDISCOVERY',
    'stm32f7',
    'STM32F746NGH6',
    ['f746 discovery', 'disco f746', 'stm32f746'],
    'Disco',
    'DISCO_F746NG',
    'disco_f746ng',
    V2_1,
  ),
  stm32(
    'b-l475e-iot01a',
    'B-L475E-IOT01A Discovery kit',
    'stm32l4',
    'STM32L475VGT6',
    ['iot discovery', 'b-l475e', 'stm32l475', 'disco l475'],
    'Disco',
    'B_L475E_IOT01A',
    'disco_l475vg_iot01a',
    V2_1,
  ),
];
