/**
 * Whether opening a serial port is likely to reset the board behind it.
 *
 * Opening used to be reported as harmless whenever DTR was left low. A XIAO
 * ESP32-C3 (USB-Serial-JTAG, 303a:1001) restarted on open with dtr:false and
 * rts:false, so DTR alone does not decide it. The USB link does: behind a
 * USB-to-UART converter DTR is the only way in, on native USB the host's open
 * can reach the chip regardless.
 */

import type { UsbLink } from './usb-ids.js';

export interface OpenResetRisk {
  resetLikely: boolean | 'unknown';
  /** A plain sentence a model can quote to a person. */
  reason: string;
}

export function openResetRisk(link: UsbLink, dtr: boolean | undefined): OpenResetRisk {
  switch (link) {
    case 'usb-serial-jtag':
      // Observed on one XIAO ESP32-C3 on macOS; the chip family is assumed alike.
      return {
        resetLikely: true,
        reason:
          'This is a USB-Serial-JTAG chip, and the host opening the port resets these chips ' +
          'even with dtr:false, as seen on a XIAO ESP32-C3. Expect the log to start at a fresh boot.',
      };
    case 'native-usb':
      return {
        resetLikely: 'unknown',
        reason:
          'This is a native USB board, and the host opening the port can reset it regardless ' +
          'of DTR, depending on its firmware. Whether it restarts cannot be known in advance.',
      };
    case 'uart-bridge':
      return dtr === false
        ? {
            resetLikely: false,
            reason:
              'The board is behind a USB-to-UART bridge and DTR stayed low, so its auto-reset ' +
              'circuit is not triggered.',
          }
        : {
            resetLikely: true,
            reason:
              'The board is behind a USB-to-UART bridge, where DTR is usually wired to reset. ' +
              'Expect the log to start at a fresh boot, or pass dtr:false to avoid it.',
          };
    case 'unknown':
      return dtr === false
        ? {
            resetLikely: 'unknown',
            reason:
              'The USB identity of this port could not be read, so whether opening it resets ' +
              'the board cannot be known.',
          }
        : {
            resetLikely: true,
            reason:
              'Opening the port asserts DTR, which is usually wired to reset on boards with a ' +
              'USB-to-UART bridge. Expect the log to start at a fresh boot.',
          };
  }
}
