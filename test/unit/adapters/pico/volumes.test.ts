/**
 * Volume discovery on all three operating systems, from any host.
 *
 * Runs entirely on an in-memory filesystem: no real drive is asked anything, which
 * also lets a drive hang on cue.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { volumeCheck } from '../../../../src/adapters/pico/doctor.js';
import {
  parseFileSystemName,
  parseMountOutput,
  windowsFileSystem,
} from '../../../../src/adapters/pico/runtime.js';
import { noVolume } from '../../../../src/adapters/pico/tools/common.js';
import type {
  VolumeFs,
  VolumeScan,
  VolumeScannerOptions,
} from '../../../../src/adapters/pico/volumes.js';
import {
  mountRemediation,
  parseProcMounts,
  samePath,
  VolumeScanner,
} from '../../../../src/adapters/pico/volumes.js';
import type { PlatformId } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { RP2040_INFO, RP2350_INFO } from './helpers.js';

const absent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

interface Tree {
  files?: Record<string, string>;
  dirs?: Record<string, string[]>;
  /** Calls under these prefixes never return, like a dead network drive. */
  hung?: string[];
  /** Link path to target. Opening one by its own name fails, as O_NOFOLLOW does. */
  symlinks?: Record<string, string>;
}

const eloop = () => Object.assign(new Error('ELOOP'), { code: 'ELOOP' });

/** What every Linux host has, and what a no-follow read of the mount table trips on. */
const LINUX_LINKS: Record<string, string> = { '/proc/mounts': 'self/mounts' };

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
      if (path in { ...LINUX_LINKS, ...tree.symlinks }) throw eloop();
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
  options: Partial<VolumeScannerOptions> = {},
): VolumeScanner {
  return new VolumeScanner({
    os: buildOsInfo(platform, { env }),
    fs,
    mountTypes: async () => new Map([['/Volumes/RPI-RP2', 'msdos']]),
    volumeFileSystem: async () => 'FAT32',
    ...options,
  });
}

