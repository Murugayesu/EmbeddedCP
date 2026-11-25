/**
 * Finding UF2 drives on all three operating systems, with no shell and no tools.
 *
 * This is what makes the mass-storage path first-class: a board in BOOTSEL is a
 * drive, and everything below works when picotool was never installed. A folder
 * counts as a UF2 volume only if it holds an `INFO_UF2.TXT`, which is the detection
 * the UF2 specification prescribes.
 *
 * The danger on Windows is that "look at every drive letter" touches drives that
 * do not answer. A disconnected network share or an empty card reader can block an
 * `fs` call for tens of seconds, and it blocks a libuv pool thread while it does.
 * There are four of those, shared with every other `fs` call in this server, so a
 * `Promise.race` timeout is not enough on its own: it frees the caller and leaves
 * the thread stuck. Probes therefore run on fewer workers than the pool has, a
 * drive that timed out is left alone until its old call returns, and no new probe
 * starts after the scan's deadline. A probe already running can outlast it: on Windows
 * a drive that shows an `INFO_UF2.TXT` then has its filesystem asked through
 * PowerShell, which has a longer limit of its own.
 *
 * Headless Linux is the other trap. Nothing automounts there, so the board is
 * present and no volume exists. Reporting "no board" would be wrong; the device is
 * looked for through sysfs and `/dev/disk/by-label`, which also need no tools, and
 * the remediation says to mount it.
 *
 * [R] This has run only against injected filesystems. No real UF2 drive has been
 * scanned on any OS, and the macOS and Linux paths come from documentation.
 */

import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import type { OsInfo } from '../../core/os/platform.js';
import type { BoardIdentity, InfoUf2 } from './board.js';
import { INFO_FILE, INFO_MAX_BYTES, identifyBoard, parseInfoUf2 } from './board.js';

const PROBE_TIMEOUT_MS = 1500;
const SCAN_DEADLINE_MS = 6000;
/** One fewer than libuv's default pool of four, so the server's other I/O keeps moving. */
const PROBE_WORKERS = 3;

/** Not C: the system drive is never a bootloader, and a file on it would be written to. */
const WINDOWS_DRIVE_LETTERS = 'DEFGHIJKLMNOPQRSTUVWXYZAB';
/**
 * The only filesystems a UF2 bootloader presents. Anything else (ext4, hfs+, NTFS,
 * a network mount) can hold an `INFO_UF2.TXT` and a symlink named `NEW.UF2`, and the
 * flash would then overwrite whatever the link points at. `fuseblk` is left out
 * because NTFS uses it too.
 */
const REMOVABLE_FILESYSTEMS = new Set(['vfat', 'msdos', 'exfat']);

const RP_USB_VENDOR = '2e8a';
/** From picotool's `picoboot_connection.h`: the boot ROM's own USB ids. */
export const RP_BOOTSEL_PRODUCTS = ['0003', '000f'];
const RP_BOOTSEL_LABELS = ['RPI-RP2', 'RP2350'];

/** Never `/proc/mounts`: that is a symlink, and the read refuses links. */
export const PROC_MOUNTS = '/proc/self/mounts';

const SYS_USB_DEVICES = '/sys/bus/usb/devices';
const DISK_BY_LABEL = '/dev/disk/by-label';

/** The filesystem calls discovery makes, so all three platforms run on any host. */
export interface VolumeFs {
  /** Rejects when the path is not reachable. */
  access(path: string): Promise<void>;
  /** The first `maxBytes` of the file, as text. */
  readText(path: string, maxBytes: number): Promise<string>;
  readdir(path: string): Promise<string[]>;
  /** Without it, symlinked roots cannot be told apart; the real one always has it. */
  isSymlink?(path: string): Promise<boolean>;
}

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

export const realVolumeFs: VolumeFs = {
  access: (path) => fs.access(path, constants.R_OK),
  async readText(path, maxBytes) {
    // A symlinked INFO_UF2.TXT would turn this into a read of any host file.
    const handle = await fs.open(path, constants.O_RDONLY | NO_FOLLOW);
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
      return buffer.toString('utf8', 0, bytesRead);
    } finally {
      await handle.close();
    }
  },
  readdir: (path) => fs.readdir(path),
  isSymlink: async (path) => (await fs.lstat(path)).isSymbolicLink(),
};

export interface Uf2Volume {
  /** Mount point or drive root; the only kind of path a flash may write to. */
  path: string;
  label: string;
  info: InfoUf2;
  board: BoardIdentity;
}

