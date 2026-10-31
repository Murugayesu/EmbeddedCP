/**
 * Telling every uploader's failures apart.
 *
 * Only three inputs here are real captures, marked in the test names and listed in
 * the fixture README: uploaders were run solely against a port confirmed not to
 * exist, because boards are attached to the capture machine. The rest of the
 * strings come from each tool's source, or from its installed binary by searching
 * the file, and so prove only that the classifier reads those words. [R]
 */

import { describe, expect, it } from 'vitest';
import { classifyUploader } from '../../../../src/adapters/arduino/uploaders.js';
import { win32Fixture } from './helpers.js';

function uploaderText(name: string): string {
  const envelope = JSON.parse(win32Fixture(name)) as {
    error?: string;
    output?: { stdout?: string; stderr?: string };
  };
  return `${envelope.output?.stdout ?? ''}\n${envelope.output?.stderr ?? ''}\n${envelope.error ?? ''}`;
}

describe('recorded output', () => {
  it('reads avrdude 8.0 "cannot open port", which the 6.3 pattern missed', () => {
    const found = classifyUploader(
      uploaderText('upload-nonexistent-port.avrdude8.stderr.json'),
      'COM250',
    );
    expect(found?.code).toBe('PORT_NOT_FOUND');
    expect(found?.uploader).toBe('avrdude');
    expect(found?.message).toContain('COM250');
    expect(found?.message).not.toContain('\\\\.\\');
  });

  it('still reads the avrdude 6.3 wording', () => {
    const found = classifyUploader(uploaderText('upload-nonexistent-port.stderr.json'), 'COM250');
    expect(found?.code).toBe('PORT_NOT_FOUND');
  });

  it('reads esptool 5.3.1 on a port that does not exist', () => {
    const found = classifyUploader(
      uploaderText('upload-nonexistent-port.esptool5.stderr.json'),
      'COM250',
    );
    expect(found).toMatchObject({ code: 'PORT_NOT_FOUND', uploader: 'esptool' });
    expect(found?.message).toContain('esptool could not open it');
  });

  it('reads arduino-cli stopping before any uploader when --protocol names a missing port', () => {
    const found = classifyUploader(
      uploaderText('upload-nonexistent-port.with-protocol.stderr.json'),
      'COM250',
    );
    expect(found).toMatchObject({ code: 'PORT_NOT_FOUND', uploader: 'arduino-cli' });
    expect(found?.message).toContain('no uploader was started');
  });
});

describe('avrdude 7 and 8 wording, from source at tags v7.3 and v8.0 [R]', () => {
  it('reads a busy port and a denied port on POSIX', () => {
    const open = (reason: string) =>
      classifyUploader(`Error: cannot open port /dev/ttyACM0: ${reason}`, '/dev/ttyACM0');
    expect(open('Device or resource busy')?.code).toBe('PORT_BUSY_EXTERNAL');
    expect(open('Permission denied')?.code).toBe('PERMISSION_DENIED');
    expect(open('No such file or directory')?.code).toBe('PORT_NOT_FOUND');
  });

  it('reads sync and verify failures without their old function-name prefixes', () => {
    expect(classifyUploader('Warning: attempt 1 of 10: not in sync: resp=0x00', 'COM5')?.kind).toBe(
      'not-in-sync',
    );
    expect(classifyUploader('Error: programmer is not responding', 'COM5')?.kind).toBe(
      'not-in-sync',
    );
    expect(classifyUploader('Warning: flash verification mismatch', 'COM5')?.code).toBe(
      'VERIFY_FAILED',
    );
  });
});

