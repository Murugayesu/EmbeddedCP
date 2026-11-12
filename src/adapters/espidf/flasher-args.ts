/**
 * Reading a built project's `flasher_args.json` into a flash plan.
 *
 * ESP-IDF writes this file on every build (verified, 5.5.5): the image offsets
 * and files, the flash mode/size/frequency, and the chip and reset modes, all in
 * esptool 4 spelling. Flashing from it with esptool directly, rather than
 * `idf.py flash`, keeps the port lease to the write itself (`idf.py flash`
 * rebuilds first, which would hold a monitor suspended for minutes), needs no
 * ESP-IDF environment, and gives a dry run the exact offsets and files.
 *
 * Anything that would engage flash encryption, secure boot or another eFuse-burning
 * feature is refused: this server never drives those features. The images say nothing
 * about it. The first plaintext flash of such a build lists every image as
 * `encrypted: "false"`, and it is the bootloader on the board's first boot that burns
 * the eFuses, for good. So the build's own configuration is read too.
 */

import type path from 'node:path';
import { EmbeddedError } from '../../core/errors.js';
import type { AfterReset, BeforeReset, FlashImage, FlashSettings } from './argv.js';
import type { IdfFs } from './files.js';
import { readIfPresent } from './files.js';

export interface FlashPlan {
  chip?: string;
  images: Array<FlashImage & { bytes: number }>;
  settings: FlashSettings;
  before?: BeforeReset;
  after?: AfterReset;
  noStub: boolean;
  /** The file the plan was read from. */
  source: string;
}

interface RawFlasherArgs {
  write_flash_args?: unknown;
  flash_files?: unknown;
  extra_esptool_args?: unknown;
  [part: string]: unknown;
}

const SETTING: Record<string, keyof FlashSettings> = {
  '--flash_mode': 'flashMode',
  '--flash-mode': 'flashMode',
  '--flash_freq': 'flashFreq',
  '--flash-freq': 'flashFreq',
  '--flash_size': 'flashSize',
  '--flash-size': 'flashSize',
};

const SAFE_VALUE = /^[A-Za-z0-9.-]+$/;

