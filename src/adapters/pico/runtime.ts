/**
 * The Pico adapter's shared state: where picotool is, the USB queue, and the
 * platform seams.
 *
 * picotool claims a boot ROM exclusively for as long as it runs, so two overlapping
 * calls fail with a USB error rather than wait. Every run goes through one
 * in-process queue. Port leases are separate, and keep the serial monitor and this
 * server's other tools away from the device.
 *
 * Filesystem access and time are injected through `PicoPlatform`, because the two
 * things that matter most here, a drive vanishing mid-write and a drive that never
 * answers, cannot be produced on demand with real hardware.
 */

import { EmbeddedError, isEmbeddedError } from '../../core/errors.js';
import type { RunResult } from '../../core/process/runner.js';
import { displayCommand, markResolved } from '../../core/process/runner.js';
import { powershellPath } from '../../core/serial/probes/windows-pnp.js';
import type { LocatedTool } from '../../core/toolchain/locator.js';
import type { AdapterContext } from '../types.js';
import { infoArgv } from './argv.js';
import type { CopyFs } from './copy.js';
import { realCopyFs } from './copy.js';
import type { InfoListing, PicotoolFailure } from './parse.js';
import { classifyFailure, hasErrorLine, parseInfo } from './parse.js';
import { PICOTOOL } from './specs.js';
import type { VolumeFs, VolumeScan } from './volumes.js';
import { realVolumeFs, VolumeScanner } from './volumes.js';

const INFO_TIMEOUT_MS = 15_000;

export interface PicoPlatform {
  volumeFs: VolumeFs;
  copyFs: CopyFs;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Extra places to treat as mount points. Empty outside tests. */
  extraRoots: readonly string[];
  /**
   * Replaces the Windows filesystem query. Absent outside tests, where it lets a
   * temporary folder on an NTFS disk stand in for a FAT drive.
   */
  volumeFileSystem?: (root: string) => Promise<string | undefined>;
}

export function defaultPlatform(): PicoPlatform {
  return {
    volumeFs: realVolumeFs,
    copyFs: realCopyFs,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    extraRoots: [],
  };
}

export interface PicotoolRun {
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** Names the operation in error messages. */
  operation: string;
}

export interface DeviceQuery extends InfoListing {
  /** Set when picotool ran and could not list anything. */
  failure?: PicotoolFailure;
  /** Absent when picotool is not installed. */
  tool?: LocatedTool;
}

