/**
 * CircuitPython drives: finding them, and not hanging on a dead one.
 *
 * The filesystem is injected, so these exercise every platform's paths on any
 * host and never read a real volume.
 */

import type { Dirent } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  copyToVolume,
  detectVolumes,
  listVolume,
  parseBootOut,
  volumeCandidates,
} from '../../../../src/adapters/micropython/drive.js';
import { isEmbeddedError } from '../../../../src/core/errors.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { driveOptions, fixture } from './helpers.js';

const never = <T>() => new Promise<T>(() => {});
const BOOT_OUT = fixture('boot_out-circuitpython.handwritten.txt');
const linux = buildOsInfo('linux', { env: { USER: 'ada' } });
const windows = buildOsInfo('win32');
const mac = buildOsInfo('darwin');

describe('volumeCandidates', () => {
  it('skips floppy letters and the system disk on Windows', () => {
    const letters = volumeCandidates(windows);
    expect(letters[0]).toBe('D:\\');
    expect(letters).toHaveLength(23);
    expect(letters).not.toContain('C:\\');
    expect(letters).not.toContain('A:\\');
  });

  it('knows the macOS and both Linux mount points', () => {
    expect(volumeCandidates(mac)).toEqual(['/Volumes/CIRCUITPY']);
    expect(volumeCandidates(linux)).toEqual(['/media/ada/CIRCUITPY', '/run/media/ada/CIRCUITPY']);
  });
});

describe('parseBootOut', () => {
  it('reads the version and board, and leaves the chip serial out', () => {
    const parsed = parseBootOut(BOOT_OUT);
    expect(parsed).toEqual({ version: '9.2.1', boardId: 'raspberry_pi_pico' });
    expect(JSON.stringify(parsed)).not.toContain('UID');
  });

  it('rejects a file from anything else', () => {
    expect(parseBootOut('some other boot log')).toBeUndefined();
  });
});

