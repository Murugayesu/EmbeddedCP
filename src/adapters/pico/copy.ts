/**
 * Copying a UF2 onto a bootloader's drive, where success looks like failure.
 *
 * The drive is not a disk. It is a virtual filesystem inside a chip that reboots
 * the instant it holds a complete image, usually while the operating system is
 * still finishing the write. So the last thing the copying program sees on a
 * perfectly good flash is the device vanishing: `EIO` from the flush, `ENOENT` from
 * the close. That is why ordinary copy tools report failures here (macOS 14.0's `cp`
 * famously did, [R]). The opposite trap is just as real: a copy can end cleanly and
 * have achieved nothing, because the bootloader ignored every block.
 *
 * So the outcome of the copy is never the verdict. This module streams the file,
 * flushes it, and reports how it ended; the caller decides by looking for the
 * volume gone or the USB device moved. An error is only forgiven once the bytes
 * that complete an image have been written, and only if that confirmation follows.
 *
 * The stream is a plain open/write/sync rather than `fs.copyFile`, whose
 * platform copy paths give no such control over where the failure lands.
 *
 * [R] The failures handled here are injected in tests. No real board has been
 * flashed through this, so which error each OS raises at that moment is unobserved,
 * which is why any error past the image end defers to the reboot check rather than
 * being matched by name.
 */

import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { EmbeddedError } from '../../core/errors.js';
import { UF2_BLOCK_SIZE } from './uf2.js';

/** Whole blocks, because the bootloader sees writes as 512-byte sectors. */
const CHUNK_BYTES = 128 * UF2_BLOCK_SIZE;

export interface CopyReader {
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

export interface CopyWriter {
  write(buffer: Buffer, offset: number, length: number): Promise<{ bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** Injected so a test can fail at the exact moment a real board would vanish. */
export interface CopyFs {
  openRead(path: string): Promise<CopyReader>;
  openWrite(path: string): Promise<CopyWriter>;
}

export const realCopyFs: CopyFs = {
  openRead: (path) => fs.open(path, 'r'),
  // A symlink named NEW.UF2 on a volume that is not the bootloader's would otherwise be
  // followed, and the firmware written over the file it points to. O_NOFOLLOW does not
  // exist on Windows, so the lstat is what refuses there; it is kept on POSIX too, which
  // leaves O_NOFOLLOW to close the gap between the check and the open.
  openWrite: async (path) => {
    if ((await fs.lstat(path).catch(() => undefined))?.isSymbolicLink()) {
      throw Object.assign(new Error(`${path} is a symbolic link`), { code: 'ELOOP' });
    }
    return fs.open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
      0o644,
    );
  },
};

export type CopyStage = 'write' | 'flush' | 'close';

export interface CopyOutcome {
  bytesWritten: number;
  /** `interrupted` means the device went away after a complete image was written. */
  ended: 'clean' | 'interrupted';
  interruption?: { stage: CopyStage; code?: string; message: string };
}

export interface CopyRequest {
  source: string;
  destination: string;
  totalBytes: number;
  /** Past this many bytes the board may reboot, so an error is not yet a failure. */
  completeAt: number;
  fs?: CopyFs;
  signal?: AbortSignal;
  onProgress?: (bytesWritten: number) => Promise<void>;
}

export async function copyToVolume(request: CopyRequest): Promise<CopyOutcome> {
  const { source, destination, totalBytes, completeAt, signal, onProgress } = request;
  const copyFs = request.fs ?? realCopyFs;

  const reader = await copyFs.openRead(source);
  let writer: CopyWriter;
  try {
    writer = await copyFs.openWrite(destination);
  } catch (err) {
    await reader.close().catch(() => undefined);
    throw openFailure(destination, err);
  }

  let written = 0;
  const interrupted = (stage: CopyStage, err: unknown): CopyOutcome => {
    if (written < completeAt) throw writeFailure(destination, stage, written, totalBytes, err);
    return {
      bytesWritten: written,
      ended: 'interrupted',
      interruption: { stage, message: describe(err), ...withCode(err) },
    };
  };

  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    for (;;) {
      throwIfCancelled(signal, written);
      const { bytesRead } = await reader.read(buffer, 0, buffer.length, written);
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        try {
          const { bytesWritten } = await writer.write(buffer, offset, bytesRead - offset);
          offset += bytesWritten;
          written += bytesWritten;
        } catch (err) {
          return interrupted('write', err);
        }
      }
      await onProgress?.(written);
    }

    try {
      await writer.sync();
    } catch (err) {
      return interrupted('flush', err);
    }
    try {
      await writer.close();
    } catch (err) {
      return interrupted('close', err);
    }
    return { bytesWritten: written, ended: 'clean' };
  } finally {
    await reader.close().catch(() => undefined);
    // Closing twice is harmless, and a device that already left refuses both.
    await writer.close().catch(() => undefined);
  }
}

function throwIfCancelled(signal: AbortSignal | undefined, written: number): void {
  if (!signal?.aborted) return;
  throw new EmbeddedError('CANCELLED', 'The copy was cancelled partway through.', {
    hint: `${written} bytes had reached the drive, so the board's flash may be partly written.`,
    remediation: ['Copy the firmware again from the start; the bootloader stays in BOOTSEL.'],
    details: { bytesWritten: written },
  });
}

function openFailure(destination: string, err: unknown): EmbeddedError {
  const code = errorCode(err);
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new EmbeddedError('PERMISSION_DENIED', `Cannot write to \`${destination}\`.`, {
      hint: describe(err),
      remediation: [
        'On Linux, a volume mounted by root needs the `uid=` mount option or a mount through udisksctl.',
        'Check the drive is not mounted read-only.',
      ],
      details: { destination, errno: code },
      cause: err,
    });
  }
  return new EmbeddedError('FLASH_FAILED', `Could not create \`${destination}\`.`, {
    hint: describe(err),
    remediation: ['The drive may have just disappeared. Run pico_list to see whether it is back.'],
    details: { destination, errno: code },
    retryable: true,
    cause: err,
  });
}

function writeFailure(
  destination: string,
  stage: CopyStage,
  written: number,
  total: number,
  err: unknown,
): EmbeddedError {
  return new EmbeddedError(
    'FLASH_FAILED',
    `The copy to \`${destination}\` failed after ${written} of ${total} bytes.`,
    {
      hint: `That is before a complete image was written, so the board did not take it: ${describe(err)}`,
      remediation: [
        'Check the USB cable and hub: a drive that drops out mid-copy usually means power or data trouble.',
        'Put the board back in BOOTSEL and flash again. The bootloader itself is in ROM and cannot be damaged by this.',
      ],
      details: { destination, stage, bytesWritten: written, totalBytes: total, ...withCode(err) },
      retryable: true,
      cause: err,
    },
  );
}

function errorCode(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

function withCode(err: unknown): { code?: string } {
  const code = errorCode(err);
  return code === undefined ? {} : { code };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
