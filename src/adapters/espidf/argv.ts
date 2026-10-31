/**
 * Argument vectors for idf.py and esptool.
 *
 * esptool 5 renamed its subcommands, three write-flash options and the reset
 * mode choices from underscores to hyphens. esptool 4 rejects the hyphenated
 * forms outright ("argument operation: invalid choice: 'write-flash'"); esptool
 * 5 still accepts the old ones but prints a deprecation warning per use. Both
 * verified against 4.12.0 (IDF 5.5.5 venv) and 5.0.0 (Arduino ESP32 core 3.3),
 * see test/fixtures/esptool. Everything here is written in the v5 spelling and
 * translated for v4, using explicit tables rather than a blanket replace,
 * because several v4 options (`--erase-all`, `--no-stub`, `--connect-attempts`)
 * were already hyphenated.
 *
 * Global options precede the subcommand in both versions.
 */

import { chipProfile } from './chips.js';

export type EsptoolDialect = 'v4' | 'v5';

export type EsptoolCommand = 'write-flash' | 'erase-flash' | 'flash-id' | 'chip-id' | 'read-mac';
export type BeforeReset = 'default-reset' | 'usb-reset' | 'no-reset';
export type AfterReset = 'hard-reset' | 'soft-reset' | 'no-reset' | 'watchdog-reset';

const V4_COMMAND: Record<EsptoolCommand, string> = {
  'write-flash': 'write_flash',
  'erase-flash': 'erase_flash',
  'flash-id': 'flash_id',
  'chip-id': 'chip_id',
  'read-mac': 'read_mac',
};

const V4_OPTION: Record<string, string> = {
  '--flash-mode': '--flash_mode',
  '--flash-freq': '--flash_freq',
  '--flash-size': '--flash_size',
};

/** The v4 reset-mode spelling; both versions use the same words. */
const v4Choice = (choice: string) => choice.replaceAll('-', '_');

export function dialectFor(version: string | undefined): EsptoolDialect {
  const major = Number.parseInt((version ?? '').split('.')[0] ?? '', 10);
  // An unreadable version is most likely a v4 `esptool.py` shim; v4 spellings
  // also still work on v5, only with a warning, so they are the safe default.
  return Number.isFinite(major) && major >= 5 ? 'v5' : 'v4';
}

export interface EsptoolConnection {
  port: string;
  /** Omitted means `auto`, which costs one extra round trip but never mismatches. */
  chip?: string;
  baud?: number;
  before?: BeforeReset;
  after?: AfterReset;
  noStub?: boolean;
}

export interface FlashImage {
  offset: number;
  file: string;
}

export interface FlashSettings {
  flashMode?: string;
  flashFreq?: string;
  flashSize?: string;
}

function connectionArgs(dialect: EsptoolDialect, c: EsptoolConnection): string[] {
  const args: string[] = [];
  if (c.chip) args.push('--chip', c.chip);
  args.push('--port', c.port);
  if (c.baud !== undefined) args.push('--baud', String(c.baud));
  if (c.before) args.push('--before', dialect === 'v4' ? v4Choice(c.before) : c.before);
  if (c.after) args.push('--after', dialect === 'v4' ? v4Choice(c.after) : c.after);
  if (c.noStub) args.push('--no-stub');
  return args;
}

function command(dialect: EsptoolDialect, name: EsptoolCommand): string {
  return dialect === 'v4' ? V4_COMMAND[name] : name;
}

function option(dialect: EsptoolDialect, name: string): string {
  return dialect === 'v4' ? (V4_OPTION[name] ?? name) : name;
}

export function hex(offset: number): string {
  return `0x${offset.toString(16)}`;
}

/**
 * `write-flash`. `--flash-*` settings are only passed when known: omitting them
 * makes esptool keep what the image header already says, which is right for a
 * binary someone else built.
 */
export function writeFlashArgv(
  dialect: EsptoolDialect,
  connection: EsptoolConnection,
  images: FlashImage[],
  settings: FlashSettings = {},
): string[] {
  const args = [...connectionArgs(dialect, connection), command(dialect, 'write-flash')];
  if (settings.flashMode) args.push(option(dialect, '--flash-mode'), settings.flashMode);
  if (settings.flashFreq) args.push(option(dialect, '--flash-freq'), settings.flashFreq);
  if (settings.flashSize) args.push(option(dialect, '--flash-size'), settings.flashSize);
  for (const image of [...images].sort((a, b) => a.offset - b.offset)) {
    args.push(hex(image.offset), image.file);
  }
  return args;
}

/** `erase-flash`. `--force` is never passed: it overrides the secure-boot safety check. */
export function eraseFlashArgv(dialect: EsptoolDialect, connection: EsptoolConnection): string[] {
  return [...connectionArgs(dialect, connection), command(dialect, 'erase-flash')];
}

/**
 * `flash-id`. Chosen over `chip-id` for the chip report because it is the one
 * command that prints the chip description, features, crystal, MAC and the
 * detected flash size in a single connection; `chip-id` adds only a number
 * most chips do not have.
 */
export function flashIdArgv(dialect: EsptoolDialect, connection: EsptoolConnection): string[] {
  return [...connectionArgs(dialect, connection), command(dialect, 'flash-id')];
}

export interface IdfProject {
  project: string;
  buildDir: string;
}

/** `-C` and `-B` are global options and must precede the action (verified, idf.py --help). */
function idfGlobal(p: IdfProject): string[] {
  return ['-C', p.project, '-B', p.buildDir];
}

export function idfBuildArgv(p: IdfProject): string[] {
  return [...idfGlobal(p), 'build'];
}

export function idfSetTargetArgv(p: IdfProject, target: string, preview: boolean): string[] {
  return [...idfGlobal(p), ...(preview ? ['--preview'] : []), 'set-target', target];
}

/**
 * `--preview` widens the list to the targets that need it, so the two calls
 * together say which is which. A global option: it exits before any project is
 * looked at.
 */
export function idfListTargetsArgv(preview: boolean): string[] {
  return [...(preview ? ['--preview'] : []), '--list-targets'];
}

/** `--format json2` and `--output-file` verified in `idf.py size --help` (5.5.5). */
export function idfSizeArgv(p: IdfProject, outputFile: string): string[] {
  return [...idfGlobal(p), 'size', '--format', 'json2', '--output-file', outputFile];
}

/**
 * The connection for the ROM-loader retry, or undefined when a retry would
 * override a choice the caller made: the ROM loader already in use, or
 * `no-reset` for a chip they are holding in download mode by hand.
 */
export function romLoaderConnection(c: EsptoolConnection): EsptoolConnection | undefined {
  if (c.noStub || c.before === 'no-reset') return undefined;
  // S2 and the classic ESP32 have no USB-Serial/JTAG, so `usb-reset` would be refused.
  const profile = chipProfile(c.chip);
  if (profile && !profile.usbJtagSerial) return undefined;
  return { ...c, before: 'usb-reset', noStub: true };
}