describe('detectVolumes', () => {
  it('finds a Windows drive by its boot_out.txt, whatever its label', async () => {
    const io = {
      readFile: async (file: string) => {
        if (file === 'G:\\boot_out.txt') return BOOT_OUT;
        throw new Error('missing');
      },
    };
    expect(await detectVolumes(windows, driveOptions(io))).toEqual([
      { path: 'G:\\', version: '9.2.1', boardId: 'raspberry_pi_pico' },
    ]);
  });

  it('accepts a labelled POSIX mount even when boot_out.txt cannot be read', async () => {
    const io = {
      stat: async (file: string) => {
        if (file === '/media/ada/CIRCUITPY') return { isDirectory: () => true };
        throw new Error('missing');
      },
    };
    expect(await detectVolumes(linux, driveOptions(io))).toEqual([
      { path: '/media/ada/CIRCUITPY' },
    ]);
  });

  it('survives every drive hanging, within about one deadline in total', async () => {
    const started = Date.now();
    const found = await detectVolumes(windows, driveOptions({ readFile: never }, 60));
    expect(found).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('still finds a live drive beside a dead one', async () => {
    const io = {
      readFile: (file: string) =>
        file === 'E:\\boot_out.txt' ? Promise.resolve(BOOT_OUT) : never<string>(),
    };
    const found = await detectVolumes(windows, driveOptions(io, 60));
    expect(found.map((v) => v.path)).toEqual(['E:\\']);
  });
});

describe('detectVolumes with several boards', () => {
  const names = (list: string[]) => list.map((name) => ({ name })) as unknown as Dirent[];
  const bootOut = (board: string) =>
    `Adafruit CircuitPython 9.2.1 on 2025-01-01; ${board}\nBoard ID:${board}\n`;

  function mounted(parents: Record<string, string[]>, boards: Record<string, string>) {
    return {
      readdir: async (dir: string) => {
        const list = parents[dir];
        if (!list) throw new Error('missing');
        return names(list);
      },
      readFile: async (file: string) => {
        const board = boards[file];
        if (!board) throw new Error('missing');
        return bootOut(board);
      },
    };
  }

  it('finds the second macOS board at /Volumes/CIRCUITPY 1, after the first', async () => {
    const io = mounted(
      { '/Volumes': ['Macintosh HD', 'CIRCUITPY 1', 'CIRCUITPY'] },
      {
        '/Volumes/CIRCUITPY/boot_out.txt': 'pico',
        '/Volumes/CIRCUITPY 1/boot_out.txt': 'feather',
      },
    );
    const found = await detectVolumes(mac, driveOptions(io));
    expect(found.map((v) => [v.path, v.boardId])).toEqual([
      ['/Volumes/CIRCUITPY', 'pico'],
      ['/Volumes/CIRCUITPY 1', 'feather'],
    ]);
  });

  it('finds a lone macOS board that took the name CIRCUITPY 1', async () => {
    const io = mounted(
      { '/Volumes': ['CIRCUITPY 1'] },
      { '/Volumes/CIRCUITPY 1/boot_out.txt': 'x' },
    );
    expect((await detectVolumes(mac, driveOptions(io))).map((v) => v.path)).toEqual([
      '/Volumes/CIRCUITPY 1',
    ]);
  });

  it('finds Linux CIRCUITPY1 under /media and /run/media, plain label first', async () => {
    const io = mounted(
      {
        '/media/ada': ['CIRCUITPY1', 'CIRCUITPY', 'backup'],
        '/run/media/ada': ['CIRCUITPY2'],
      },
      {
        '/media/ada/CIRCUITPY/boot_out.txt': 'a',
        '/media/ada/CIRCUITPY1/boot_out.txt': 'b',
        '/run/media/ada/CIRCUITPY2/boot_out.txt': 'c',
      },
    );
    expect((await detectVolumes(linux, driveOptions(io))).map((v) => v.path)).toEqual([
      '/media/ada/CIRCUITPY',
      '/media/ada/CIRCUITPY1',
      '/run/media/ada/CIRCUITPY2',
    ]);
  });

  it('returns the same order whatever order the directory listing arrives in', async () => {
    const boards = {
      '/Volumes/CIRCUITPY/boot_out.txt': 'a',
      '/Volumes/CIRCUITPY 1/boot_out.txt': 'b',
      '/Volumes/CIRCUITPY 2/boot_out.txt': 'c',
    };
    const one = await detectVolumes(
      mac,
      driveOptions(mounted({ '/Volumes': ['CIRCUITPY 2', 'CIRCUITPY', 'CIRCUITPY 1'] }, boards)),
    );
    const two = await detectVolumes(
      mac,
      driveOptions(mounted({ '/Volumes': ['CIRCUITPY 1', 'CIRCUITPY 2', 'CIRCUITPY'] }, boards)),
    );
    expect(one.map((v) => v.path)).toEqual(two.map((v) => v.path));
    expect(one).toHaveLength(3);
  });

  it('ignores volumes whose names only resemble the label', async () => {
    const io = mounted({ '/Volumes': ['CIRCUITPY-BACKUP', 'MY CIRCUITPY', 'CIRCUITPY x'] }, {});
    expect(await detectVolumes(mac, driveOptions(io))).toEqual([]);
  });

  it('still finds the plain label when the parent cannot be listed', async () => {
    const io = {
      readdir: async () => {
        throw new Error('denied');
      },
      readFile: async (file: string) => {
        if (file === '/Volumes/CIRCUITPY/boot_out.txt') return bootOut('pico');
        throw new Error('missing');
      },
    };
    expect((await detectVolumes(mac, driveOptions(io))).map((v) => v.path)).toEqual([
      '/Volumes/CIRCUITPY',
    ]);
  });

  it('finds two Windows boards that share the label CIRCUITPY, at different letters, in letter order', async () => {
    const io = {
      readFile: async (file: string) => {
        if (file === 'H:\\boot_out.txt') return bootOut('b');
        if (file === 'E:\\boot_out.txt') return bootOut('a');
        throw new Error('missing');
      },
    };
    const found = await detectVolumes(windows, driveOptions(io));
    expect(found.map((v) => [v.path, v.boardId])).toEqual([
      ['E:\\', 'a'],
      ['H:\\', 'b'],
    ]);
  });
});

describe('listVolume', () => {
  it('lists names without touching the board’s serial port', async () => {
    const io = {
      readdir: async () => [{ name: 'lib', isDirectory: () => true }] as unknown as Dirent[],
    };
    expect(await listVolume(linux, '/media/ada/CIRCUITPY', '', driveOptions(io))).toEqual([
      { name: 'lib', isDirectory: true },
    ]);
  });

  it('gives up on a dead drive with a retryable timeout', async () => {
    await expect(
      listVolume(linux, '/media/ada/CIRCUITPY', '', driveOptions({ readdir: never }, 30)),
    ).rejects.toSatisfy((err) => isEmbeddedError(err, 'TIMEOUT') && err.retryable);
  });
});

describe('copyToVolume', () => {
  const volume = '/media/ada/CIRCUITPY';
  const live = (copies: string[]) => ({
    stat: async (file: string) => ({ isDirectory: () => file === volume }),
    mkdir: async () => undefined,
    copyFile: async (_from: string, to: string) => {
      copies.push(to);
    },
    flush: async () => undefined,
  });

  it('puts a file in the root under its own name', async () => {
    const copies: string[] = [];
    const written = await copyToVolume(
      linux,
      {
        local: '/p/code.py',
        tree: { kind: 'file', files: 1, bytes: 9, relativeFiles: [] },
        volume,
        remotePath: '',
        name: 'code.py',
      },
      driveOptions(live(copies)),
    );
    expect(copies).toEqual([`${volume}/code.py`]);
    expect(written).toEqual(['code.py']);
  });

  it('places a folder inside an existing directory, keeping its tree', async () => {
    const copies: string[] = [];
    await copyToVolume(
      linux,
      {
        local: '/p/app',
        tree: {
          kind: 'directory',
          files: 2,
          bytes: 9,
          relativeFiles: ['main.py', 'sub/mod.py'],
        },
        volume,
        remotePath: '',
        name: 'app',
      },
      driveOptions(live(copies)),
    );
    expect(copies).toEqual([`${volume}/app/main.py`, `${volume}/app/sub/mod.py`]);
  });

  it('times out on a drive that stops answering mid-copy', async () => {
    const copy = {
      local: '/p/code.py',
      tree: { kind: 'file' as const, files: 1, bytes: 0, relativeFiles: [] },
      volume,
      remotePath: '',
      name: 'code.py',
    };
    await expect(
      copyToVolume(linux, copy, driveOptions({ ...live([]), copyFile: never }, 30)),
    ).rejects.toSatisfy((err) => isEmbeddedError(err, 'TIMEOUT'));
  });

  it('reports a read-only drive as a failed copy', async () => {
    const copy = {
      local: '/p/code.py',
      tree: { kind: 'file' as const, files: 1, bytes: 0, relativeFiles: [] },
      volume,
      remotePath: '',
      name: 'code.py',
    };
    const io = {
      ...live([]),
      copyFile: () => Promise.reject(new Error('EROFS: read-only file system')),
    };
    await expect(copyToVolume(linux, copy, driveOptions(io))).rejects.toSatisfy((err) =>
      isEmbeddedError(err, 'FLASH_FAILED'),
    );
  });
});
