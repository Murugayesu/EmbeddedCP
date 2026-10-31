/**
 * Does the board on the chosen port belong to the FQBN being uploaded?
 *
 * An explicit port is trusted as a choice, not as proof: with an UNO and an
 * ESP32-C3 on the desk, `fqbn: arduino:avr:uno` aimed at the C3's port compiled
 * AVR code, and a dry run said nothing was wrong. `board list` already knows what
 * each port carries, so a port identified as a different platform than the FQBN is
 * refused. Only vendor:arch is compared, because the board part differs between
 * variants of a family (`esp32:esp32:esp32` against `esp32_family`).
 *
 * Detection is not infallible (clones and bridge chips are often mis-identified),
 * so `confirm: true` overrides a mismatch, and a port nothing was detected on, or a
 * listing that failed, only gets a sentence in the result: refusing there would
 * block every clone.
 */

import { EmbeddedError } from '../../../core/errors.js';
import { samePort } from '../../../core/os/ports.js';
import type { DetectedPort } from '../wire.js';

export type BoardCheck =
  | { status: 'matched'; detected: string[] }
  | { status: 'unidentified' }
  | { status: 'unchecked' }
  | { status: 'overridden'; detected: string[] };

const platformOf = (fqbn: string) => fqbn.split(':').slice(0, 2).join(':').toLowerCase();

export function checkBoardOnPort(
  ports: DetectedPort[] | undefined,
  port: string,
  fqbn: string,
  confirmed: boolean,
): BoardCheck {
  if (!ports) return { status: 'unchecked' };
  const entry = ports.find((p) => samePort(p.address, port));
  const boards = (entry?.matchingBoards ?? []).filter(
    (b): b is { name?: string; fqbn: string } => b.fqbn !== undefined,
  );
  if (boards.length === 0) return { status: 'unidentified' };

  const detected = boards.map((b) => (b.name ? `${b.name} (${b.fqbn})` : b.fqbn));
  const wanted = platformOf(fqbn);
  if (boards.some((b) => platformOf(b.fqbn) === wanted)) return { status: 'matched', detected };
  if (confirmed) return { status: 'overridden', detected };

  throw new EmbeddedError(
    'BOARD_MISMATCH',
    `${port} is identified as ${detected.join(' or ')}, but the upload is for ${fqbn} ` +
      `(${wanted}). Nothing was compiled or written.`,
    {
      hint: 'Uploading firmware built for another platform to a board either fails midway or leaves it unbootable.',
      remediation: [
        `Use the FQBN arduino_list_boards reports for ${port}, or pass the port of the ${fqbn} board.`,
        'If the board is mis-identified (a clone, or a bridge chip shared by several boards), confirm with the user and call again with confirm: true.',
      ],
      details: { port, fqbn, detected: boards.map((b) => b.fqbn) },
    },
  );
}
