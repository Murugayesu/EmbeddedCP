/**
 * Which library provides a header, judged against what the index really holds.
 *
 * The searches are recorded from the real library index, because the index is the
 * surprise here: the obvious rule, trusting a library that declares the header,
 * picks the wrong library for Servo.h.
 */

import { describe, expect, it } from 'vitest';
import type { HeaderPlan } from '../../../../src/adapters/arduino/library-resolve.js';
import {
  architectureOf,
  planHeader,
  searchFailedPlan,
  searchQueries,
} from '../../../../src/adapters/arduino/library-resolve.js';
import type { LibraryCandidate, RawLibSearch } from '../../../../src/adapters/arduino/wire.js';
import { toLibraryCandidates } from '../../../../src/adapters/arduino/wire.js';
import { fixture } from './helpers.js';

const hits = (...names: string[]): LibraryCandidate[] =>
  names.flatMap((name) => toLibraryCandidates(JSON.parse(fixture(name)) as RawLibSearch));

const lib = (name: string, extra: Partial<LibraryCandidate> = {}): LibraryCandidate => ({
  name,
  version: '1.0.0',
  types: ['Contributed'],
  architectures: ['*'],
  providesIncludes: [],
  dependencies: [],
  ...extra,
});

const NONE: ReadonlySet<string> = new Set();
const SERVO = ['lib-search-provides-servo.json', 'lib-search-name-servo.json'];
const LCD = [
  'lib-search-provides-liquidcrystal-i2c.json',
  'lib-search-name-liquidcrystal-i2c.json',
];
const DHT = ['lib-search-provides-dht.json', 'lib-search-name-dht.json'];

describe('against the real index', () => {
  it('chooses the official Servo library, which does not even declare Servo.h', () => {
    const plan = planHeader('Servo.h', 'avr', hits(...SERVO), NONE);
    expect(plan.status).toBe('resolved');
    expect(plan.install).toBe('Servo@1.3.0');
    expect(plan.candidates[0]).toMatchObject({
      name: 'Servo',
      official: true,
      why: 'official library named after the header',
    });
    expect(plan.question).toBeUndefined();
  });

  it('shows the libraries that declare Servo.h as lesser candidates', () => {
    const plan = planHeader('Servo.h', 'avr', hits(...SERVO), NONE);
    const declared = plan.candidates.filter((c) => c.why === 'declares the header');
    expect(declared.length).toBeGreaterThan(0);
    expect(plan.candidates.length).toBeLessThanOrEqual(5);
  });

  it('leaves the official Servo out on a board it does not support, and says so', () => {
    const plan = planHeader('Servo.h', 'esp32', hits(...SERVO), NONE);
    expect(plan.unsupported).toContain('Servo');
    expect(plan.install).not.toBe('Servo@1.3.0');
    expect(plan.candidates.map((c) => c.name)).not.toContain('Servo');
  });

  it('asks about LiquidCrystal_I2C.h, which two separate libraries are named after', () => {
    const plan = planHeader('LiquidCrystal_I2C.h', 'avr', hits(...LCD), NONE);
    expect(plan.status).toBe('ambiguous');
    expect(plan.install).toBeUndefined();
    expect(plan.question).toContain('LiquidCrystal I2C, LiquidCrystal_I2C.');
  });

  it('asks about DHT.h, and offers the library people usually mean', () => {
    // Nothing is named DHT, and DHTlib and myDHT declare dht.h, which is another
    // file on a case-sensitive disk, so all of this is only a suggestion.
    const plan = planHeader('DHT.h', 'avr', hits(...DHT), NONE);
    expect(plan.status).toBe('unresolved');
    expect(plan.install).toBeUndefined();
    expect(plan.candidates.map((c) => c.name)).toContain('DHT sensor library');
    expect(plan.question).toContain('DHT sensor library');
  });
});

describe('dependencies', () => {
  it('reads what the real index says a library brings with it', () => {
    const dht = hits(...DHT).find((c) => c.name === 'DHT sensor library');
    expect(dht?.dependencies).toEqual(['Adafruit Unified Sensor']);
  });

  it('shows them on the candidate being approved', () => {
    const libs = [lib('Thing', { dependencies: ['Helper'] })];
    const result = planHeader('Thing.h', 'avr', libs, NONE);
    expect(result.candidates[0]?.dependencies).toEqual(['Helper']);
  });

  it('leaves the field off a library with none', () => {
    const result = planHeader('Thing.h', 'avr', [lib('Thing')], NONE);
    expect(Object.keys(result.candidates[0] ?? {})).not.toContain('dependencies');
  });
});

describe('searchFailedPlan', () => {
  it('asks rather than decides, and names the reason', () => {
    const plan = searchFailedPlan('Servo.h', 'output too large');
    expect(plan.status).toBe('unresolved');
    expect(plan.install).toBeUndefined();
    expect(plan.question).toContain('output too large');
  });
});

