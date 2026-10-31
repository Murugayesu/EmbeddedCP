/**
 * Volume discovery on all three operating systems, from any host.
 *
 * Runs entirely on an in-memory filesystem: no real drive is asked anything, which
 * also lets a drive hang on cue.
 */

import { describe, expect, it } from 'vitest';
import type { VolumeFs } from '../../../../src/adapters/pico/volumes.js';
import {
  mountRemediation,
  parseProcMounts,
  samePath,
  VolumeScanner,
} from '../../../../src/adapters/pico/volumes.js';
import type { PlatformId } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { RP2040_INFO, RP2350_INFO } from './helpers.js';

const absent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

interface Tree {
  files?: Record<string, string>;
  dirs?: Record<string, string[]>;
  /** Calls under these prefixes never return, like a dead network drive. */
  hung?: string[];
}

function memoryFs(tree: Tree): VolumeFs & { calls: string[]; pending: () => number } {
  const calls: string[] = [];
  let pending = 0;
  const touch = async (path: string): Promise<void> => {
    calls.push(path);
    if (tree.hung?.some((p) => path.startsWith(p))) {
      pending++;
      await new Promise(() => {});
    }
  };
  return {
    calls,
    pending: () => pending,
    access: async (path) => {
      await touch(path);
      if (tree.files?.[path] === undefined) throw absent();
    },
    readText: async (path, max) => {
      await touch(path);
      const text = tree.files?.[path];
      if (text === undefined) throw absent();
      return text.slice(0, max);
    },
    readdir: async (path) => {
      await touch(path);
      const names = tree.dirs?.[path];
      if (!names) throw absent();
      return names;
    },
  };
}

function scanner(
  platform: PlatformId,
  fs: VolumeFs,
  env: Record<string, string> = {},
  options: { probeTimeoutMs?: number; deadlineMs?: number } = {},
): VolumeScanner {
  return new VolumeScanner({ os: buildOsInfo(platform, { env }), fs, ...options });
}

describe('Windows', () => {
  it('finds a board on any drive letter', async () => {
    const fs = memoryFs({ files: { 'H:\\INFO_UF2.TXT': RP2040_INFO } });
    const { volumes } = await scanner('win32', fs).scan();
    expect(volumes.map((v) => v.path)).toEqual(['H:\\']);
    expect(volumes[0]?.board.chip).toBe('RP2040');
  });

  it('tries every letter, leaving the floppy letters until last', async () => {
    const { searched } = await scanner('win32', memoryFs({})).scan();
    expect(searched).toHaveLength(26);
    expect(searched[0]).toBe('C:\\');
    expect(searched.at(-1)).toBe('B:\\');
  });

  it('does not hang on a drive that never answers, and still finds the board', async () => {
    const fs = memoryFs({ hung: ['Z:\\', 'Y:\\'], files: { 'E:\\INFO_UF2.TXT': RP2350_INFO } });
    const scan = await scanner('win32', fs, {}, { probeTimeoutMs: 20 }).scan();
    expect(scan.volumes.map((v) => v.path)).toEqual(['E:\\']);
    expect(scan.skipped).toEqual(
      expect.arrayContaining([
        { path: 'Z:\\', reason: 'timed-out' },
        { path: 'Y:\\', reason: 'timed-out' },
      ]),
    );
  });

  it('never starts a second call on a drive whose first one is still stuck', async () => {
    const fs = memoryFs({ hung: ['Z:\\'] });
    const subject = scanner('win32', fs, {}, { probeTimeoutMs: 20 });
    await subject.scan();
    const before = fs.calls.filter((c) => c.startsWith('Z:\\')).length;
    const second = await subject.scan();
    expect(fs.calls.filter((c) => c.startsWith('Z:\\'))).toHaveLength(before);
    expect(second.skipped).toContainEqual({ path: 'Z:\\', reason: 'still-unresponsive' });
  });

  it('holds no more stuck calls than it has workers, however many drives hang', async () => {
    const letters = [...'CDEFGHIJKLMNOPQRSTUVWXYZAB'].map((l) => `${l}:\\`);
    const fs = memoryFs({ hung: letters });
    const subject = scanner('win32', fs, {}, { probeTimeoutMs: 5, deadlineMs: 1 });
    await subject.scan();
    // Each stuck call occupies a libuv thread, and there are four of them.
    expect(fs.pending()).toBeLessThanOrEqual(3);
  });

  it('gives up on the remaining drives at the scan deadline, and says so', async () => {
    const fs = memoryFs({ hung: ['C:\\', 'D:\\', 'E:\\'] });
    const scan = await scanner('win32', fs, {}, { probeTimeoutMs: 30, deadlineMs: 1 }).scan();
    expect(scan.skipped.some((s) => s.reason === 'scan-deadline')).toBe(true);
  });

  it('has no unmounted-board detection to run', async () => {
    expect((await scanner('win32', memoryFs({})).scan()).unmounted).toEqual([]);
  });
});

describe('macOS', () => {
  it('looks in /Volumes', async () => {
    const fs = memoryFs({
      dirs: { '/Volumes': ['Macintosh HD', 'RPI-RP2'] },
      files: { '/Volumes/RPI-RP2/INFO_UF2.TXT': RP2040_INFO },
    });
    const { volumes } = await scanner('darwin', fs).scan();
    expect(volumes).toMatchObject([{ path: '/Volumes/RPI-RP2', label: 'RPI-RP2' }]);
  });
});

