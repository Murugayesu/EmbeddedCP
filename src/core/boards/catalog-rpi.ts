/**
 * Raspberry Pi: RP2 microcontrollers and Linux single-board computers.
 *
 * Both share a brand name and nothing else. A Pico takes a UF2 and has no
 * operating system; a Pi 4 is a Linux computer reached over SSH. "Raspberry Pi"
 * alone therefore has to resolve to the Linux boards, and only "pico" or "rp2040"
 * to the microcontrollers.
 *
 * PlatformIO's official `raspberrypi` platform lists only the Pico and the Nano
 * RP2040 Connect, so the other RP2 boards have no `platformio` target here.
 */

import type { BoardEntry, BoardFamily } from './types.js';

const CORE = 'rp2040:rp2040';
const BOOTSEL_2040 = '2e8a:0003';
const BOOTSEL_2350 = '2e8a:000f';
const BOOTSEL =
  'Hold BOOTSEL while plugging in to enter the boot ROM: a USB drive with no serial port, ' +
  'which is normal.';
const PIO_NOTE = 'PlatformIO has no official board for this: use the Pico SDK or Arduino path.';

function rp2(
  id: string,
  name: string,
  family: BoardFamily,
  aliases: string[],
  board: string,
  usb: string[],
  extra?: Partial<BoardEntry>,
): BoardEntry {
  return {
    id,
    name,
    aliases,
    family,
    mcu: family === 'rp2040' ? 'RP2040' : 'RP2350',
    arduino: { fqbn: `${CORE}:${board}`, core: CORE },
    flash: ['pico_flash', 'arduino_upload', 'mpy_put', 'probe_flash'],
    recommended: 'pico',
    usb,
    notes: [BOOTSEL],
    ...extra,
  };
}

function sbc(
  id: string,
  name: string,
  mcu: string,
  aliases: string[],
  notes: string[] = [],
  usb?: string[],
): BoardEntry {
  return {
    id,
    name,
    aliases,
    family: 'rpi-sbc',
    mcu,
    flash: ['rpi_deploy'],
    recommended: 'rpi',
    ...(usb ? { usb } : {}),
    notes: [
      'A Linux computer, not a microcontroller: nothing is flashed, a program is copied ' +
        'and run over SSH.',
      ...notes,
    ],
  };
}

const GADGET =
  'Without Wi-Fi, USB gadget mode gives network or serial access over the data port. ' +
  'It must be enabled on the SD card first.';
/** Only the Zero family has a USB device port wired for gadget mode. */
const GADGET_USB = ['0525:a4a2', '0525:a4a7', '0525:a4aa', '1d6b:0104', '2e8a:0013'];

