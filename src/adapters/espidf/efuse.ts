/**
 * Refusing ESP firmware whose build turns on eFuse-burning features.
 *
 * Secure boot, flash encryption and the ROM download-mode options are switched on by
 * code running on the chip: the bootloader burns eFuses on its first boot, and the
 * app burns some at start-up [R: ESP-IDF security documentation]. The images say
 * nothing about it (the first plaintext flash of such a build lists every image as
 * `encrypted: "false"`), so the configuration ESP-IDF wrote with them is what is read:
 * `config/sdkconfig.json` in the build folder.
 *
 * `esp_flash`, from a project and from images, and `pio_upload` ask this module.
 * `arduino_upload` does not: an Arduino build has no `sdkconfig.json`, and its core's
 * upload recipe writes the bootloader the core ships. Images with no build
 * configuration next to them cannot be judged, and the caller says so.
 */

import fs from 'node:fs/promises';
import type path from 'node:path';
import { EmbeddedError } from '../../core/errors.js';
import type { IdfFs } from './files.js';
import { readIfPresent } from './files.js';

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
 * How far above an image to look for its build's configuration. ESP-IDF puts the
 * bootloader and partition table one folder below the build folder
 * (`build/bootloader/bootloader.bin`, `build/config/sdkconfig.json`), PlatformIO puts
 * them in it, so two levels cover both and a third is margin.
 */
const SEARCH_LEVELS = 3;

/**
 * Refuses a build configured to burn eFuses, and a build whose configuration cannot be
 * read, since the answer then is unknown. ESP-IDF writes `config/sdkconfig.json` into
 * the build directory on every build, so its absence means the build is incomplete or
 * was not made by ESP-IDF, and a rebuild fixes it.
 */
export async function assertNoEfuseBurning(
  buildDir: string,
  files: IdfFs,
  pathApi: path.PlatformPath,
  rebuild = 'Rebuild with esp_build, then flash again.',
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
        remediation: [rebuild],
        details: { expected: source },
      },
    );
  }
  refuseIfBurning(source, text);
}

/**
 * For a build that may or may not be ESP-IDF's: checks the configuration when the build
 * wrote one, and passes when it did not.
 */
export async function assertNoEfuseBurningIfConfigured(
  buildDir: string,
  files: IdfFs,
  pathApi: path.PlatformPath,
): Promise<void> {
  const source = pathApi.join(buildDir, 'config', 'sdkconfig.json');
  const text = await readIfPresent(files, source);
  if (text !== undefined) refuseIfBurning(source, text);
}

/**
 * For images that came without `flasher_args.json`: looks for the configuration in each
 * image's folder and the folders above it, inside the project roots, and refuses a
 * build that burns eFuses. Returns the images no configuration was found for.
 */
export async function assertImagesBurnNoEfuses(
  images: readonly { file: string }[],
  roots: readonly string[],
  files: IdfFs,
  pathApi: path.PlatformPath,
): Promise<string[]> {
  // Image paths have already been canonicalized by the allowed-root check.
  // Compare them with the same form of root, including symlinked roots.
  const resolvedRoots = await Promise.all(
    roots.map(async (root) => {
      const absolute = pathApi.resolve(root);
      try {
        return await fs.realpath(absolute);
      } catch {
        return absolute;
      }
    }),
  );
  const unchecked: string[] = [];
  const checked = new Set<string>();
  for (const image of images) {
    let dir = pathApi.dirname(image.file);
    let found = false;
    for (
      let level = 0;
      level < SEARCH_LEVELS && insideRoots(dir, resolvedRoots, pathApi);
      level++
    ) {
      const source = pathApi.join(dir, 'config', 'sdkconfig.json');
      if (checked.has(source)) {
        found = true;
        break;
      }
      const text = await readIfPresent(files, source);
      if (text !== undefined) {
        refuseIfBurning(source, text);
        checked.add(source);
        found = true;
        break;
      }
      const parent = pathApi.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (!found) unchecked.push(image.file);
  }
  return unchecked;
}

/** What to tell a person about images whose build could not be read, before they confirm. */
export function uncheckedImagesNote(
  unchecked: readonly string[],
  pathApi: path.PlatformPath,
): string {
  const names = unchecked.map((file) => pathApi.basename(file)).join(', ');
  return (
    `No ESP-IDF build configuration (config/sdkconfig.json) was found beside ${names}, so ` +
    'whether this firmware turns on secure boot or flash encryption, which burn eFuses for ' +
    'good on its first boot, could not be checked. Confirm only firmware whose build you trust.'
  );
}

function insideRoots(dir: string, roots: readonly string[], pathApi: path.PlatformPath): boolean {
  return roots.some((root) => {
    const rel = pathApi.relative(root, dir);
    return (
      rel === '' ||
      (rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel))
    );
  });
}

function refuseIfBurning(source: string, text: string): void {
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
    remediation: ['Rebuild the project to regenerate it.'],
    details: { source },
  });
}
