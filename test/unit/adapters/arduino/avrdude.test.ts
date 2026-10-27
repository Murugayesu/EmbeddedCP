/**
 * Telling avrdude's failures apart.
 *
 * arduino-cli reports all of them as "exit status 1", so the uploader text in
 * the envelope is the only evidence. Every case here reads a fixture: the
 * Windows port-gone and port-busy cases are real captures from a UNO R3, the
 * rest are documented avrdude output marked synthetic in the fixture README.
 */

import { describe, expect, it } from 'vitest';
import {
  classifyAvrdude,
  normaliseUploaderText,
} from '../../../../src/adapters/arduino/avrdude.js';
import { win32Fixture } from './helpers.js';

/** The uploader's own streams, as the CLI wraps them in its failure envelope. */
function uploaderText(name: string): string {
  const envelope = JSON.parse(win32Fixture(name)) as {
    output?: { stdout?: string; stderr?: string };
  };
  return `${envelope.output?.stdout ?? ''}\n${envelope.output?.stderr ?? ''}`;
}

describe('classifyAvrdude on recorded Windows output', () => {
  it('reads "cannot find the file specified" as the board no longer being on that port', () => {
    const found = classifyAvrdude(uploaderText('upload-port-gone.stderr.json'), 'COM22');
    expect(found?.code).toBe('PORT_NOT_FOUND');
    expect(found?.kind).toBe('port-not-found');
    expect(found?.message).toContain('No device is connected on COM22');
    expect(found?.message).toContain('Nothing was written');
    expect(found?.remediation.join('\n')).toContain('no longer connected on COM22');
    expect(found?.remediation.join('\n')).toContain('Check the USB cable');
    expect(found?.remediation.join('\n')).toContain('port_list');
    expect(found?.evidence).toBe(
      'avrdude: ser_open(): can\'t open device "\\\\.\\COM22": The system cannot find the file specified.',
    );
  });

  it('names the port the caller used, not the \\\\.\\ device spelling avrdude printed', () => {
    const found = classifyAvrdude(uploaderText('upload-nonexistent-port.stderr.json'), 'COM250');
    expect(found?.code).toBe('PORT_NOT_FOUND');
    expect(found?.message).toContain('COM250');
    expect(found?.message).not.toContain('\\\\.\\');
  });

  it('recognises the same failure inside a compile --upload envelope, which also carries compiler output', () => {
    const found = classifyAvrdude(
      uploaderText('compile-upload-nonexistent-port.stderr.json'),
      'COM250',
    );
    expect(found?.code).toBe('PORT_NOT_FOUND');
  });

  it('reads "Access is denied" as another program holding the port, and says the holder cannot be named', () => {
    const found = classifyAvrdude(
      uploaderText('upload-port-busy-ide-monitor.stderr.json'),
      'COM22',
    );
    expect(found?.code).toBe('PORT_BUSY_EXTERNAL');
    expect(found?.retryable).toBe(true);
    expect(found?.hint).toContain('Windows does not say which program holds a COM port');
    const steps = found?.remediation.join('\n') ?? '';
    expect(steps).toContain('Arduino IDE Serial Monitor');
    expect(steps).toContain('Serial Plotter');
    expect(steps).toContain('PuTTY');
    expect(steps).toContain('another MCP host');
  });

  it('turns stk500 "not in sync" into FLASH_FAILED with board, port and serial-line advice', () => {
    const found = classifyAvrdude(
      uploaderText('upload-not-in-sync.synthetic.stderr.json'),
      'COM22',
    );
    expect(found?.code).toBe('FLASH_FAILED');
    expect(found?.kind).toBe('not-in-sync');
    const steps = found?.remediation.join('\n') ?? '';
    expect(steps).toContain('FQBN');
    expect(steps).toContain('COM22');
    expect(steps).toMatch(/serial line|pins 0 and 1/);
  });

  it('reports a read-back mismatch as VERIFY_FAILED and warns the image may be partial', () => {
    const found = classifyAvrdude(
      uploaderText('upload-verify-mismatch.synthetic.stderr.json'),
      'COM22',
    );
    expect(found?.code).toBe('VERIFY_FAILED');
    expect(found?.message).toContain('partly written');
  });
});

describe('classifyAvrdude on POSIX text [R]', () => {
  it('maps ENOENT, EBUSY and EACCES on a /dev path', () => {
    const open = (reason: string) =>
      classifyAvrdude(
        `avrdude: ser_open(): can't open device "/dev/ttyACM0": ${reason}`,
        '/dev/ttyACM0',
      );
    expect(open('No such file or directory')?.code).toBe('PORT_NOT_FOUND');
    expect(open('Device or resource busy')?.code).toBe('PORT_BUSY_EXTERNAL');
    expect(open('Device or resource busy')?.hint).toContain('lsof');
    expect(open('Permission denied')?.code).toBe('PERMISSION_DENIED');
    expect(open('Input/output error')?.code).toBe('PORT_OPEN_FAILED');
  });
});

describe('classifyAvrdude on output it does not recognise', () => {
  it('returns undefined, so the caller falls back to the CLI error rather than guessing', () => {
    expect(classifyAvrdude('', 'COM22')).toBeUndefined();
    expect(
      classifyAvrdude('Sketch uses 924 bytes (2%) of program storage space.', 'COM22'),
    ).toBeUndefined();
  });
});

describe('normaliseUploaderText', () => {
  it("drops avrdude's \\r\\r\\n line ends and arduino-cli's trailing blank lines", () => {
    expect(normaliseUploaderText('a\r\r\nb\r\n\r\n\r\n\r\nc\r\r\n\r\n')).toBe('a\nb\n\nc');
  });
});