export class PicoRuntime {
  readonly scanner: VolumeScanner;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly ctx: AdapterContext,
    readonly platform: PicoPlatform,
  ) {
    this.scanner = new VolumeScanner({
      os: ctx.os,
      fs: platform.volumeFs,
      now: platform.now,
      mountTypes: () => this.macMountTypes(),
      volumeFileSystem: platform.volumeFileSystem ?? ((root) => windowsFileSystem(ctx, root)),
    });
  }

  picotool(options: { refresh?: boolean } = {}): Promise<LocatedTool | undefined> {
    return this.ctx.locator.locate(PICOTOOL, options);
  }

  async requirePicotool(why: string): Promise<LocatedTool> {
    const tool = await this.picotool();
    if (tool) return tool;
    throw picotoolNotFound(this.ctx, why);
  }

  /**
   * Mount point to filesystem type on macOS, from the system's own `mount`. The path
   * is a constant, never an input; this is the one place an executable is named
   * without the locator, because there is nothing to locate on a Mac.
   */
  private async macMountTypes(): Promise<Map<string, string> | undefined> {
    if (this.ctx.os.platform !== 'darwin') return undefined;
    const result = await this.ctx.runner
      .run(markResolved('/sbin/mount'), [], { timeoutMs: 5000 })
      .catch(() => undefined);
    return result?.code === 0 ? parseMountOutput(result.stdout) : undefined;
  }

  scanVolumes(): Promise<VolumeScan> {
    return this.scanner.scan(this.platform.extraRoots);
  }

  display(tool: LocatedTool, args: readonly string[]): string {
    return displayCommand(tool.path, args);
  }

  /** Runs `fn` once every earlier queued picotool run has finished. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    // The queue must survive a failed run, or one error would wedge every later call.
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Runs picotool, returning the raw result so a caller can decide what failure means. */
  async runRaw(tool: LocatedTool, args: string[], options: PicotoolRun): Promise<RunResult> {
    try {
      return await this.exclusive(() =>
        this.ctx.runner.run(tool.path, args, {
          timeoutMs: options.timeoutMs,
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      );
    } catch (err) {
      if (isEmbeddedError(err, 'TIMEOUT')) {
        throw new EmbeddedError(
          'TIMEOUT',
          `picotool did not finish the ${options.operation} within ${Math.round(options.timeoutMs / 1000)}s.`,
          {
            remediation: [
              'Unplug the board, re-enter BOOTSEL, and try again.',
              'An interrupted picotool leaves the boot ROM locked until the next `picotool info` or reboot.',
            ],
            ...(err.stderrTail ? { stderrTail: err.stderrTail } : {}),
            details: { args },
            retryable: true,
            cause: err,
          },
        );
      }
      throw err;
    }
  }

  /**
   * What picotool can see. Never throws for a device problem: a listing tool
   * reports "nothing there", and only a flash turns that into a failure.
   */
  async queryDevices(options: {
    serial?: string | undefined;
    detail: 'device' | 'all';
    signal?: AbortSignal | undefined;
  }): Promise<DeviceQuery> {
    const tool = await this.picotool();
    if (!tool) return { devices: [], blocked: [] };
    let result: RunResult;
    try {
      result = await this.runRaw(tool, infoArgv(options), {
        timeoutMs: INFO_TIMEOUT_MS,
        operation: 'device listing',
        signal: options.signal,
      });
    } catch (err) {
      // A cancelled call stops; a hung or broken picotool only loses its own answer.
      if (isEmbeddedError(err, 'CANCELLED')) throw err;
      const message = err instanceof Error ? err.message : String(err);
      return { devices: [], blocked: [], tool, failure: { kind: 'unknown', message } };
    }
    const listing = parseInfo(result.stdout);
    if (result.code === 0 && !hasErrorLine(result.stdout)) return { ...listing, tool };
    return {
      ...listing,
      devices: [],
      tool,
      failure: classifyFailure(result.stdout, result.stderr),
    };
  }
}

/** One runtime per context, so the doctor and the tools share a queue and scanner. */
const runtimes = new WeakMap<AdapterContext, PicoRuntime>();

export function runtimeFor(ctx: AdapterContext, platform?: PicoPlatform): PicoRuntime {
  let runtime = runtimes.get(ctx);
  if (!runtime || platform) {
    runtime = new PicoRuntime(ctx, platform ?? defaultPlatform());
    runtimes.set(ctx, runtime);
  }
  return runtime;
}

/** Install steps for this OS. picotool is optional, and that is said first. */
export function installSteps(ctx: AdapterContext): string[] {
  const steps = [
    'picotool is optional: .uf2 files flash without it by copying to the BOOTSEL drive.',
  ];
  if (ctx.os.platform === 'win32') {
    steps.push(
      'Install the Raspberry Pi Pico VS Code extension, which puts it in %USERPROFILE%\\.pico-sdk\\picotool, or unzip picotool-<version>-x64-win.zip from https://github.com/raspberrypi/pico-sdk-tools/releases and set PICOTOOL_PATH.',
      'An RP2040 in BOOTSEL also needs the WinUSB driver: in Zadig choose "RP2 Boot (Interface 1)", select WinUSB, then Install Driver. An RP2350 does not. Until then picotool sees nothing, while the drive keeps working.',
    );
  } else if (ctx.os.platform === 'darwin') {
    steps.push(
      'Run `brew install picotool`, or install the Raspberry Pi Pico VS Code extension. No driver is needed.',
    );
  } else {
    steps.push(
      'Run `sudo apt install picotool` where your distribution packages it, or unpack picotool-<version>-x86_64-lin.tar.gz (or the aarch64 one) from https://github.com/raspberrypi/pico-sdk-tools/releases and set PICOTOOL_PATH.',
      "Without udev rules picotool needs sudo: copy the rules from this project's packaging/linux folder, or picotool's own udev/60-picotool.rules, to /etc/udev/rules.d, then run `sudo udevadm control --reload` and replug the board.",
    );
  }
  steps.push('Set PICOTOOL_PATH if it is installed somewhere unusual, then restart the MCP host.');
  return steps;
}

export function picotoolNotFound(ctx: AdapterContext, why: string): EmbeddedError {
  return new EmbeddedError('TOOLCHAIN_NOT_FOUND', `picotool was not found, and ${why}.`, {
    remediation: installSteps(ctx),
  });
}

/**
 * `/dev/disk4s1 on /Volumes/RPI-RP2 (msdos, local, nodev, ...)`
 *
 * The options class excludes both parentheses, so the final group has to be the one
 * `mount` appended itself. With `[^)]*` a name holding `(msdos, x (` would let an
 * earlier group be read as the type and the real one be swallowed into its options.
 */
const MOUNT_LINE = /^\S+ on (.+) \(([a-z0-9_]+)(?:,[^()]*)?\)$/;

/**
 * Stock macOS always prints these: `map auto_home on /System/Volumes/Data/home (autofs,
 * automounted, nobrowse)`. They have no device, so MOUNT_LINE rejects them, and
 * treating that as forgery made every stock Mac accept no UF2 volume at all.
 *
 * The suffix is held to the same rule as MOUNT_LINE: no parenthesis inside it, so the
 * final group is the real one and its type is literally `autofs`. A volume cannot be
 * made to claim that, since mounting autofs needs root.
 */
const AUTOFS_MAP_LINE = /^map \S+ on .+ \(autofs(?:,[^()]*)?\)$/;

/**
 * A volume can be named with a newline, and `mount` prints the name raw, so a volume
 * called `X\n/dev/disk9s1 on /Volumes/Y (msdos, local)` forges a line. Any line that
 * is not the expected shape means that happened or the format changed, and either way
 * nothing printed can be trusted: the result is empty, which accepts no volume. Only
 * autofs map entries are skipped, because they are provable from the line alone and
 * add nothing to the table.
 *
 * A mount point listed twice with different types is the same forgery aimed at a real
 * mount, so it empties the table as well. [R] No stock Mac has been seen to list one.
 */
export function parseMountOutput(text: string): Map<string, string> {
  const types = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const m = MOUNT_LINE.exec(line);
    if (!m?.[1] || !m[2]) {
      if (AUTOFS_MAP_LINE.test(line)) continue;
      return new Map();
    }
    const earlier = types.get(m[1]);
    if (earlier !== undefined && earlier !== m[2]) return new Map();
    types.set(m[1], m[2]);
  }
  return types;
}

