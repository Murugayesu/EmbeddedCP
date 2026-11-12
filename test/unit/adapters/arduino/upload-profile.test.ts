/**
 * Which uploaders may run with no port.
 *
 * Every case reads the properties a real core reported through `board details`,
 * because this is the check that decides whether an upload can write to a device
 * nobody named. esptool is the case that must never slip through: a port-free
 * upload would let it auto-detect, and its main recipe line has no port in it.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseBuildProperties } from '../../../../src/adapters/arduino/chip/board.js';
import { avrdudeEffects, uploadProfile } from '../../../../src/adapters/arduino/upload-profile.js';
import { coreProps } from './helpers.js';

function profile(name: string) {
  return uploadProfile(parseBuildProperties(coreProps(name)).properties);
}

describe('what an avrdude recipe does besides writing the sketch', () => {
  it("finds the erase and three fuse writes in the Nano Every's stock upload recipe", () => {
    expect(profile('arduino_megaavr_nona4809').uploadEffects).toEqual({
      erasesChip: true,
      writes: ['fuse2', 'fuse5', 'fuse8'],
    });
  });

  it.each(['arduino_avr_uno', 'arduino_avr_leonardo'])(
    'finds nothing beyond the sketch for %s, whose recipe passes -D',
    (name) => {
      expect(profile(name).uploadEffects).toEqual({ erasesChip: false, writes: [] });
    },
  );

  it('reads nothing for an uploader that is not avrdude', () => {
    expect(profile('esp32_esp32_esp32').uploadEffects).toBeUndefined();
  });

  it("reads the UNO's programmer recipe as a chip erase, because it has no -D", () => {
    const details = JSON.parse(
      readFileSync(
        new URL(
          '../../../fixtures/arduino-cli/1.5.1/darwin/board-details-uno.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { build_properties: string[] };
    const key = 'tools.avrdude.program.pattern=';
    const pattern = details.build_properties.find((p) => p.startsWith(key))?.slice(key.length);
    expect(pattern).toBeDefined();
    expect(avrdudeEffects(pattern ?? '')).toEqual({ erasesChip: true, writes: [] });
  });

  it('reads a spaced -U, and every memory other than flash', () => {
    const recipe = 'avrdude -D -U flash:w:a.hex:i -U eeprom:w:b.eep:i "-Ulock:w:0x0F:m"';
    expect(avrdudeEffects(recipe)).toEqual({ erasesChip: false, writes: ['eeprom', 'lock'] });
  });
});

describe('uploadProfile from recorded board properties', () => {
  it.each([
    'arduino_avr_uno',
    'arduino_avr_leonardo',
    'arduino_megaavr_nona4809',
    'arduino_samd_mkr1000',
    'arduino_renesas_uno_unor4wifi',
    'esp8266_esp8266_nodemcuv2',
    'esp32_esp32_esp32',
    'esp32_esp32_esp32s3',
    'rp2040_rp2040_rpipico',
    'teensy_avr_teensy41',
  ])('refuses to treat %s as portless', (name) => {
    expect(profile(name).portless).toBe(false);
  });

  it('finds the port esp32 keeps in pattern_args, outside its main upload pattern', () => {
    const raw = parseBuildProperties(coreProps('esp32_esp32_esp32'));
    expect(raw.properties.get('tools.esptool_py.upload.pattern')).not.toContain('serial.port');
    expect(profile('esp32_esp32_esp32').usesPort).toBe(true);
  });

  it.each([
    ['arduino_renesas_uno_minima', 'dfu-util'],
    ['STMicroelectronics_stm32_Nucleo_64_pnum_NUCLEO_F401RE', 'massStorageCopy'],
    ['STMicroelectronics_stm32_GenF1_pnum_BLUEPILL_F103C8', 'stm32CubeProg'],
  ])('lets %s run without a port, because %s selects its own target', (name, tool) => {
    expect(profile(name)).toMatchObject({ tool, usesPort: false, portless: true });
  });

  it('refuses a tool it does not know, even if nothing mentions a port', () => {
    const made = uploadProfile(
      new Map([
        ['upload.tool', 'brand-new-uploader'],
        ['tools.brand-new-uploader.upload.pattern', '"{cmd}" "{build.path}/x.bin"'],
      ]),
    );
    expect(made).toMatchObject({ usesPort: false, portless: false });
  });

  it('refuses a self-targeting tool once a port shows up in upload.options', () => {
    const made = uploadProfile(
      new Map([
        ['upload.tool', 'stm32CubeProg'],
        ['upload.options', '-s {serial.port.file}'],
        ['tools.stm32CubeProg.upload.pattern', 'sh "{path}/{cmd}" {upload.options}'],
      ]),
    );
    expect(made.portless).toBe(false);
  });

  it('never treats a board with no readable upload tool as portless', () => {
    expect(uploadProfile(new Map()).portless).toBe(false);
  });

  it.each([
    ['arduino_avr_uno', false],
    ['arduino_avr_leonardo', true],
    ['arduino_samd_mkr1000', true],
    ['rp2040_rp2040_rpipico', true],
    ['esp8266_esp8266_nodemcuv2', true],
    ['esp32_esp32_esp32s3', false],
  ])('knows whether %s can come back on another port', (name, moves) => {
    expect(profile(name).portMayChange).toBe(moves);
  });

  it('reads which image each recipe flashes, application first', () => {
    expect(profile('arduino_avr_uno').imageExtensions[0]).toBe('.hex');
    expect(profile('arduino_samd_mkr1000').imageExtensions[0]).toBe('.bin');
    expect(profile('arduino_renesas_uno_minima').imageExtensions[0]).toBe('.bin');
    expect(profile('rp2040_rp2040_rpipico').imageExtensions[0]).toBe('.uf2');
    expect(profile('esp32_esp32_esp32s3').imageExtensions[0]).toBe('.bin');
    expect(profile('esp8266_esp8266_nodemcuv2').imageExtensions[0]).toBe('.bin');
  });
});
