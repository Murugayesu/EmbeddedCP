/**
 * Explaining an ESP32 upload that failed because the flasher stub got no data.
 *
 * On a chip's own USB-Serial-JTAG (Espressif vendor id), esptool's stub upload
 * restarts the USB device under it and the port goes quiet. arduino-cli runs esptool
 * itself and reports only `exit status 2`, and this server cannot add `--no-stub` to
 * that command. `esp_flash` can, and does the same thing by itself on retry, so the
 * answer here is to say what happened and send the caller there.
 */

import { EmbeddedError } from '../../../core/errors.js';
import { samePort } from '../../../core/os/ports.js';
import { ESP_NATIVE_USB_VENDOR } from '../../espidf/ports.js';
import type { AdapterContext } from '../../types.js';

const STUB_SILENCE = /No serial data received|Unable to verify flash chip connection/;

const FLASH_OFFSETS =
  'bootloader at 0x0, partition table at 0x8000, boot_app0 at 0xe000 and the sketch at 0x10000 ' +
  '(arduino_compile lists the images)';

export async function explainEspStubSilence(
  err: unknown,
  ctx: AdapterContext,
  fqbn: string,
  port: string | undefined,
): Promise<unknown> {
  if (!(err instanceof EmbeddedError) || port === undefined) return err;
  if (!fqbn.toLowerCase().startsWith('esp32:')) return err;
  const evidence = STUB_SILENCE.exec(`${err.stderrTail ?? ''}\n${err.message}`)?.[0];
  if (evidence === undefined) return err;

  const ports = await ctx.enumerator.list({ refresh: true, includeAll: true }).catch(() => []);
  const entry = ports.find((p) => samePort(p.path, port));
  if (entry?.vendorId?.toLowerCase() !== ESP_NATIVE_USB_VENDOR) return err;

  return new EmbeddedError(
    'TOOL_FAILED',
    `The ESP32 on ${port} is on its own USB, and esptool's flasher stub got no serial data ("${evidence}"). Nothing was written.`,
    {
      hint: 'The stub restarts the chip’s USB device, which silences the port. esptool without the stub (--no-stub) works there, but arduino-cli gives this server no way to pass it.',
      remediation: [
        `Flash the compiled images with esp_flash and noStub: true: ${FLASH_OFFSETS}. Pass port ${port}.`,
        'Or put the chip in download mode by hand: hold BOOT, tap RESET, release BOOT, then call arduino_upload again.',
        'A board running MicroPython or other USB firmware is the usual case; a board already in download mode often works.',
      ],
      retryable: true,
      ...(err.stderrTail ? { stderrTail: err.stderrTail } : {}),
      details: {
        ...(err.details ?? {}),
        reason: 'esp-stub-silent',
        evidence,
        port,
        fqbn,
        // What arduino-cli itself said, which the explanation above replaces.
        cliMessage: err.message,
        ...(err.hint ? { cliHint: err.hint } : {}),
      },
      cause: err,
    },
  );
}