export function parseOffset(raw: string | number): number | undefined {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
  const t = raw.trim();
  if (!/^(0x[0-9a-fA-F]+|\d+)$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * An offset a person or model typed. Unlike `parseOffset`, this insists on the
 * `0x` prefix: `8000` nearly always means 0x8000, the partition table, and
 * reading it as decimal would write the image to the wrong place without a word.
 */
export function parseHexOffset(raw: string): number | undefined {
  const t = raw.trim();
  return /^0x[0-9a-fA-F]+$/.test(t) ? parseOffset(t) : undefined;
}

export async function loadFlashPlan(
  buildDir: string,
  files: IdfFs,
  pathApi: path.PlatformPath,
): Promise<FlashPlan> {
  const source = pathApi.join(buildDir, 'flasher_args.json');
  const text = await readIfPresent(files, source);
  if (text === undefined) {
    throw new EmbeddedError('ARTIFACT_INVALID', `No flasher_args.json in ${buildDir}.`, {
      hint: 'The project has not been built yet, or was built into a different directory.',
      remediation: [
        'Build it first with esp_build.',
        'If it was built with a custom build directory, pass that as `buildDir`.',
      ],
      details: { expected: source },
    });
  }
  let raw: RawFlasherArgs;
  try {
    raw = JSON.parse(text) as RawFlasherArgs;
  } catch {
    throw invalid(source, 'it is not valid JSON');
  }

  for (const [name, part] of Object.entries(raw)) {
    if (
      typeof part === 'object' &&
      part !== null &&
      (part as { encrypted?: unknown }).encrypted === 'true'
    ) {
      throw new EmbeddedError(
        'NEVER_ALLOWED',
        `The ${name} image is marked for flash encryption, which this server does not drive.`,
        {
          remediation: [
            'Flash encrypted projects with `idf.py encrypted-flash` in an ESP-IDF terminal, deliberately.',
          ],
          details: { source },
        },
      );
    }
  }

  const settings: FlashSettings = {};
  const args = Array.isArray(raw.write_flash_args) ? (raw.write_flash_args as unknown[]) : [];
  for (let i = 0; i < args.length; i++) {
    const flag = String(args[i]);
    const key = SETTING[flag];
    const value = args[i + 1];
    if (!key || typeof value !== 'string' || !SAFE_VALUE.test(value)) {
      throw new EmbeddedError(
        flag.includes('encrypt') || flag === '--force' ? 'NEVER_ALLOWED' : 'ARTIFACT_INVALID',
        `flasher_args.json asks esptool for \`${flag}\`, which this server does not pass on.`,
        {
          remediation: ['Flash this project with `idf.py flash` in an ESP-IDF terminal.'],
          details: { source, writeFlashArgs: args },
        },
      );
    }
    settings[key] = value;
    i++;
  }

  await assertNoEfuseBurning(buildDir, files, pathApi);

  if (typeof raw.flash_files !== 'object' || raw.flash_files === null) {
    throw invalid(source, 'it lists no flash_files');
  }
  const images: FlashPlan['images'] = [];
  for (const [offsetText, relative] of Object.entries(raw.flash_files as Record<string, unknown>)) {
    const offset = parseOffset(offsetText);
    if (offset === undefined || typeof relative !== 'string') {
      throw invalid(source, `the entry ${offsetText} is not an offset and a file`);
    }
    const file = pathApi.resolve(buildDir, relative);
    const rel = pathApi.relative(buildDir, file);
    if (rel === '..' || rel.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(rel)) {
      throw invalid(source, `${relative} points outside the build directory`);
    }
    const stat = await files.stat(file);
    if (!stat?.isFile) {
      throw new EmbeddedError('ARTIFACT_INVALID', `${file} is missing; the build is incomplete.`, {
        remediation: ['Rebuild with esp_build, then flash again.'],
        details: { source, file },
      });
    }
    images.push({ offset, file, bytes: stat.size });
  }
  if (images.length === 0) throw invalid(source, 'it lists no flash_files');

  const plan: FlashPlan = { images, settings, noStub: false, source };
  const extra = raw.extra_esptool_args as
    | { chip?: unknown; before?: unknown; after?: unknown; stub?: unknown }
    | undefined;
  if (typeof extra?.chip === 'string' && /^esp[a-z0-9]+$/.test(extra.chip)) plan.chip = extra.chip;
  const before = canonicalReset(extra?.before, ['default-reset', 'usb-reset', 'no-reset']);
  if (before) plan.before = before as BeforeReset;
  const after = canonicalReset(extra?.after, [
    'hard-reset',
    'soft-reset',
    'no-reset',
    'watchdog-reset',
  ]);
  if (after) plan.after = after as AfterReset;
  if (extra?.stub === false) plan.noStub = true;
  return plan;
}

function canonicalReset(value: unknown, allowed: string[]): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.replaceAll('_', '-');
  return allowed.includes(v) ? v : undefined;
}

/**
 * Options whose first boot burns eFuses that cannot be reset. `sdkconfig.json` writes
 * them without the `CONFIG_` prefix; both spellings are read. [R] Names from ESP-IDF's
 * Kconfig and security documentation; no secured build has been read here.
 */
const EFUSE_BURNING = [
  'SECURE_FLASH_ENC_ENABLED',
  'SECURE_BOOT',
  'SECURE_BOOT_V1_ENABLED',
  'SECURE_BOOT_V2_ENABLED',
  'SECURE_BOOT_ENABLE_AGGRESSIVE_KEY_REVOKE',
  'SECURE_DISABLE_ROM_DL_MODE',
  'SECURE_ENABLE_SECURE_ROM_DL_MODE',
  'ESP32_DISABLE_BASIC_ROM_CONSOLE',
];

/**
 * Refuses a build configured to burn eFuses, and a build whose configuration cannot be
 * read, since the answer then is unknown. ESP-IDF writes `config/sdkconfig.json` into
 * the build directory on every build, so its absence means the build is incomplete or
 * was not made by ESP-IDF, and a rebuild fixes it.
 */
async function assertNoEfuseBurning(
  buildDir: string,
  files: IdfFs,
  pathApi: path.PlatformPath,
): Promise<void> {
  const source = pathApi.join(buildDir, 'config', 'sdkconfig.json');
  const text = await readIfPresent(files, source);
  if (text === undefined) {
    throw new EmbeddedError(
      'ARTIFACT_INVALID',
      `No config/sdkconfig.json in ${buildDir}, so whether this build turns on flash ` +
        'encryption or secure boot cannot be checked.',
      {
        hint: 'ESP-IDF writes it on every build, so a build directory without it is incomplete.',
        remediation: ['Rebuild with esp_build, then flash again.'],
        details: { expected: source },
      },
    );
  }
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    throw invalid(source, 'it is not valid JSON');
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw invalid(source, 'it is not a configuration object');
  }
  const values = config as Record<string, unknown>;
  const on = EFUSE_BURNING.filter(
    (name) => values[name] === true || values[`CONFIG_${name}`] === true,
  );
  if (on.length === 0) return;
  throw new EmbeddedError(
    'NEVER_ALLOWED',
    `This build turns on ${on.join(', ')}. On its first boot the board burns eFuses that ` +
      'cannot be reset, and in release mode it can stop taking UART flashing at all, so ' +
      'this server will not flash it.',
    {
      remediation: [
        "Read Espressif's security guide, then flash it deliberately with `idf.py flash` in an ESP-IDF terminal.",
        'To flash this project here, turn those options off in menuconfig and rebuild.',
      ],
      details: { source, options: on },
    },
  );
}

function invalid(source: string, why: string): EmbeddedError {
  return new EmbeddedError('ARTIFACT_INVALID', `${source} cannot be used: ${why}.`, {
    remediation: ['Rebuild the project with esp_build to regenerate it.'],
    details: { source },
  });
}
