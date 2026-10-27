import { describe, expect, it } from 'vitest';
import {
  parseDeviceInfo,
  parseDownload,
  parseFirmware,
  parseOptionBytes,
  parseProbeList,
  readoutProtection,
} from '../../../../src/adapters/stm32/parse.js';
import {
  parseCubeIdeVersion,
  parseProgrammerVersion,
} from '../../../../src/adapters/stm32/specs.js';
import { cliFixture, DONGLE_SN, ideFixture, NUCLEO_SN } from './helpers.js';

describe('version probes', () => {
  it('reads 2.22.0 from the real --version output, CRLF and trailing space included', () => {
    expect(parseProgrammerVersion(cliFixture('version.stdout.txt'))).toBe('2.22.0');
  });

  it('reads the STM32CubeIDE version from the install path in the real headless usage text', () => {
    expect(parseCubeIdeVersion(ideFixture('help-usage.stdout.txt'))).toBe('1.19.0');
  });
});

describe('parseProbeList', () => {
  it('reports none detected, and no probes, for the real 2.22.0 output with nothing attached', () => {
    expect(parseProbeList(cliFixture('list-stlink-no-probe.stdout.txt'))).toEqual({
      probes: [],
      noneDetected: true,
    });
    expect(parseProbeList(cliFixture('list-no-probe.stdout.txt')).probes).toEqual([]);
  });

  it('never mistakes the UART section of a bare -l for a probe', () => {
    const listing = parseProbeList(cliFixture('list-no-probe.stdout.txt'));
    expect(listing.probes).toHaveLength(0);
  });

  it('parses a Nucleo with serial, firmware, board name and access port', () => {
    const [probe] = parseProbeList(cliFixture('list-stlink-nucleo.synthetic.txt')).probes;
    expect(probe).toMatchObject({
      index: 0,
      serial: NUCLEO_SN,
      boardName: 'NUCLEO-F401RE',
      accessPort: 2,
      firmware: { raw: 'V2J45M31', generation: 2, debugVersion: 45, hasVcp: true },
    });
  });

  it('keeps two probes apart and leaves a standalone dongle without a board name', () => {
    const { probes } = parseProbeList(cliFixture('list-stlink-two-probes.synthetic.txt'));
    expect(probes.map((p) => p.serial)).toEqual([NUCLEO_SN, DONGLE_SN]);
    expect(probes[1]?.boardName).toBeUndefined();
    expect(probes[1]?.firmware?.hasVcp).toBe(false);
  });
});

describe('parseFirmware', () => {
  it.each([
    ['V2J45M31', 2, 45, true],
    ['V2J37S7', 2, 37, false],
    ['V3J15M7', 3, 15, true],
    ['V3J7B5S1', 3, 7, true],
  ])('decodes %s', (raw, generation, debugVersion, hasVcp) => {
    expect(parseFirmware(raw)).toEqual({ raw, generation, debugVersion, hasVcp });
  });

  it('keeps an unrecognised string verbatim without guessing', () => {
    expect(parseFirmware('weird')).toEqual({ raw: 'weird' });
  });
});

describe('parseDeviceInfo', () => {
  it('reads the connection banner of a Nucleo-F401RE', () => {
    const info = parseDeviceInfo(cliFixture('connect-nucleo-f401-ob.synthetic.txt'));
    expect(info).toMatchObject({
      probeSerial: NUCLEO_SN,
      board: 'NUCLEO-F401RE',
      voltage: 3.26,
      swdFrequencyKHz: 4000,
      connectMode: 'Hot Plug',
      deviceId: '0x433',
      revision: 'Rev A',
      deviceName: 'STM32F401xD/E',
      flashSizeBytes: 512 * 1024,
      cpu: 'Cortex-M4',
    });
  });

  it('does not take the indented option-byte lines for device fields', () => {
    const info = parseDeviceInfo(cliFixture('connect-nucleo-f401-ob.synthetic.txt'));
    expect(info.fields).not.toHaveProperty('RDP');
    expect(info.fields).not.toHaveProperty('Bank');
  });

  it('treats a board of -- as no board, as a standalone dongle reports', () => {
    const info = parseDeviceInfo(cliFixture('connect-bluepill-rdp1-ob.synthetic.txt'));
    expect(info.board).toBeUndefined();
    expect(info.flashSizeBytes).toBe(64 * 1024);
  });

  it('keeps the voltage of a failed connect, which is what says the target is unpowered', () => {
    expect(parseDeviceInfo(cliFixture('connect-no-target.synthetic.txt')).voltage).toBe(0);
  });
});

describe('option bytes and readout protection', () => {
  it('reads RDP level 0 and the rest of the option bytes', () => {
    const bytes = parseOptionBytes(cliFixture('connect-nucleo-f401-ob.synthetic.txt'));
    expect(bytes.map((b) => b.name)).toEqual([
      'RDP',
      'BOR_LEV',
      'WDG_SW',
      'nRST_STOP',
      'nRST_STDBY',
      'SPRMOD',
      'nWRP0',
      'nWRP1',
    ]);
    expect(readoutProtection(bytes)).toEqual({
      level: 0,
      raw: '0xAA',
      description: 'Level 0, no protection',
    });
  });

  it('takes the level from the CLI wording when it gives one', () => {
    const bytes = parseOptionBytes(cliFixture('connect-bluepill-rdp1-ob.synthetic.txt'));
    expect(readoutProtection(bytes)?.level).toBe(1);
  });

  it.each([
    ['0xAA', 0],
    ['0xA5', 0],
    ['0xCC', 2],
    ['0xBB', 1],
    ['0x00', 1],
  ])('falls back to the byte value: RDP %s is level %d', (value, level) => {
    expect(readoutProtection([{ name: 'RDP', value }])?.level).toBe(level);
  });

  it('reports nothing when there is no RDP byte rather than guessing level 0', () => {
    expect(readoutProtection([{ name: 'BOR_LEV', value: '0x3' }])).toBeUndefined();
  });
});

describe('parseDownload', () => {
  it('sees a verified download and a software reset', () => {
    expect(parseDownload(cliFixture('flash-elf-ok.synthetic.txt'))).toEqual({
      verified: true,
      resetPerformed: true,
      elapsed: '00:00:00.393',
      sizeText: '5.72 KB',
      address: '0x08000000',
    });
  });

  it('does not claim verification when the read-back failed', () => {
    expect(parseDownload(cliFixture('flash-verify-failed.synthetic.txt')).verified).toBe(false);
  });
});
