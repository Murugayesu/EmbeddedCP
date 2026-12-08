/**
 * Pure unit tests for `test/helpers/serial-port-holder.mjs` argument and port
 * normalization (no physical serial port opened).
 */

import { describe, expect, it } from 'vitest';
import { parseHolderArgs, toOpenPath } from '../helpers/serial-port-holder.mjs';

describe('serial-port-holder helper', () => {
  it('normalizes Windows COM ports to device-namespace paths', () => {
    expect(toOpenPath('COM4')).toBe('\\\\.\\COM4');
    expect(toOpenPath('com12')).toBe('\\\\.\\COM12');
    expect(toOpenPath('/dev/ttyACM0')).toBe('/dev/ttyACM0');
  });

  it('parses bounded hold arguments safely', () => {
    expect(parseHolderArgs(['--port', 'COM4', '--baud', '9600', '--max-hold-ms', '5000'])).toEqual({
      port: 'COM4',
      baud: 9600,
      maxHoldMs: 5000,
    });
    expect(parseHolderArgs(['--port', 'COM4', '--max-hold-ms', '9999999']).maxHoldMs).toBe(300_000);
  });
});