export interface SkippedRoot {
  path: string;
  /**
   * The first three mean the drive did not answer. The last two are Windows drives that
   * held an `INFO_UF2.TXT` and were refused by the FAT check; they are reported so that
   * a blocked query never again looks like "no board attached".
   */
  reason: 'timed-out' | 'still-unresponsive' | 'scan-deadline' | 'filesystem-unknown' | 'not-fat';
  /** For `not-fat`: what the drive said it was. */
  fileSystem?: string;
}

/** Skips that mean the drive was slow, as opposed to refused. */
export function didNotAnswer(skip: SkippedRoot): boolean {
  return skip.reason !== 'filesystem-unknown' && skip.reason !== 'not-fat';
}

/**
 * Why a drive holding `INFO_UF2.TXT` was not used, in one sentence. Shared by the flash
 * error, `pico_list` and the doctor, so the same refusal never reads three ways.
 */
export function refusalText(skip: SkippedRoot): string {
  if (skip.reason === 'not-fat') {
    return (
      `${skip.path} holds INFO_UF2.TXT but is ${skip.fileSystem ?? 'not FAT'}, so it is not a ` +
      'bootloader drive and was not used.'
    );
  }
  // "Unknown" covers a blocked or slow PowerShell, a network drive and an unformatted
  // volume alike, so the sentence names what was missing rather than guessing why.
  return (
    `${skip.path} holds INFO_UF2.TXT, but Windows did not confirm a local FAT filesystem, ` +
    'so it was not used. PowerShell may be blocked on this computer; picotool can flash ' +
    'the board without the drive.'
  );
}

/** A board that is attached but has no mounted volume. Only Linux can see this. */
export interface UnmountedBoard {
  usbId?: string;
  device?: string;
}

export interface VolumeScan {
  volumes: Uf2Volume[];
  skipped: SkippedRoot[];
  unmounted: UnmountedBoard[];
  /** Places looked at, so an empty result can be explained. */
  searched: string[];
}

export interface VolumeScannerOptions {
  os: OsInfo;
  fs?: VolumeFs;
  now?: () => number;
  probeTimeoutMs?: number;
  deadlineMs?: number;
  /**
   * macOS only: mount point to filesystem type, as `mount` prints it. Without it no
   * macOS volume can be shown to be FAT, so none is accepted.
   */
  mountTypes?: () => Promise<ReadonlyMap<string, string> | undefined>;
  /**
   * Windows only: the filesystem name of a drive root, asked once a drive has shown an
   * `INFO_UF2.TXT`. Without it no drive is accepted, since a drive letter says nothing
   * about what is on it (NTFS and network shares have symlinks too).
   */
  volumeFileSystem?: (root: string) => Promise<string | undefined>;
  /**
   * How long `volumeFileSystem` may take. Separate from the probe timeout because the
   * Windows answer comes from starting PowerShell, which is slow to start cold.
   */
  fileSystemTimeoutMs?: number;
}

const WINDOWS_FAT = new Set(['FAT', 'FAT32', 'EXFAT']);
const FILE_SYSTEM_TIMEOUT_MS = 12_000;

class ProbeTimeout extends Error {}

