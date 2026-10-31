/**
 * The copy, in a temp directory, with failures injected where a real board causes
 * them. No real drive is involved: `EIO` at the end of a copy is simulated here,
 * because producing it for real means flashing a board.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CopyRequest } from '../../../../src/adapters/pico/copy.js';
import { copyToVolume, realCopyFs } from '../../../../src/adapters/pico/copy.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import type { CopyHooks } from './helpers.js';
import { errno, FAM, hookedCopyFs, image, tempDir, universalImage } from './helpers.js';

let root: string;
let source: string;
let destination: string;
const data = image(FAM.RP2040, 200);

beforeEach(async () => {
  root = await tempDir('embedded-mcp-copy-');
  source = path.join(root, 'app.uf2');
  destination = path.join(root, 'NEW.UF2');
  await fs.writeFile(source, data);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function copy(hooks: CopyHooks = {}, overrides: Partial<CopyRequest> = {}) {
  return copyToVolume({
    source,
    destination,
    totalBytes: data.length,
    completeAt: data.length,
    fs: hookedCopyFs(root, hooks),
    ...overrides,
  });
}

async function failure(run: Promise<unknown>): Promise<EmbeddedError> {
  const err = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (err instanceof EmbeddedError) return err;
  throw new Error(`expected an EmbeddedError, got ${String(err)}`);
}

describe('a copy that goes well', () => {
  it('writes the file byte for byte', async () => {
    const outcome = await copy();
    expect(outcome).toEqual({ bytesWritten: data.length, ended: 'clean' });
    expect(await fs.readFile(destination)).toEqual(data);
  });

  it('flushes before it closes', async () => {
    const order: string[] = [];
    const base = hookedCopyFs(root);
    await copy(
      {},
      {
        fs: {
          openRead: base.openRead,
          async openWrite(p) {
            const writer = await base.openWrite(p);
            return {
              write: (b, o, l) => writer.write(b, o, l),
              sync: async () => {
                order.push('sync');
                await writer.sync();
              },
              close: async () => {
                order.push('close');
                await writer.close();
              },
            };
          },
        },
      },
    );
    expect(order.slice(0, 2)).toEqual(['sync', 'close']);
  });

  it('continues after a short write', async () => {
    const base = hookedCopyFs(root);
    await copy(
      {},
      {
        fs: {
          openRead: base.openRead,
          async openWrite(p) {
            const writer = await base.openWrite(p);
            return {
              write: (b, o, l) => writer.write(b, o, Math.min(l, 777)),
              sync: () => writer.sync(),
              close: () => writer.close(),
            };
          },
        },
      },
    );
    expect(await fs.readFile(destination)).toEqual(data);
  });

  it('reports progress in rising order', async () => {
    const seen: number[] = [];
    await copy(
      {},
      {
        onProgress: async (written) => {
          seen.push(written);
        },
      },
    );
    expect(seen.at(-1)).toBe(data.length);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });
});

describe('the board rebooting under the copy', () => {
  it('does not treat EIO from the flush as a failure once every byte is written', async () => {
    const outcome = await copy({ syncError: errno('EIO') });
    expect(outcome).toMatchObject({
      bytesWritten: data.length,
      ended: 'interrupted',
      interruption: { stage: 'flush', code: 'EIO' },
    });
  });

  it('does not treat the drive vanishing at close as a failure', async () => {
    const outcome = await copy({ closeError: errno('ENOENT') });
    expect(outcome).toMatchObject({
      ended: 'interrupted',
      interruption: { stage: 'close', code: 'ENOENT' },
    });
  });

  it('accepts a write failing past the point a shorter image completes', async () => {
    // An RP2350 reboots on the absolute image, one block before the end of blink.uf2.
    const universal = universalImage();
    await fs.writeFile(source, universal);
    const outcome = await copy(
      { failWriteAfter: { bytes: 6 * 512, error: errno('ENODEV') } },
      { totalBytes: universal.length, completeAt: 6 * 512 },
    );
    expect(outcome).toMatchObject({
      bytesWritten: 6 * 512,
      ended: 'interrupted',
      interruption: { stage: 'write', code: 'ENODEV' },
    });
  });
});

describe('a copy that really failed', () => {
  it('fails when the drive goes before a complete image was written', async () => {
    const err = await failure(copy({ failWriteAfter: { bytes: 512, error: errno('ENODEV') } }));
    expect(err.code).toBe('FLASH_FAILED');
    expect(err.message).toContain(`512 of ${data.length}`);
    expect(err.details).toMatchObject({ stage: 'write', code: 'ENODEV' });
  });

  it('fails when the flush errors with bytes still short of an image', async () => {
    const err = await failure(copy({ syncError: errno('EIO') }, { completeAt: data.length + 512 }));
    expect(err.code).toBe('FLASH_FAILED');
  });

  it('names a read-only mount as a permission problem', async () => {
    const base = hookedCopyFs(root);
    const err = await failure(
      copy(
        {},
        {
          fs: {
            openRead: base.openRead,
            openWrite: async () => {
              throw errno('EROFS');
            },
          },
        },
      ),
    );
    expect(err.code).toBe('PERMISSION_DENIED');
    expect(err.remediation?.join(' ')).toContain('udisksctl');
  });

  it('stops when cancelled, and says flash may be partly written', async () => {
    const controller = new AbortController();
    const err = await failure(
      copy(
        {},
        {
          signal: controller.signal,
          onProgress: async () => {
            controller.abort();
          },
        },
      ),
    );
    expect(err.code).toBe('CANCELLED');
    expect(err.hint).toContain('partly written');
  });
});

describe('the real writer', () => {
  it.skipIf(process.platform === 'win32')(
    'refuses to follow a symlink named like the destination, and leaves its target alone',
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pico-nofollow-'));
      try {
        const victim = path.join(dir, 'zshrc');
        await fs.writeFile(victim, 'precious');
        const link = path.join(dir, 'NEW.UF2');
        await fs.symlink(victim, link);
        await expect(realCopyFs.openWrite(link)).rejects.toMatchObject({ code: 'ELOOP' });
        expect(await fs.readFile(victim, 'utf8')).toBe('precious');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});