/**
 * A cold PowerShell start alone can take seconds, far longer than a drive probe. The
 * scanner's own limit on this answer is longer still, so the runner's timeout is what
 * ends a slow PowerShell, and it ends the whole process tree.
 */
export const FILE_SYSTEM_QUERY_TIMEOUT_MS = 10_000;

/**
 * The filesystem of a Windows drive, as `Win32_LogicalDisk` names it: `FAT`, `FAT32`,
 * `exFAT` or `NTFS`.
 *
 * Two earlier ways each left a group of users with no UF2 drive at all, because a
 * drive whose filesystem cannot be read is refused:
 * - `fsutil fsinfo volumeinfo` needs an administrator. A standard user gets "Error 5:
 *   Access is denied."
 * - .NET's `DriveInfo` needs no elevation, but PowerShell's Constrained Language Mode,
 *   which WDAC and AppLocker impose on many managed school and office PCs, refuses to
 *   create it.
 *
 * A CIM query is allowed in both. The filesystem name is not translated, so it reads the
 * same in every display language. A network drive (`DriveType` 4) is filtered out and
 * prints nothing, because a share reports whatever filesystem its server chooses to
 * claim; [R] no network drive has been queried.
 *
 * The drive letter is the only variable in the script, and it has matched `^[A-Za-z]:`
 * first. The script uses no double quotes, so nothing in it needs escaping when Node
 * builds the Windows command line. `-ExecutionPolicy` is left out: it governs script
 * files, and an inline command loads none.
 *
 * [R] for a FAT drive. Seen without elevation, both normally and in Constrained Language
 * Mode: `NTFS` for the fixed C: drive, and nothing for an unused letter. No removable FAT
 * drive has been read through it yet.
 */
export async function windowsFileSystem(
  ctx: Pick<AdapterContext, 'os' | 'runner'> & Partial<Pick<AdapterContext, 'logger'>>,
  root: string,
): Promise<string | undefined> {
  const drive = /^([A-Za-z]):/.exec(root)?.[1];
  if (ctx.os.platform !== 'win32' || !drive) return undefined;
  // Filtered by WMI itself, so only this drive is asked. Listing every drive first would
  // wait on a disconnected network drive, the very hang the scanner is built around.
  const script =
    'Get-CimInstance -ClassName Win32_LogicalDisk ' +
    `-Filter 'DeviceID=''${drive.toUpperCase()}:'' AND DriveType<>4' | ForEach-Object FileSystem`;
  // A constant system path, never an input: SystemRoot as the host process received it.
  const powershell = markResolved(powershellPath(ctx.os));
  const result = await ctx.runner
    .run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeoutMs: FILE_SYSTEM_QUERY_TIMEOUT_MS,
    })
    .catch((err: unknown) => {
      ctx.logger?.debug('drive filesystem query did not run', { drive, error: String(err) });
      return undefined;
    });
  if (result && result.code !== 0) {
    ctx.logger?.debug('drive filesystem query failed', {
      drive,
      code: result.code,
      stderr: result.stderr.slice(-300),
    });
  }
  return result?.code === 0 ? parseFileSystemName(result.stdout) : undefined;
}

/**
 * One short word, or nothing. A letter with no volume behind it exits 0 and prints
 * nothing, so an empty answer has to mean "unknown" rather than an error.
 */
export function parseFileSystemName(text: string): string | undefined {
  const name = text.trim();
  return /^[A-Za-z0-9]{2,16}$/.test(name) ? name : undefined;
}