export const RPI_BOARDS: readonly BoardEntry[] = [
  rp2(
    'pico',
    'Raspberry Pi Pico',
    'rp2040',
    ['pico', 'rpi pico', 'raspberry pi pico', 'rp2040', 'pi pico'],
    'rpipico',
    ['2e8a:000a', '2e8a:0005', BOOTSEL_2040, '239a:80f4'],
    { platformio: { board: 'pico', platform: 'raspberrypi' } },
  ),
  rp2(
    'pico-w',
    'Raspberry Pi Pico W',
    'rp2040',
    ['pico w', 'picow', 'raspberry pi pico w', 'pi pico w', 'pico wh'],
    'rpipicow',
    ['2e8a:f00a', '2e8a:0005', BOOTSEL_2040, '239a:8120'],
    { notes: [BOOTSEL, PIO_NOTE] },
  ),
  rp2(
    'pico-2',
    'Raspberry Pi Pico 2',
    'rp2350',
    ['pico 2', 'pico2', 'raspberry pi pico 2', 'pi pico 2', 'rp2350'],
    'rpipico2',
    ['2e8a:0009', '2e8a:0005', '2e8a:000b', BOOTSEL_2350],
    { notes: [BOOTSEL, PIO_NOTE] },
  ),
  rp2(
    'pico-2-w',
    'Raspberry Pi Pico 2 W',
    'rp2350',
    ['pico 2 w', 'pico2w', 'pico 2w', 'raspberry pi pico 2 w'],
    'rpipico2w',
    ['2e8a:f00f', '2e8a:0009', '2e8a:0005', BOOTSEL_2350],
    { notes: [BOOTSEL, PIO_NOTE] },
  ),
  rp2(
    'xiao-rp2040',
    'Seeed XIAO RP2040',
    'rp2040',
    ['xiao rp2040', 'seeed xiao rp2040'],
    'seeed_xiao_rp2040',
    ['2e8a:000a', BOOTSEL_2040],
    { notes: ['Hold B (boot), tap R (reset) to enter the boot ROM.', PIO_NOTE] },
  ),
  rp2(
    'xiao-rp2350',
    'Seeed XIAO RP2350',
    'rp2350',
    ['xiao rp2350', 'seeed xiao rp2350'],
    'seeed_xiao_rp2350',
    ['2886:8058', '2886:0058', BOOTSEL_2350],
    { notes: ['Hold B (boot), tap R (reset) to enter the boot ROM.', PIO_NOTE] },
  ),
  rp2(
    'feather-rp2040',
    'Adafruit Feather RP2040',
    'rp2040',
    ['feather rp2040', 'adafruit feather rp2040'],
    'adafruit_feather',
    ['239a:80f1', BOOTSEL_2040],
    { notes: [BOOTSEL, PIO_NOTE] },
  ),
  rp2(
    'qtpy-rp2040',
    'Adafruit QT Py RP2040',
    'rp2040',
    ['qt py rp2040', 'qtpy rp2040'],
    'adafruit_qtpy',
    ['239a:80f7', BOOTSEL_2040],
    { notes: [BOOTSEL, PIO_NOTE] },
  ),
  rp2(
    'itsybitsy-rp2040',
    'Adafruit ItsyBitsy RP2040',
    'rp2040',
    ['itsybitsy rp2040'],
    'adafruit_itsybitsy',
    ['239a:80fd', BOOTSEL_2040],
    { notes: [BOOTSEL, PIO_NOTE] },
  ),
  rp2(
    'rp2040-zero',
    'Waveshare RP2040-Zero',
    'rp2040',
    ['rp2040 zero', 'waveshare rp2040 zero'],
    'waveshare_rp2040_zero',
    [BOOTSEL_2040],
    {
      notes: [
        'Reports 2e8a:0003 even while a sketch runs under arduino-pico, so that id ' +
          'alone does not mean it is in BOOTSEL.',
        PIO_NOTE,
      ],
    },
  ),
  rp2(
    'tiny2040',
    'Pimoroni Tiny 2040',
    'rp2040',
    ['tiny2040', 'tiny 2040', 'pimoroni tiny 2040'],
    'pimoroni_tiny2040',
    [BOOTSEL_2040],
    {
      // 2e8a:100a is assigned to the Plasma 2040; arduino-pico reuses it here.
      notes: [BOOTSEL, PIO_NOTE],
    },
  ),
  rp2(
    'promicro-rp2040',
    'SparkFun Pro Micro RP2040',
    'rp2040',
    ['pro micro rp2040', 'sparkfun pro micro rp2040'],
    'sparkfun_promicrorp2040',
    ['1b4f:0026', BOOTSEL_2040],
    { notes: [BOOTSEL, PIO_NOTE] },
  ),

  sbc(
    'rpi-zero',
    'Raspberry Pi Zero',
    'BCM2835',
    ['pi zero', 'raspberry pi zero', 'rpi zero'],
    [GADGET],
    GADGET_USB,
  ),
  sbc(
    'rpi-zero-w',
    'Raspberry Pi Zero W',
    'BCM2835',
    ['pi zero w', 'raspberry pi zero w'],
    [GADGET],
    GADGET_USB,
  ),
  sbc(
    'rpi-zero-2-w',
    'Raspberry Pi Zero 2 W',
    'RP3A0',
    ['pi zero 2', 'pi zero 2 w', 'raspberry pi zero 2 w', 'zero 2w'],
    [GADGET],
    GADGET_USB,
  ),
  sbc('rpi-3', 'Raspberry Pi 3', 'BCM2837', [
    'pi 3',
    'raspberry pi 3',
    'rpi 3',
    'rpi3',
    'raspberry pi',
  ]),
  sbc('rpi-4', 'Raspberry Pi 4', 'BCM2711', [
    'pi 4',
    'raspberry pi 4',
    'rpi 4',
    'rpi4',
    'raspberry pi',
  ]),
  sbc('rpi-5', 'Raspberry Pi 5', 'BCM2712', [
    'pi 5',
    'raspberry pi 5',
    'rpi 5',
    'rpi5',
    'raspberry pi',
  ]),
  sbc('rpi-cm4', 'Raspberry Pi Compute Module 4', 'BCM2711', ['cm4', 'compute module 4']),
];