const CASES: Array<[string, string, string, RegExp]> = [
  [
    'esptool',
    'Wrong boot mode detected (0x13)! The chip needs to be in download mode.',
    'BOOT_MODE',
    /hold BOOT/i,
  ],
  [
    'esptool',
    'A fatal error occurred: Failed to connect to ESP32: No serial data received.',
    'BOOT_MODE',
    /hold BOOT/i,
  ],
  [
    'esptool',
    'A fatal error occurred: This chip is ESP32-S3, not ESP32. Wrong chip argument?',
    'BOARD_MISMATCH',
    /ESP32-S3/,
  ],
  [
    'esptool',
    'A fatal error occurred: Packet content transfer stopped (received 8 bytes)',
    'FLASH_FAILED',
    /UploadSpeed/,
  ],
  [
    'esptool',
    'A fatal error occurred: Unable to verify flash chip connection (timed out).',
    'FLASH_FAILED',
    /power/i,
  ],
  ['bossac', 'No device found on COM7', 'BOOT_MODE', /Double-tap RESET/],
  ['bossac', 'Verify failed\nPage errors: 2', 'VERIFY_FAILED', /Upload again/],
  ['bossac', 'SAM-BA operation failed', 'FLASH_FAILED', /Double-tap RESET/],
  ['bossac', 'Device unsupported', 'BOARD_MISMATCH', /FQBN/],
  [
    'dfu-util',
    'dfu-util: No DFU capable USB device available',
    'BOOT_MODE',
    /Double-tap the RESET/,
  ],
  [
    'dfu-util',
    "More than one DFU capable USB device found! Try `--list' and specify the serial number",
    'PORT_AMBIGUOUS',
    /only the intended board/,
  ],
  [
    'dfu-util',
    'Cannot open DFU device 2341:0369 found on devnum 4 (LIBUSB_ERROR_ACCESS)',
    'DRIVER_MISSING',
    /udev/,
  ],
  ['uf2conv', 'No drive to deploy.', 'BOOT_MODE', /Hold BOOTSEL/],
  [
    'picotool',
    'No accessible RP-series devices in BOOTSEL mode were found.',
    'BOOT_MODE',
    /Hold BOOTSEL/,
  ],
  [
    'picotool',
    'Device at bus 1 appears to be a RP2040 device in BOOTSEL mode, but picotool was unable to connect.',
    'DRIVER_MISSING',
    /Zadig/,
  ],
  [
    'stm32CubeProg',
    'STM32CubeProgrammer not found (STM32_Programmer_CLI).',
    'TOOLCHAIN_NOT_FOUND',
    /st\.com/,
  ],
  [
    'massStorageCopy',
    'NODE_F401RE not found. Please ensure the device is correctly connected.',
    'BOOT_MODE',
    /ST-Link/,
  ],
  ['stm32CubeProg', 'Error: No STM32 target found!', 'TARGET_NOT_FOUND', /BOOT0/],
  ['teensy', 'Is the Teensy Loader application running?', 'TOOL_FAILED', /Teensy Loader/],
  ['teensy', 'Unable to open device (hint: try -w option)', 'BOOT_MODE', /Press the button/],
  ['teensy', 'error writing to Teensy', 'FLASH_FAILED', /button/],
  [
    'nrfutil',
    'No data received on serial port. Not able to proceed.',
    'BOOT_MODE',
    /Double-tap RESET/,
  ],
  ['nrfutil', 'Failed to upgrade target. Error is: timed out', 'FLASH_FAILED', /Double-tap RESET/],
];

describe('each uploader, from source or the installed binary [R]', () => {
  it.each(CASES)('%s: %s', (uploader, text, code, step) => {
    const found = classifyUploader(text, 'COM7');
    expect(found).toMatchObject({ uploader, code });
    expect(found?.remediation.join('\n')).toMatch(step);
    expect(found?.evidence.length).toBeGreaterThan(0);
  });

  it('says a failed write may leave a partial image, and a failed connection left nothing', () => {
    expect(classifyUploader('error writing to Teensy', 'COM7')?.message).toContain(
      'partly written',
    );
    expect(classifyUploader('No drive to deploy.', undefined)?.message).toContain(
      'Nothing was written',
    );
  });

  it('classifies an esptool port failure by the reason it gives, not its opening words', () => {
    const open = (reason: string) =>
      classifyUploader(
        `Could not open COM7, the port is busy or doesn't exist.\n(${reason})`,
        'COM7',
      );
    expect(
      open("could not open port 'COM7': PermissionError(13, 'Access is denied.', None, 5)")?.code,
    ).toBe('PORT_BUSY_EXTERNAL');
    expect(open('[Errno 13] could not open port /dev/ttyUSB0: Permission denied')?.code).toBe(
      'PERMISSION_DENIED',
    );
    expect(open('Could not exclusively lock port /dev/ttyUSB0')?.code).toBe('PORT_BUSY_EXTERNAL');
  });

  it('speaks of the board, not a missing variable, for an upload that took no port', () => {
    const found = classifyUploader('No data received on serial port.', undefined);
    expect(found?.message).toContain('the board');
    expect(found?.message).not.toContain('undefined');
  });
});

describe('text it does not recognise', () => {
  it('returns undefined, so the caller falls back to the raw error rather than guessing', () => {
    expect(classifyUploader('', 'COM7')).toBeUndefined();
    expect(classifyUploader('Sketch uses 924 bytes.', 'COM7')).toBeUndefined();
  });
});