/** Settles with the probe, or rejects at the limit while the probe keeps running. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeout()), ms);
    timer.unref?.();
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export class VolumeScanner {
  private readonly os: OsInfo;
  private readonly fs: VolumeFs;
  private readonly now: () => number;
  private readonly probeTimeoutMs: number;
  private readonly deadlineMs: number;
  private readonly mountTypes: VolumeScannerOptions['mountTypes'];
  private readonly volumeFileSystem: VolumeScannerOptions['volumeFileSystem'];
  private readonly fileSystemTimeoutMs: number;
  /** Probes that timed out and have not returned. Each one still occupies a pool thread. */
  private readonly stuck = new Map<string, Promise<unknown>>();

  constructor(options: VolumeScannerOptions) {
    this.os = options.os;
    this.fs = options.fs ?? realVolumeFs;
    this.now = options.now ?? Date.now;
    this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.deadlineMs = options.deadlineMs ?? SCAN_DEADLINE_MS;
    this.mountTypes = options.mountTypes;
    this.volumeFileSystem = options.volumeFileSystem;
    this.fileSystemTimeoutMs = options.fileSystemTimeoutMs ?? FILE_SYSTEM_TIMEOUT_MS;
  }

  async scan(extraRoots: readonly string[] = []): Promise<VolumeScan> {
    const roots = unique([...(await this.candidateRoots()), ...extraRoots]);
    const deadline = this.now() + this.deadlineMs;
    const volumes: Uf2Volume[] = [];
    const skipped: SkippedRoot[] = [];

    let next = 0;
    const worker = async () => {
      for (;;) {
        const root = roots[next++];
        if (root === undefined) return;
        if (this.stuck.has(root)) {
          skipped.push({ path: root, reason: 'still-unresponsive' });
          continue;
        }
        if (this.now() >= deadline) {
          skipped.push({ path: root, reason: 'scan-deadline' });
          continue;
        }
        const outcome = await this.probe(root);
        if (outcome === 'timed-out') skipped.push({ path: root, reason: 'timed-out' });
        else if (outcome && 'reason' in outcome) skipped.push(outcome);
        else if (outcome) volumes.push(outcome);
      }
    };
    const workers = Math.max(1, PROBE_WORKERS - this.stuck.size);
    await Promise.all(Array.from({ length: workers }, worker));

    volumes.sort((a, b) => a.path.localeCompare(b.path));
    return {
      volumes,
      skipped,
      unmounted: await this.unmountedBoards(volumes),
      searched: roots,
    };
  }

  /**
   * Whether the volume is still there. A probe that times out is reported as
   * present, because silence proves nothing and "gone" is what confirms a flash.
   */
  async stillPresent(volume: Uf2Volume): Promise<boolean> {
    try {
      await withTimeout(
        this.fs.access(this.os.path.join(volume.path, INFO_FILE)),
        this.probeTimeoutMs,
      );
      return true;
    } catch (err) {
      return err instanceof ProbeTimeout;
    }
  }

  /** `vid:pid` of every USB device, or undefined where sysfs does not exist. */
  async usbIds(): Promise<string[] | undefined> {
    if (this.os.platform !== 'linux') return undefined;
    let entries: string[];
    try {
      entries = await this.fs.readdir(SYS_USB_DEVICES);
    } catch {
      return undefined;
    }
    const ids: string[] = [];
    for (const entry of entries) {
      // `1-1:1.0` is an interface of a device, and has no ids of its own.
      if (entry.includes(':')) continue;
      const dir = this.os.path.join(SYS_USB_DEVICES, entry);
      try {
        const vendor = await this.fs.readText(this.os.path.join(dir, 'idVendor'), 16);
        const product = await this.fs.readText(this.os.path.join(dir, 'idProduct'), 16);
        ids.push(`${vendor.trim().toLowerCase()}:${product.trim().toLowerCase()}`);
      } catch {
        // A root hub entry or a device leaving as this runs.
      }
    }
    return ids;
  }

  private async probe(root: string): Promise<Uf2Volume | SkippedRoot | undefined | 'timed-out'> {
    const work = this.readInfo(root);
    try {
      const text = await withTimeout(work, this.probeTimeoutMs);
      if (text === undefined) return undefined;
      if (this.os.platform === 'win32') {
        const fileSystem = await this.driveFileSystem(root);
        if (fileSystem === undefined) return { path: root, reason: 'filesystem-unknown' };
        if (!WINDOWS_FAT.has(fileSystem.toUpperCase())) {
          return { path: root, reason: 'not-fat', fileSystem };
        }
      }
      return toVolume(root, text, this.os);
    } catch (err) {
      if (!(err instanceof ProbeTimeout)) return undefined;
      const release = () => this.stuck.delete(root);
      this.stuck.set(root, work.then(release, release));
      return 'timed-out';
    }
  }

  /**
   * FAT is case-insensitive, but a mount option can present the name in lower case
   * on POSIX, and the specification names both spellings.
   */
  private async readInfo(root: string): Promise<string | undefined> {
    // A symlinked root is a way to make the flash's fixed file name land elsewhere.
    if (await this.fs.isSymlink?.(root).catch(() => false)) return undefined;
    const names = this.os.platform === 'win32' ? [INFO_FILE] : [INFO_FILE, INFO_FILE.toLowerCase()];
    for (const name of names) {
      try {
        return await this.fs.readText(this.os.path.join(root, name), INFO_MAX_BYTES);
      } catch {
        // Not at this spelling, or nothing mounted here.
      }
    }
    return undefined;
  }

  private async candidateRoots(): Promise<string[]> {
    const { os } = this;
    if (os.platform === 'win32') {
      return [...WINDOWS_DRIVE_LETTERS].map((letter) => `${letter}:\\`);
    }
    if (os.platform === 'darwin') return this.fatVolumesOnMac();
    // Only mounts the kernel says are FAT. Bare children of /media and /mnt are not
    // listed: they are whatever happens to be mounted there, including ext4.
    return this.mountsFromProc();
  }

  private async fatVolumesOnMac(): Promise<string[]> {
    const types = await this.mountTypes?.().catch(() => undefined);
    if (!types) return [];
    const children = await this.childrenOf('/Volumes');
    return children.filter((dir) => REMOVABLE_FILESYSTEMS.has(types.get(dir) ?? ''));
  }

  /** Undefined when there is no answer in time, which the caller treats as not FAT. */
  private async driveFileSystem(root: string): Promise<string | undefined> {
    try {
      return await withTimeout(
        this.volumeFileSystem?.(root) ?? Promise.resolve(undefined),
        this.fileSystemTimeoutMs,
      );
    } catch {
      return undefined;
    }
  }

  private async childrenOf(dir: string): Promise<string[]> {
    try {
      const names = await withTimeout(this.fs.readdir(dir), this.probeTimeoutMs);
      return names.map((name) => this.os.path.join(dir, name));
    } catch {
      return [];
    }
  }

  private async mountsFromProc(): Promise<string[]> {
    try {
      // `/proc/mounts` is a symlink to `self/mounts`, and `readText` opens with
      // O_NOFOLLOW, which refuses a link in the final component with ELOOP. The target
      // is a plain procfs file, so naming it directly keeps no-follow on for every read.
      const text = await withTimeout(
        this.fs.readText(PROC_MOUNTS, 256 * 1024),
        this.probeTimeoutMs,
      );
      return parseProcMounts(text);
    } catch {
      return [];
    }
  }

  private async unmountedBoards(volumes: Uf2Volume[]): Promise<UnmountedBoard[]> {
    if (this.os.platform !== 'linux') return [];
    const mounted = new Set(volumes.map((v) => v.label.toUpperCase()));
    let labels: string[] = [];
    try {
      labels = await this.fs.readdir(DISK_BY_LABEL);
    } catch {
      // No labelled disks, or no udev.
    }
    const byLabel = labels
      .filter((l) => RP_BOOTSEL_LABELS.includes(l) && !mounted.has(l.toUpperCase()))
      .map((l) => ({ device: `${DISK_BY_LABEL}/${l}` }));
    if (byLabel.length > 0) return byLabel;

    const hasRpVolume = volumes.some((v) => v.board.rp);
    if (hasRpVolume) return [];
    const ids = (await this.usbIds()) ?? [];
    return ids
      .filter((id) => RP_BOOTSEL_PRODUCTS.some((pid) => id === `${RP_USB_VENDOR}:${pid}`))
      .map((usbId) => ({ usbId }));
  }
}

