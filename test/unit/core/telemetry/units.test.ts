import { describe, expect, it } from 'vitest';
import { isUnit, splitValueToken } from '../../../../src/core/telemetry/units.js';

describe('isUnit', () => {
  it.each([
    'V',
    'mV',
    'µA',
    'μA',
    'kHz',
    'MΩ',
    'kohm',
    'pF',
    'hPa',
    'kPa',
    'kB',
    'ms',
    'µs',
    'min',
    'cm',
    'C',
    '°C',
    'degF',
    'c',
    'mv',
    'khz',
    'rad/s',
    '°/s',
    'RPM',
    '%',
    '%RH',
    'dBm',
    'mmHg',
    'km/h',
    'm/s2',
    'm/s^2',
    'm/s²',
    'kWh',
    'mAh',
    'µg/m3',
    'KB',
    'L/min',
  ])('accepts %s', (unit) => {
    expect(isUnit(unit)).toBe(true);
  });

  it.each([
    'a',
    'in',
    'bytes',
    'items',
    'errors',
    'retries',
    'sensors',
    '',
    'v ',
    'Mv',
    'mB',
    'KHZ',
  ])('rejects %j, so ordinary words and wrong case stay log text', (token) => {
    expect(isUnit(token)).toBe(false);
  });
});

describe('splitValueToken', () => {
  it('lets the exponent win over a trailing unit', () => {
    expect(splitValueToken('1.5e3')).toEqual({ value: '1.5e3', rest: '' });
    expect(splitValueToken('1e3V')).toEqual({ value: '1e3', rest: 'V' });
    expect(splitValueToken('5eV')).toEqual({ value: '5', rest: 'eV' });
  });

  it('splits null tokens from their unit', () => {
    expect(splitValueToken('-inf')).toEqual({ value: '-inf', rest: '' });
    expect(splitValueToken('NaNV')).toEqual({ value: 'NaN', rest: 'V' });
  });

  it('returns undefined for text with no leading value', () => {
    expect(splitValueToken('V')).toBeUndefined();
    expect(splitValueToken('')).toBeUndefined();
  });
});
