/**
 * A Windows path-length failure that otherwise reads as a missing library.
 *
 * Reproduced on Windows 11 with `LongPathsEnabled` = 0, arduino-cli 1.5.1,
 * arduino:avr 1.8.6 and esp32:esp32 3.3.0:
 *
 * - A sketch at a 305-character path builds for both cores. The CLI builds in
 *   `%LOCALAPPDATA%\arduino\sketches\<md5 of the sketch path>` and compiles a
 *   copy of the sketch there, so a long sketch path never reaches the compiler.
 *   `--export-binaries` into that sketch's folder (357-character files) also works.
 * - A library at a long path does not build. The CLI's include resolver handles
 *   long paths, picks the library and lists it in `used_libraries`, but the
 *   compiler opens the header through the library's own folder and reports
 *   `LongLib.h: No such file or directory`. The same library at a short path builds.
 * - A short `--build-path` does not help, because library sources are read where
 *   they are installed, not copied into the build directory.
 *
 * Left alone, that message is classified as a missing library, and the next step
 * offered is to install a library that is already installed. This recognises the
 * case so the model can tell the user to move the library instead.
 */

import type { OsInfo } from '../../core/os/platform.js';
import type { RawUsedLibrary } from './wire.js';

/** MAX_PATH is 260 including the terminating NUL. */
export const WINDOWS_MAX_PATH_CHARS = 259;

export interface LongIncludePath {
  library: string;
  /** The path the compiler would have had to open. */
  path: string;
  length: number;
}

/**
 * The library that provides `header` from a folder too deep for the compiler to
 * open it, if there is one.
 *
 * Matching on `provides_includes` is what keeps this from blaming a long-path
 * library for a header that is genuinely missing. That list holds only the
 * headers at the top of the source folder, so an `#include "sub/x.h"` is never
 * attributed here and keeps the ordinary missing-library advice.
 */
export function longIncludePath(
  header: string,
  libraries: readonly RawUsedLibrary[],
  os: OsInfo,
): LongIncludePath | undefined {
  if (os.platform !== 'win32') return undefined;
  // Windows opens `longlib.h` for an include of `LongLib.h`, so the compiler
  // would have found it under either spelling.
  const wanted = header.toLowerCase();
  for (const library of libraries) {
    const sourceDir = library.source_dir;
    if (!sourceDir) continue;
    const provides = (library.provides_includes ?? []).some((h) => h.toLowerCase() === wanted);
    if (!provides) continue;
    const full = os.path.join(sourceDir, header);
    if (full.length <= WINDOWS_MAX_PATH_CHARS) continue;
    return {
      library: library.name ?? os.path.basename(library.install_dir ?? sourceDir),
      path: full,
      length: full.length,
    };
  }
  return undefined;
}
