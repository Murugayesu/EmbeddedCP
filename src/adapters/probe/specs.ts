/**
 * Where probe-rs installs itself, and where an OpenOCD keeps its scripts.
 *
 * OpenOCD itself comes from the core `OPENOCD` spec. Which build it finds matters
 * here, because ST's fork ships its scripts in a separate IDE plugin and cannot
 * find them unaided, while every other build locates them from its own path.
 *
 * Every probe-rs location is `[R]`: it comes from probe.rs/docs/getting-started,
 * and probe-rs has never been run on this project's test machines.
 */

import fs from 'node:fs/promises';
import type { OsInfo } from '../../core/os/platform.js';
import type { ToolSpec } from '../../core/toolchain/locator.js';

function probeRsCandidates(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const home = os.homeDir;
  const name = os.platform === 'win32' ? 'probe-rs.exe' : 'probe-rs';
  // The official installers and `cargo install` all use Cargo's bin directory.
  const cargoHomes = [...(os.env.CARGO_HOME ? [os.env.CARGO_HOME] : []), j(home, '.cargo')].map(
    (cargo) => j(cargo, 'bin', name),
  );
  if (os.platform === 'win32') return [...cargoHomes, j(home, 'scoop', 'shims', name)];
  return [
    ...cargoHomes,
    // Homebrew on Apple silicon, then Intel, then Linux.
    '/opt/homebrew/bin/probe-rs',
    '/usr/local/bin/probe-rs',
    '/home/linuxbrew/.linuxbrew/bin/probe-rs',
    j(home, '.local', 'bin', 'probe-rs'),
    '/usr/bin/probe-rs',
  ];
}

export const PROBE_RS: ToolSpec = {
  // Matches the `toolPaths` config key, so a configured path reaches the locator.
  id: 'probe-rs',
  binaryNames: ['probe-rs'],
  overrideEnv: 'PROBE_RS_PATH',
  candidates: probeRsCandidates,
  versionArgs: ['--version'],
  parseVersion: parseProbeRsVersion,
};

/** [R] `probe-rs 0.31.0 (git commit: ...)`, from memory of its clap version string. */
export function parseProbeRsVersion(stdout: string, stderr = ''): string | undefined {
  return /probe-rs\s+v?(\d+\.\d+\.\d+)/.exec(`${stdout}\n${stderr}`)?.[1];
}

export interface OpenocdScripts {
  /** The directory holding `interface/` and `target/`, when it could be found. */
  dir?: string;
  /** ST's fork, whose `interface/stlink.cfg` cannot work: see `openocd.ts`. */
  stFork: boolean;
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Verified on Windows: the plugin `...externaltools.openocd.win32_<ver>\tools\bin`
 * holds the binary, and `...debug.openocd_<ver>\resources\openocd\st_scripts` beside
 * it holds the scripts. Without `-s` it reports `Can't find interface/stlink.cfg`.
 */
async function stScriptsDir(openocd: string, os: OsInfo): Promise<string | undefined> {
  const p = os.path;
  const pluginDir = p.dirname(p.dirname(p.dirname(openocd)));
  if (!/externaltools\.openocd\./.test(p.basename(pluginDir))) return undefined;
  const plugins = p.dirname(pluginDir);
  let names: string[];
  try {
    names = await fs.readdir(plugins);
  } catch {
    return undefined;
  }
  const debugPlugin = names
    .filter((n) => n.startsWith('com.st.stm32cube.ide.mcu.debug.openocd_'))
    .sort()
    .at(-1);
  if (!debugPlugin) return undefined;
  const dir = p.join(plugins, debugPlugin, 'resources', 'openocd', 'st_scripts');
  return (await isDirectory(dir)) ? dir : undefined;
}

export async function openocdScripts(openocd: string, os: OsInfo): Promise<OpenocdScripts> {
  const st = await stScriptsDir(openocd, os);
  if (st) return { dir: st, stFork: true };

  const p = os.path;
  const root = p.dirname(p.dirname(openocd));
  // ESP-IDF's build (verified), Homebrew and distributions use the first; xPack the second.
  for (const dir of [
    p.join(root, 'share', 'openocd', 'scripts'),
    p.join(root, 'openocd', 'scripts'),
  ]) {
    if (await isDirectory(dir)) return { dir, stFork: false };
  }
  return { stFork: false };
}
