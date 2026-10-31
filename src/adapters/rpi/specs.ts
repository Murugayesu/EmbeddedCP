/**
 * Where OpenSSH lives, as locator specs.
 *
 * ssh and scp ship with the operating system everywhere this runs, but a GUI MCP
 * host may not have them on PATH, and Windows keeps them in a System32 subfolder
 * that is easy to lose. Verified here: `System32\OpenSSH` holds 9.5p1 and Git for
 * Windows' `usr\bin` holds 9.7p1. The macOS and Linux paths are [R].
 */

import type { OsInfo } from '../../core/os/platform.js';
import type { ToolSpec } from '../../core/toolchain/locator.js';

function opensshCandidates(os: OsInfo, name: string): string[] {
  if (os.platform === 'win32') {
    const j = os.path.join;
    const programFiles = os.env.ProgramFiles ?? 'C:\\Program Files';
    return [
      j(os.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', `${name}.exe`),
      j(programFiles, 'OpenSSH', `${name}.exe`),
      j(programFiles, 'Git', 'usr', 'bin', `${name}.exe`),
    ];
  }
  return [`/usr/bin/${name}`, `/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`];
}

/** Verified: `OpenSSH_9.7p1, ...` and `OpenSSH_for_Windows_9.5p1, ...`, on stderr, exit 0. */
export function parseSshVersion(stdout: string, stderr = ''): string | undefined {
  return /OpenSSH_(?:for_Windows_)?(\d+\.\d+(?:p\d+)?)/.exec(`${stderr}\n${stdout}`)?.[1];
}

export const SSH: ToolSpec = {
  // Matches the `toolPaths` config key, so a configured path reaches the locator.
  id: 'ssh',
  binaryNames: ['ssh'],
  overrideEnv: 'SSH_PATH',
  candidates: (os) => opensshCandidates(os, 'ssh'),
  versionArgs: ['-V'],
  parseVersion: parseSshVersion,
};

/** scp has no version flag. Verified on both clients: run bare, it prints usage and exits 1. */
export const SCP: ToolSpec = {
  id: 'scp',
  binaryNames: ['scp'],
  overrideEnv: 'SCP_PATH',
  candidates: (os) => opensshCandidates(os, 'scp'),
  versionArgs: [],
  acceptNonZeroVersionExit: true,
  parseVersion: () => undefined,
};

/**
 * The shell that runs the fixed info script on a local Pi.
 *
 * Kept out of the adapter's published `toolSpecs`: it is part of the OS, not a
 * toolchain anyone installs, and the doctor listing it would only add noise.
 */
export const LOCAL_SHELL: ToolSpec = {
  id: 'rpi-local-shell',
  binaryNames: [],
  candidates: () => ['/bin/sh', '/usr/bin/sh'],
  versionArgs: ['-c', 'exit 0'],
  parseVersion: () => undefined,
};

/** Per-OS steps, shared by the not-found error and the doctor. */
export function installSteps(os: OsInfo): string[] {
  const steps =
    os.platform === 'win32'
      ? [
          'Install the OpenSSH Client: Settings, System, Optional features, View features, then search for OpenSSH Client.',
        ]
      : os.platform === 'darwin'
        ? ['macOS includes OpenSSH. Check /usr/bin/ssh exists, or run `brew install openssh`.']
        : [
            'Install it with `sudo apt install openssh-client` or `sudo dnf install openssh-clients`.',
          ];
  return [
    ...steps,
    'If it is installed somewhere unusual, set SSH_PATH and SCP_PATH, then restart the MCP host.',
  ];
}