function toVolume(root: string, text: string, os: OsInfo): Uf2Volume {
  const info = parseInfoUf2(text);
  const label = volumeLabel(root, os);
  return { path: root, label, info, board: identifyBoard(info, label) };
}

/** A Windows drive has no name in its path, so the bootloader's Board-ID stands in for it. */
function volumeLabel(root: string, os: OsInfo): string {
  if (os.platform === 'win32' && /^[A-Za-z]:\\?$/.test(root)) return root.slice(0, 2);
  return os.path.basename(root);
}

/** Mount points of removable filesystems. The mount table escapes spaces as `\040`. */
export function parseProcMounts(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const [, mount, type] = line.split(' ');
    if (!mount || !type || !REMOVABLE_FILESYSTEMS.has(type)) continue;
    out.push(mount.replace(/\\([0-7]{3})/g, (_, code: string) => decodeOctal(code)));
  }
  return out;
}

const decodeOctal = (code: string) => String.fromCharCode(Number.parseInt(code, 8));

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

/** Mount instructions for a Linux board nothing automounted. */
export function mountRemediation(board: UnmountedBoard): string[] {
  const device = board.device ?? '/dev/disk/by-label/RPI-RP2';
  return [
    `A board is attached${board.usbId ? ` (USB ${board.usbId})` : ''} but nothing mounted it, which is normal on a headless Linux or a Raspberry Pi with no desktop session.`,
    `Mount it, then call this again: udisksctl mount -b ${device}`,
    `Or without udisks: sudo mkdir -p /mnt/pico && sudo mount -o uid=$(id -u),gid=$(id -g) ${device} /mnt/pico`,
  ];
}

/** Picks one reachable name for a drive that a caller may spell several ways. */
export function samePath(a: string, b: string, os: OsInfo): boolean {
  const norm = (p: string) => {
    const resolved = os.path.resolve(
      os.platform === 'win32' && /^[A-Za-z]:$/.test(p) ? `${p}\\` : p,
    );
    return os.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}
