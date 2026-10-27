/**
 * A scripted backend, so serial behaviour is testable without hardware.
 *
 * Every property the session layer promises depends on things a real board does
 * at inconvenient moments: it splits a line across two USB packets, it splits a
 * multi-byte character across two packets, it refuses to open because another
 * program holds the port, and it vanishes mid-session when someone bumps the
 * cable. Reproducing those on demand is what this exists for; a physical board
 * cannot be asked to do them on cue.
 */

import { EmbeddedError } from '../../errors.js';
import type { SerialBackend, SerialConnection, SerialOpenOptions } from '../types.js';

export type FakeOpenFailure = 'EBUSY' | 'ENOENT';

export interface FakeOpenAttempt {
  port: string;
  options: SerialOpenOptions;
  at: number;
}

export class FakeSerialConnection implements SerialConnection {
  readonly port: string;
  /** Everything write() was handed, in order. */
  readonly written: Buffer[] = [];
  readonly signals: Array<{ dtr?: boolean; rts?: boolean; brk?: boolean }> = [];
  private dataHandler?: (chunk: Buffer) => void;
  private closeHandler?: (reason?: Error) => void;
  private open = true;

  constructor(port: string) {
    this.port = port;
  }

  get isOpen(): boolean {
    return this.open;
  }

  get writtenText(): string {
    return Buffer.concat(this.written).toString('utf8');
  }

  onData(handler: (chunk: Buffer) => void): void {
    this.dataHandler = handler;
  }

  onClose(handler: (reason?: Error) => void): void {
    this.closeHandler = handler;
  }

  async write(data: Buffer): Promise<void> {
    if (!this.open) throw new Error('write after close');
    this.written.push(Buffer.from(data));
  }

  async setSignals(signals: { dtr?: boolean; rts?: boolean; brk?: boolean }): Promise<void> {
    this.signals.push(signals);
  }

  async close(): Promise<void> {
    this.open = false;
  }

  /** Delivers one RX chunk. Split a string or buffer anywhere to model a packet boundary. */
  emit(chunk: Buffer | string): void {
    if (!this.open) return;
    this.dataHandler?.(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }

  /** The cable being pulled: the handle dies without anyone asking it to. */
  disconnect(reason = 'device disconnected'): void {
    this.open = false;
    this.closeHandler?.(new Error(reason));
  }
}

export class FakeSerialBackend implements SerialBackend {
  readonly id = 'fake' as const;
  readonly attempts: FakeOpenAttempt[] = [];
  readonly connections: FakeSerialConnection[] = [];

  private available = true;
  private failures: FakeOpenFailure[] = [];
  private queued: Array<Buffer | string> = [];

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }

  /** Makes the next `count` opens fail, which is how a resume retry is exercised. */
  failOpens(count: number, code: FakeOpenFailure = 'EBUSY'): void {
    for (let i = 0; i < count; i++) this.failures.push(code);
  }

  /** Chunks delivered immediately after the next successful open. */
  queue(...chunks: Array<Buffer | string>): void {
    this.queued.push(...chunks);
  }

  /** The connection handed out by the most recent open. */
  latest(): FakeSerialConnection {
    const connection = this.connections[this.connections.length - 1];
    if (!connection) throw new Error('no fake connection has been opened yet');
    return connection;
  }

  async open(port: string, options: SerialOpenOptions): Promise<SerialConnection> {
    this.attempts.push({ port, options, at: Date.now() });

    const failure = this.failures.shift();
    if (failure === 'EBUSY') {
      throw new EmbeddedError('PORT_BUSY_EXTERNAL', `${port} is held by another program.`, {
        remediation: ['Close the Arduino IDE serial monitor, screen, or minicom, then try again.'],
        details: { port },
        retryable: true,
      });
    }
    if (failure === 'ENOENT') {
      throw new EmbeddedError('PORT_NOT_FOUND', `${port} does not exist.`, {
        remediation: ['Run port_list to see the ports this machine can see.'],
        details: { port },
      });
    }

    const connection = new FakeSerialConnection(port);
    this.connections.push(connection);

    const pending = this.queued;
    this.queued = [];
    // Delivered after the caller has wired its handlers, exactly as a real port
    // delivers its first bytes some time after open() resolves.
    if (pending.length > 0) {
      queueMicrotask(() => {
        for (const chunk of pending) connection.emit(chunk);
      });
    }
    return connection;
  }
}