describe('a header in another alphabet', () => {
  it('searches and matches its letters', () => {
    expect(searchQueries('Größe_Sensor.h')).toEqual([
      'provides:Größe_Sensor.h',
      'name:Größe name:Sensor',
    ]);
    expect(planHeader('Größe.h', 'avr', [lib('Größe')], NONE).install).toBe('Größe@1.0.0');
  });
});

describe('ranking', () => {
  const plan = (header: string, ...libs: LibraryCandidate[]): HeaderPlan =>
    planHeader(header, 'avr', libs, NONE);

  it('puts a library named after the header above one that only declares it', () => {
    // As in the real index, where an MQTT wrapper is the only one declaring this.
    const result = plan(
      'ArduinoJson.h',
      lib('EasyMQTT', { providesIncludes: ['ArduinoJson.h'] }),
      lib('ArduinoJson'),
    );
    expect(result.install).toBe('ArduinoJson@1.0.0');
  });

  it('matches a name written with spaces where the header has underscores', () => {
    expect(plan('Some_Sensor.h', lib('Some Sensor')).install).toBe('Some Sensor@1.0.0');
  });

  it('accepts one library declaring the header when nothing is named after it', () => {
    const declares = lib('Adafruit Unified Sensor', { providesIncludes: ['Adafruit_Sensor.h'] });
    expect(plan('Adafruit_Sensor.h', declares).status).toBe('resolved');
  });

  it('lets an official library settle a tie among those declaring a header', () => {
    const result = plan(
      'Thing.h',
      lib('Other', { providesIncludes: ['Thing.h'] }),
      lib('Official', { providesIncludes: ['Thing.h'], types: ['Arduino'] }),
    );
    expect(result.install).toBe('Official@1.0.0');
  });

  it('never installs on a similar name alone, even as the only candidate', () => {
    const result = plan('Thing.h', lib('ThingHelpers'));
    expect(result.status).toBe('unresolved');
    expect(result.install).toBeUndefined();
    expect(result.candidates.map((c) => c.name)).toEqual(['ThingHelpers']);
    expect(result.question).toContain('ThingHelpers');
  });

  it('says so when nothing matches at all', () => {
    const result = plan('Nothing.h');
    expect(result.status).toBe('unresolved');
    expect(result.candidates).toEqual([]);
    expect(result.question).toContain('Nothing.h');
  });

  it('does not reinstall what is present, and asks why the build still cannot find it', () => {
    const result = planHeader('Servo.h', 'avr', [lib('Servo')], new Set(['Servo']));
    expect(result.status).toBe('already_installed');
    expect(result.install).toBeUndefined();
    expect(result.question).toContain('already installed');
  });

  it('counts one library found by both searches once', () => {
    const both = lib('Servo', { providesIncludes: ['Servo.h'] });
    expect(plan('Servo.h', both, both).status).toBe('resolved');
  });

  it('installs without a version when the index gave none', () => {
    const { version: _omitted, ...bare } = lib('Servo');
    expect(plan('Servo.h', bare).install).toBe('Servo');
  });

  it.each([
    [['*'], true],
    [['all'], true],
    [[], true],
    [['AVR'], true],
    [['samd'], false],
  ])('treats architectures %j as usable: %s', (architectures, usable) => {
    const result = plan('Servo.h', lib('Servo', { architectures }));
    expect(result.install !== undefined).toBe(usable);
  });

  it('says only other boards are served when every fit is unsupported', () => {
    const result = plan('Servo.h', lib('Servo', { architectures: ['samd'] }));
    expect(result.status).toBe('unresolved');
    expect(result.unsupported).toEqual(['Servo']);
    expect(result.question).toContain('other boards');
  });
});

describe('searchQueries', () => {
  it('asks for what declares the header and what is named like it', () => {
    expect(searchQueries('Servo.h')).toEqual(['provides:Servo.h', 'name:Servo']);
  });

  it('splits a name into words, since libraries are often named with spaces', () => {
    expect(searchQueries('LiquidCrystal_I2C.h')).toEqual([
      'provides:LiquidCrystal_I2C.h',
      'name:LiquidCrystal name:I2C',
    ]);
  });

  it('uses the file name of a header included through a folder', () => {
    expect(searchQueries('driver/ledc.h')).toEqual(['provides:ledc.h', 'name:ledc']);
  });

  it('handles the .hpp form the compiler reports', () => {
    expect(searchQueries('Foo.hpp')[1]).toBe('name:Foo');
  });

  it('keeps every query behind a qualifier, so none can read as a flag', () => {
    for (const query of searchQueries('-rf.h')) expect(query.startsWith('-')).toBe(false);
  });

  it('skips the name search for a header with no letters or digits in its name', () => {
    expect(searchQueries('_.h')).toEqual(['provides:_.h']);
  });
});

describe('architectureOf', () => {
  it('reads the middle of an FQBN', () => {
    expect(architectureOf('arduino:avr:uno')).toBe('avr');
    expect(architectureOf('esp32:esp32:XIAO_ESP32C3:CDCOnBoot=cdc')).toBe('esp32');
  });
});