describe('Linux', () => {
  it.each([
    ['/media/me', '/media/me/RPI-RP2'],
    ['/run/media/me', '/run/media/me/RPI-RP2'],
    ['/mnt', '/mnt/RPI-RP2'],
  ])('looks in %s', async (parent, mount) => {
    const fs = memoryFs({
      dirs: { [parent]: ['RPI-RP2'] },
      files: { [`${mount}/INFO_UF2.TXT`]: RP2040_INFO },
    });
    const { volumes } = await scanner('linux', fs, { USER: 'me' }).scan();
    expect(volumes.map((v) => v.path)).toEqual([mount]);
  });

  it('finds a mount only /proc/mounts knows about, with an escaped space', async () => {
    const fs = memoryFs({
      files: {
        '/proc/mounts': '/dev/sda1 /srv/my\\040pico vfat rw 0 0\n',
        '/srv/my pico/INFO_UF2.TXT': RP2040_INFO,
      },
    });
    const { volumes } = await scanner('linux', fs, { USER: 'me' }).scan();
    expect(volumes.map((v) => v.path)).toEqual(['/srv/my pico']);
  });

  it('takes the user from the home directory when a GUI host set no USER', async () => {
    const fs = memoryFs({
      dirs: { '/media/user': ['RPI-RP2'] },
      files: { '/media/user/RPI-RP2/INFO_UF2.TXT': RP2040_INFO },
    });
    expect((await scanner('linux', fs).scan()).volumes).toHaveLength(1);
  });

  it('accepts the lower-case name a mount option can produce', async () => {
    const fs = memoryFs({
      dirs: { '/mnt': ['pico'] },
      files: { '/mnt/pico/info_uf2.txt': RP2350_INFO },
    });
    const { volumes } = await scanner('linux', fs, { USER: 'me' }).scan();
    expect(volumes[0]?.board.chip).toBe('RP2350');
  });

  it('says a board is present but unmounted, from /dev/disk/by-label', async () => {
    const fs = memoryFs({ dirs: { '/dev/disk/by-label': ['RPI-RP2', 'data'] } });
    const { volumes, unmounted } = await scanner('linux', fs, { USER: 'me' }).scan();
    expect(volumes).toEqual([]);
    expect(unmounted).toEqual([{ device: '/dev/disk/by-label/RPI-RP2' }]);
  });

  it('says so from sysfs when there is no by-label entry either', async () => {
    const fs = memoryFs({
      dirs: { '/sys/bus/usb/devices': ['1-1', '1-1:1.0', 'usb1'] },
      files: {
        '/sys/bus/usb/devices/1-1/idVendor': '2e8a\n',
        '/sys/bus/usb/devices/1-1/idProduct': '000f\n',
      },
    });
    const { unmounted } = await scanner('linux', fs, { USER: 'me' }).scan();
    expect(unmounted).toEqual([{ usbId: '2e8a:000f' }]);
  });

  it('does not call a mounted board unmounted', async () => {
    const fs = memoryFs({
      dirs: { '/mnt': ['RPI-RP2'], '/dev/disk/by-label': ['RPI-RP2'] },
      files: { '/mnt/RPI-RP2/INFO_UF2.TXT': RP2040_INFO },
    });
    expect((await scanner('linux', fs, { USER: 'me' }).scan()).unmounted).toEqual([]);
  });

  it('tells the user how to mount it, naming the headless case', () => {
    const steps = mountRemediation({ device: '/dev/disk/by-label/RP2350' }).join('\n');
    expect(steps).toContain('headless');
    expect(steps).toContain('udisksctl mount -b /dev/disk/by-label/RP2350');
  });

  it('reads no sysfs on other platforms', async () => {
    expect(await scanner('darwin', memoryFs({})).usbIds()).toBeUndefined();
  });
});

describe('parseProcMounts', () => {
  it('keeps removable filesystems and ignores the rest', () => {
    const text = [
      'proc /proc proc rw 0 0',
      '/dev/sda1 /media/me/RPI-RP2 vfat rw 0 0',
      '/dev/sdb1 /media/me/CARD exfat rw 0 0',
      '/dev/nvme0n1p2 / ext4 rw 0 0',
      '',
    ].join('\n');
    expect(parseProcMounts(text)).toEqual(['/media/me/RPI-RP2', '/media/me/CARD']);
  });
});

describe('stillPresent', () => {
  const volume = {
    path: 'E:\\',
    label: 'E:',
    info: { fields: {} },
    board: { accepted: [], source: 'unknown' as const, rp: false },
  };

  it('is false once the drive has gone', async () => {
    expect(await scanner('win32', memoryFs({})).stillPresent(volume)).toBe(false);
  });

  it('is true when a slow drive has not answered, since silence proves nothing', async () => {
    const fs = memoryFs({ hung: ['E:\\'] });
    expect(await scanner('win32', fs, {}, { probeTimeoutMs: 5 }).stillPresent(volume)).toBe(true);
  });
});

describe('samePath', () => {
  const win = buildOsInfo('win32');

  it('treats the spellings of a Windows drive as one', () => {
    expect(samePath('e:', 'E:\\', win)).toBe(true);
    expect(samePath('E:\\', 'e:\\', win)).toBe(true);
    expect(samePath('E:\\', 'F:\\', win)).toBe(false);
  });

  it('is case-sensitive on Linux', () => {
    const linux = buildOsInfo('linux');
    expect(samePath('/mnt/PICO', '/mnt/pico', linux)).toBe(false);
    expect(samePath('/mnt/pico/', '/mnt/pico', linux)).toBe(true);
  });
});