describe('Windows', () => {
  it('finds a board on any drive letter', async () => {
    const fs = memoryFs({ files: { 'H:\\INFO_UF2.TXT': RP2040_INFO } });
    const { volumes } = await scanner('win32', fs).scan();
    expect(volumes.map((v) => v.path)).toEqual(['H:\\']);
    expect(volumes[0]?.board.chip).toBe('RP2040');
  });

  it('tries every letter but C, leaving the floppy letters until last', async () => {
    const { searched } = await scanner('win32', memoryFs({})).scan();
    expect(searched).toHaveLength(25);
    expect(searched).not.toContain('C:\\');
    expect(searched[0]).toBe('D:\\');
    expect(searched.at(-1)).toBe('B:\\');
  });

  it.each(['NTFS', 'ReFS', 'CSVFS'])(
    'ignores a drive holding %s, even with INFO_UF2.TXT',
    async (type) => {
      const fs = memoryFs({ files: { 'H:\\INFO_UF2.TXT': RP2040_INFO } });
      const scan = await scanner('win32', fs, {}, { volumeFileSystem: async () => type }).scan();
      expect(scan.volumes).toEqual([]);
      expect(scan.skipped).toEqual([{ path: 'H:\\', reason: 'not-fat', fileSystem: type }]);
    },
  );

  it.each(['FAT', 'FAT32', 'exFAT'])('accepts a %s drive', async (type) => {
    const fs = memoryFs({ files: { 'H:\\INFO_UF2.TXT': RP2040_INFO } });
    const scan = await scanner('win32', fs, {}, { volumeFileSystem: async () => type }).scan();
    expect(scan.volumes.map((v) => v.path)).toEqual(['H:\\']);
  });

  it('accepts no drive when the filesystem cannot be read', async () => {
    const fs = memoryFs({ files: { 'H:\\INFO_UF2.TXT': RP2040_INFO } });
    for (const volumeFileSystem of [
      async () => undefined,
      async () => Promise.reject(new Error('x')),
    ]) {
      const scan = await scanner('win32', fs, {}, { volumeFileSystem }).scan();
      expect(scan.volumes).toEqual([]);
      // Refused out loud: a blocked query must not read as "no board attached".
      expect(scan.skipped).toEqual([{ path: 'H:\\', reason: 'filesystem-unknown' }]);
    }
  });

  it('says why a refused drive was not used, apart from the slow ones', () => {
    const error = noVolume({
      volumes: [],
      unmounted: [],
      searched: ['E:\\', 'F:\\', 'G:\\'],
      skipped: [
        { path: 'E:\\', reason: 'filesystem-unknown' },
        { path: 'F:\\', reason: 'not-fat', fileSystem: 'NTFS' },
        { path: 'G:\\', reason: 'timed-out' },
      ],
    });
    expect(error.hint).toContain('did not answer in time and were skipped: G:\\.');
    expect(error.hint).toContain('E:\\ holds INFO_UF2.TXT, but Windows did not confirm');
    expect(error.hint).toContain('PowerShell may be blocked');
    expect(error.hint).toContain('F:\\ holds INFO_UF2.TXT but is NTFS');
    expect(error.hint).not.toContain('skipped: E:');
  });

  it('has the doctor name a refused drive, where it used to report none', () => {
    const scan = (skipped: VolumeScan['skipped']): VolumeScan => ({
      volumes: [],
      unmounted: [],
      searched: ['E:\\'],
      skipped,
    });
    const refused = volumeCheck(scan([{ path: 'E:\\', reason: 'filesystem-unknown' }]));
    expect(refused.status).toBe('warn');
    expect(refused.summary).toBe('A UF2 drive was found but not used: E:\\.');
    expect(refused.detail).toContain('did not confirm a local FAT filesystem');
    // A drive that was merely slow is still "none attached", with the BOOTSEL advice.
    const slow = volumeCheck(scan([{ path: 'E:\\', reason: 'timed-out' }]));
    expect(slow.summary).toBe('No UF2 drive is attached.');
  });

  it('waits longer for the filesystem answer than for a drive probe', async () => {
    const fs = memoryFs({ files: { 'H:\\INFO_UF2.TXT': RP2040_INFO } });
    const slow = () => new Promise<string>((resolve) => setTimeout(() => resolve('FAT'), 60));
    const scan = await scanner('win32', fs, {}, { probeTimeoutMs: 20, volumeFileSystem: slow });
    expect((await scan.scan()).volumes.map((v) => v.path)).toEqual(['H:\\']);
  });

  it('accepts no drive when the filesystem answer never comes', async () => {
    const fs = memoryFs({ files: { 'H:\\INFO_UF2.TXT': RP2040_INFO } });
    const never = () => new Promise<string>(() => {});
    const options = { fileSystemTimeoutMs: 20, volumeFileSystem: never };
    expect((await scanner('win32', fs, {}, options).scan()).volumes).toEqual([]);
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
    const letters = [...'DEFGHIJKLMNOPQRSTUVWXYZAB'].map((l) => `${l}:\\`);
    const fs = memoryFs({ hung: letters });
    const subject = scanner('win32', fs, {}, { probeTimeoutMs: 5, deadlineMs: 1 });
    await subject.scan();
    // Each stuck call occupies a libuv thread, and there are four of them.
    expect(fs.pending()).toBeLessThanOrEqual(3);
  });

  it('gives up on the remaining drives at the scan deadline, and says so', async () => {
    const fs = memoryFs({ hung: ['D:\\', 'F:\\', 'E:\\'] });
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

  it('ignores a volume that is not FAT even when it carries INFO_UF2.TXT', async () => {
    const fs = memoryFs({
      dirs: { '/Volumes': ['Evil', 'RPI-RP2'] },
      files: {
        '/Volumes/Evil/INFO_UF2.TXT': RP2040_INFO,
        '/Volumes/RPI-RP2/INFO_UF2.TXT': RP2040_INFO,
      },
    });
    const { volumes } = await scanner(
      'darwin',
      fs,
      {},
      {
        mountTypes: async () =>
          new Map([
            ['/Volumes/Evil', 'hfs'],
            ['/Volumes/RPI-RP2', 'msdos'],
          ]),
      },
    ).scan();
    expect(volumes.map((v) => v.path)).toEqual(['/Volumes/RPI-RP2']);
  });

  it('accepts no volume when the mount types cannot be read', async () => {
    const fs = memoryFs({
      dirs: { '/Volumes': ['RPI-RP2'] },
      files: { '/Volumes/RPI-RP2/INFO_UF2.TXT': RP2040_INFO },
    });
    const { volumes } = await scanner(
      'darwin',
      fs,
      {},
      { mountTypes: async () => undefined },
    ).scan();
    expect(volumes).toEqual([]);
  });

  it('fails closed when a volume name injects a line into the mount table', () => {
    // A volume called "X\n/dev/disk9s1 on /Volumes/Evil (msdos, local)" on an HFS+ disk.
    const forged = [
      '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
      '/dev/disk4s1 on /Volumes/X',
      '/dev/disk9s1 on /Volumes/Evil (msdos, local) (hfs, local, journaled)',
      '',
    ].join('\n');
    expect(parseMountOutput(forged).size).toBe(0);
  });

  it('fails closed on any line it does not recognise', () => {
    expect(parseMountOutput('/dev/disk3s1s1 on / (apfs, local)\nsomething else\n').size).toBe(0);
  });

  describe('autofs map entries on a stock Mac', () => {
    const stock = readFileSync(
      new URL('../../../fixtures/uf2/mount/darwin-stock-autofs.synthetic.txt', import.meta.url),
      'utf8',
    );

    it('ignores the map auto_home and map -hosts lines and accepts the msdos volume', () => {
      const types = parseMountOutput(stock);
      expect(types.get('/Volumes/RPI-RP2')).toBe('msdos');
      expect(types.get('/')).toBe('apfs');
      expect(types.has('/System/Volumes/Data/home')).toBe(false);
      expect(types.has('/Network/Hosts')).toBe(false);
    });

    it('reads an autofs mount that has a device as an ordinary autofs entry, never FAT', () => {
      const types = parseMountOutput(`${stock}auto_home on /home (autofs, nobrowse)\n`);
      expect(types.get('/home')).toBe('autofs');
    });

    it('finds the UF2 volume through the scanner on that output', async () => {
      const fs = memoryFs({
        dirs: { '/Volumes': ['RPI-RP2'] },
        files: { '/Volumes/RPI-RP2/INFO_UF2.TXT': RP2040_INFO },
      });
      const { volumes } = await scanner(
        'darwin',
        fs,
        {},
        { mountTypes: async () => parseMountOutput(stock) },
      ).scan();
      expect(volumes.map((v) => v.path)).toEqual(['/Volumes/RPI-RP2']);
    });

    it.each([
      ['an unrecognised line', `${stock}something else\n`],
      ['a map line that is not autofs', `map auto_home on /home (hfs, local)\n${stock}`],
      ['a map line with no suffix', `${stock}map auto_home on /home\n`],
      [
        'an unclosed autofs group swallowing the real suffix',
        `${stock}/dev/disk4s1 on /Volumes/A (msdos, local)\nmap x on /z (autofs, nobrowse (hfs, local)\n`,
      ],
      ['an autofs options list holding parentheses', `${stock}map x on /z (autofs, a (b) c)\n`],
      [
        'an autofs group followed by the real type',
        `${stock}map x on /z (autofs, nobrowse) tail (hfs, local)\n`,
      ],
    ])('empties the table for %s', (_name, text) => {
      expect(parseMountOutput(text).size).toBe(0);
    });
  });

  describe('forged volume names', () => {
    it('does not read an earlier group as the type when the name holds parentheses', () => {
      const types = parseMountOutput(
        '/dev/disk9s1 on /Volumes/Y (msdos, local (hfs, local, journaled)\n',
      );
      expect(types.get('/Volumes/Y (msdos, local')).toBe('hfs');
      expect([...types.values()]).not.toContain('msdos');
    });

    it('keeps the real final group when the name ends in an autofs fragment', () => {
      const types = parseMountOutput('/dev/disk9s1 on /Volumes/Z (autofs, nobrowse (hfs, local)\n');
      expect(types.get('/Volumes/Z (autofs, nobrowse')).toBe('hfs');
    });

    it('empties the table when a newline leaves a fragment with no suffix', () => {
      const text =
        '/dev/disk9s1 on /Volumes/map x on /z (autofs, nobrowse\n/dev/disk9s1 on /Volumes/B (hfs, local)\n';
      expect(parseMountOutput(text).size).toBe(0);
    });

    it('empties the table when a name forges a second claim on a real mount point', () => {
      const text = [
        '/dev/disk4s1 on /Volumes/A (hfs, local, journaled)',
        '/dev/disk5s1 on /Volumes/A (msdos, local)',
        '/dev/x on /Volumes/B (hfs, local, journaled)',
        '',
      ].join('\n');
      expect(parseMountOutput(text).size).toBe(0);
    });

    it('empties the table for a name with a newline and autofs text before the real line', () => {
      const text = [
        '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
        '/dev/disk9s1 on /Volumes/N',
        'map x on /z (autofs, nobrowse)',
        '/dev/disk9s1 on /Volumes/RPI-RP2 (msdos, local) (hfs, local)',
        '',
      ].join('\n');
      expect(parseMountOutput(text).size).toBe(0);
    });
  });

  it('parses the system mount table', () => {
    const types = parseMountOutput(
      '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n/dev/disk4s1 on /Volumes/RPI-RP2 (msdos, local, nodev, nosuid, noowners)\n',
    );
    expect(types.get('/Volumes/RPI-RP2')).toBe('msdos');
    expect(types.get('/')).toBe('apfs');
  });
});

describe('Linux', () => {
  it.each([
    ['/media/me/RPI-RP2', 'vfat'],
    ['/run/media/me/RPI-RP2', 'msdos'],
    ['/mnt/RPI-RP2', 'exfat'],
  ])('finds the FAT mount %s (%s) through /proc/self/mounts', async (mount, type) => {
    const fs = memoryFs({
      files: {
        '/proc/self/mounts': `/dev/sda1 ${mount} ${type} rw 0 0\n`,
        [`${mount}/INFO_UF2.TXT`]: RP2040_INFO,
      },
    });
    const { volumes } = await scanner('linux', fs, { USER: 'me' }).scan();
    expect(volumes.map((v) => v.path)).toEqual([mount]);
  });

  it.each(['ext4', 'ntfs', 'fuseblk', 'hfsplus', 'nfs4', 'cifs'])(
    'ignores a %s mount that carries INFO_UF2.TXT, since a symlink on it could aim anywhere',
    async (type) => {
      const fs = memoryFs({
        files: {
          '/proc/self/mounts': `/dev/sdb1 /mnt/evil ${type} rw 0 0\n`,
          '/mnt/evil/INFO_UF2.TXT': RP2040_INFO,
        },
      });
      const scan = await scanner('linux', fs, { USER: 'me' }).scan();
      expect(scan.volumes).toEqual([]);
    },
  );

  it('does not list bare children of /media or /mnt as candidates', async () => {
    const fs = memoryFs({
      dirs: { '/media': ['x'], '/mnt': ['y'], '/media/me': ['z'] },
      files: { '/mnt/y/INFO_UF2.TXT': RP2040_INFO },
    });
    const scan = await scanner('linux', fs, { USER: 'me' }).scan();
    expect(scan.searched).toEqual([]);
    expect(scan.volumes).toEqual([]);
  });

  it('skips a volume root that is a symlink', async () => {
    const fs = {
      ...memoryFs({
        files: {
          '/proc/self/mounts': '/dev/sda1 /srv/pico vfat rw 0 0\n',
          '/srv/pico/INFO_UF2.TXT': RP2040_INFO,
        },
      }),
      isSymlink: async (p: string) => p === '/srv/pico',
    };
    expect((await scanner('linux', fs).scan()).volumes).toEqual([]);
  });

  it('finds a mount only the mount table knows about, with an escaped space', async () => {
    const fs = memoryFs({
      files: {
        '/proc/self/mounts': '/dev/sda1 /srv/my\\040pico vfat rw 0 0\n',
        '/srv/my pico/INFO_UF2.TXT': RP2040_INFO,
      },
    });
    const { volumes } = await scanner('linux', fs, { USER: 'me' }).scan();
    expect(volumes.map((v) => v.path)).toEqual(['/srv/my pico']);
  });

  it('accepts the lower-case name a mount option can produce', async () => {
    const fs = memoryFs({
      files: {
        '/proc/self/mounts': '/dev/sda1 /mnt/pico vfat rw 0 0\n',
        '/mnt/pico/info_uf2.txt': RP2350_INFO,
      },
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
      dirs: { '/dev/disk/by-label': ['RPI-RP2'] },
      files: {
        '/proc/self/mounts': '/dev/sda1 /mnt/RPI-RP2 vfat rw 0 0\n',
        '/mnt/RPI-RP2/INFO_UF2.TXT': RP2040_INFO,
      },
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

describe('Linux mount table and no-follow reads', () => {
  it('reads the mount table through a path that is not a symlink, so O_NOFOLLOW cannot refuse it', async () => {
    const fs = memoryFs({
      files: {
        '/proc/self/mounts': '/dev/sda1 /media/me/RPI-RP2 vfat rw 0 0\n',
        '/media/me/RPI-RP2/INFO_UF2.TXT': RP2040_INFO,
      },
    });
    await expect(fs.readText('/proc/mounts', 1024)).rejects.toMatchObject({ code: 'ELOOP' });
    const scan = await scanner('linux', fs, { USER: 'me' }).scan();
    expect(scan.volumes.map((v) => v.path)).toEqual(['/media/me/RPI-RP2']);
    expect(fs.calls).toContain('/proc/self/mounts');
  });

  it('finds no drive when the only copy of the table sits behind the symlink', async () => {
    const fs = memoryFs({
      files: {
        '/proc/mounts': '/dev/sda1 /media/me/RPI-RP2 vfat rw 0 0\n',
        '/media/me/RPI-RP2/INFO_UF2.TXT': RP2040_INFO,
      },
    });
    expect((await scanner('linux', fs, { USER: 'me' }).scan()).volumes).toEqual([]);
  });

  it('still refuses a symlinked INFO_UF2.TXT inside a FAT mount', async () => {
    const fs = memoryFs({
      files: {
        '/proc/self/mounts': '/dev/sda1 /mnt/pico vfat rw 0 0\n',
        '/mnt/pico/INFO_UF2.TXT': RP2040_INFO,
      },
      symlinks: { '/mnt/pico/INFO_UF2.TXT': '/etc/passwd' },
    });
    expect((await scanner('linux', fs, { USER: 'me' }).scan()).volumes).toEqual([]);
  });
});

describe('parseProcMounts', () => {
  it('keeps removable filesystems and ignores the rest', () => {
    const text = [
      'proc /proc proc rw 0 0',
      '/dev/sda1 /media/me/RPI-RP2 vfat rw 0 0',
      '/dev/sdb1 /media/me/CARD exfat rw 0 0',
      '/dev/nvme0n1p2 / ext4 rw 0 0',
      '/dev/sdc1 /media/me/MAC hfsplus rw 0 0',
      '/dev/sdd1 /media/me/WIN fuseblk rw 0 0',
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

describe('the Windows filesystem query', () => {
  const windows = buildOsInfo('win32', { env: { SystemRoot: 'C:\\Windows' } });
  const capture = (name: string) =>
    readFileSync(
      new URL(`../../../fixtures/powershell/5.1/win32/${name}`, import.meta.url),
      'utf8',
    );

  it('reads the one word the query prints, and treats anything else as unknown', () => {
    expect(parseFileSystemName(capture('filesystem-c-ntfs.txt'))).toBe('NTFS');
    expect(parseFileSystemName(capture('filesystem-c-ntfs-constrained.txt'))).toBe('NTFS');
    expect(parseFileSystemName(capture('filesystem-fat32.synthetic.txt'))).toBe('FAT32');
    expect(parseFileSystemName(capture('filesystem-no-volume.txt'))).toBeUndefined();
    expect(parseFileSystemName('Cannot create type. Only core types are supported')).toBe(
      undefined,
    );
  });

  it('asks about the drive letter alone, through the system PowerShell', async () => {
    const runner = new FakeProcessRunner()
      .on('powershell.exe')
      .reply({ stdout: capture('filesystem-fat32.synthetic.txt') });
    expect(await windowsFileSystem({ os: windows, runner }, 'e:\\')).toBe('FAT32');
    expect(runner.calls.map((c) => c.command)).toEqual([
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ]);
    const script = runner.calls[0]?.args.at(-1) ?? '';
    // Filtered by WMI, so a hung network drive elsewhere is never asked.
    expect(script).toContain("-Filter 'DeviceID=''E:''");
    expect(script).not.toContain('Where-Object');
    // Network drives report whatever their server claims, so they are filtered out.
    expect(script).toContain('DriveType<>4');
    // Double quotes would be escaped on the way through the Windows command line.
    expect(script).not.toContain('"');
    expect(runner.calls[0]?.args).not.toContain('-ExecutionPolicy');
  });

  it('starts nothing for a root that is not a drive letter, or off Windows', async () => {
    const runner = new FakeProcessRunner();
    expect(await windowsFileSystem({ os: windows, runner }, '\\\\server\\share\\')).toBeUndefined();
    expect(await windowsFileSystem({ os: buildOsInfo('linux'), runner }, 'E:\\')).toBeUndefined();
    expect(runner.calls).toEqual([]);
  });

  it('answers unknown when PowerShell fails or prints nothing, so no drive is accepted', async () => {
    for (const reply of [{ code: 1, stderr: 'Access is denied.' }, { stdout: '' }]) {
      const runner = new FakeProcessRunner().on('powershell.exe').reply(reply);
      expect(await windowsFileSystem({ os: windows, runner }, 'E:\\')).toBeUndefined();
    }
  });
});
