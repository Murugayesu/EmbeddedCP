/**
 * The board and port a sketch remembers for itself.
 *
 * arduino-cli 1.x keeps per-sketch defaults in `<sketch>/sketch.yaml`, written
 * by `arduino-cli board attach` and honoured by `compile` and `upload` when no
 * `--fqbn`/`--port` is given. This is the portable answer to "which board is
 * this sketch for"; the IDE's own selection lives in private Electron storage.
 *
 * Verified against arduino-cli 1.5.1 on Windows 11:
 *   - `board attach -b arduino:avr:uno -p COM99 -l serial <sketch>` writes
 *     exactly `default_fqbn`, `default_port` and `default_protocol` lines.
 *   - `compile <sketch>` with only `default_fqbn` builds for that board.
 *   - A `default_port` that is not currently connected makes `compile` fail
 *     with "Error getting port metadata: port not found", even when `-b` is
 *     passed. A stale port line therefore breaks builds, and is worth a warning.
 *
 * Only the top-level `default_*` scalars are read, with a line parser rather
 * than a YAML library: `profiles:` can be large and is not needed here.
 */

import fs from 'node:fs/promises';
import type { OsInfo } from '../../../core/os/platform.js';

export interface SketchYamlDefaults {
  default_fqbn?: string;
  default_port?: string;
  default_protocol?: string;
  default_programmer?: string;
  default_profile?: string;
}

const KEYS: ReadonlyArray<keyof SketchYamlDefaults> = [
  'default_fqbn',
  'default_port',
  'default_protocol',
  'default_programmer',
  'default_profile',
];

export function parseSketchYamlDefaults(text: string): SketchYamlDefaults {
  const out: SketchYamlDefaults = {};
  for (const line of text.split(/\r?\n/)) {
    // Top level only: an indented key belongs to a profile.
    const m = /^([a-z_]+):[ \t]*(.*?)[ \t]*$/.exec(line);
    if (!m?.[1]) continue;
    const key = m[1] as keyof SketchYamlDefaults;
    if (!KEYS.includes(key)) continue;
    const value = unquote(stripComment(m[2] ?? ''));
    if (value !== '') out[key] = value;
  }
  return out;
}

function stripComment(value: string): string {
  if (value.startsWith('"') || value.startsWith("'")) return value;
  const hash = value.search(/\s#/);
  return (hash === -1 ? value : value.slice(0, hash)).trim();
}

function unquote(value: string): string {
  const m = /^(["'])(.*)\1$/.exec(value);
  return m?.[2] ?? value;
}

/** Undefined when the sketch has no sketch.yaml (the common case). */
export async function readSketchYaml(
  sketchDir: string,
  os: OsInfo,
): Promise<SketchYamlDefaults | undefined> {
  for (const name of ['sketch.yaml', 'sketch.yml']) {
    try {
      return parseSketchYamlDefaults(await fs.readFile(os.path.join(sketchDir, name), 'utf8'));
    } catch {
      // try the next spelling
    }
  }
  return undefined;
}
