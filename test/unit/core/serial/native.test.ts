import { describe, expect, it } from 'vitest';
import { silentLogger } from '../../../../src/core/logging.js';
import { NativeSerialBackend } from '../../../../src/core/serial/backends/native.js';

/**
 * A stand-in for the `serialport` binding that models the two places bytes
 * wait before anyone reads them: the OS receive buffer (cleared by flush) and
 * the stream's own buffer (drained by read).
 */
class FakePort {
  static last: FakePort | undefined;
  static openError: Error | undefined;
  static flushError: Error | undefined;

  readonly calls: string[] = [];
  /** Old output the board sent while nobody had the port open. */
  osBuffer: Buffer[] = [Buffer.from('Soil: 41% (raw 300) | Temp: no ')];
  streamBuffer: Buffer[] = [Buffer.from('Soil: 40% (raw 301)\n')];
  isOpen = false;
  private readonly dataHandlers: Array<(chunk: Buffer) => void> = [];

  constructor(readonly options: { path: string; baudRate: number }) {
    FakePort.last = this;
  }

  open(cb: (err: Error | null) => void): void {
    this.calls.push('open');
    if (FakePort.openError) {
      cb(FakePort.openError);
      return;
    }
    this.isOpen = true;
    cb(null);
  }
  set(options: { dtr?: boolean; rts?: boolean }, cb: (err: Error | null) => void): void {
    this.calls.push(`set:${JSON.stringify(options)}`);
    cb(null);
  }
  flush(cb: (err: Error | null | undefined) => void): void {
    this.calls.push('flush');
    if (FakePort.flushError) {
      cb(FakePort.flushError);
      return;
    }
    this.osBuffer = [];
    cb(null);
  }
  read(): Buffer | null {
    return this.streamBuffer.shift() ?? null;
  }
  on(event: string, handler: (chunk: Buffer) => void): void {
    if (event === 'data') {
      this.dataHandlers.push(handler);
      // Attaching a data listener starts the flow of anything still queued.
      for (const chunk of [...this.streamBuffer, ...this.osBuffer]) handler(chunk);
      this.streamBuffer = [];
      this.osBuffer = [];
    }
  }
  /** The board printing after the session opened. */
  emit(text: string): void {
    for (const handler of this.dataHandlers) handler(Buffer.from(text));
  }
  close(cb: (err: Error | null) => void): void {
    this.isOpen = false;
    cb(null);
  }
  write(_data: Buffer, cb: (err: Error | null | undefined) => void): boolean {
    cb(null);
    return true;
  }
  drain(cb: (err: Error | null | undefined) => void): void {
    cb(null);
  }
}

function backend(): NativeSerialBackend {
  FakePort.last = undefined;
  FakePort.openError = undefined;
  FakePort.flushError = undefined;
  return new NativeSerialBackend(silentLogger(), async () => ({ SerialPort: FakePort }));
}

function port(): FakePort {
  if (!FakePort.last) throw new Error('no port was constructed');
  return FakePort.last;
}

describe('NativeSerialBackend.open', () => {
  it('starts a session with what the board sends after the open, not output queued before it', async () => {
    // Seen on a UNO R3: the first read began with ~750 bytes printed before the
    // open reset the board, one line spliced into the fresh boot banner.
    const connection = await backend().open('COM22', { baud: 115_200 });
    const received: string[] = [];
    connection.onData((chunk) => received.push(chunk.toString()));

    port().emit('vermi-compost uno: booting\n');

    expect(received.join('')).toBe('vermi-compost uno: booting\n');
  });

  it('clears the receive buffer after setting the reset lines, so pre-reset bytes cannot slip in', async () => {
    await backend().open('COM22', { baud: 115_200, dtr: true, rts: false });
    expect(port().calls).toEqual(['open', 'set:{"dtr":true,"rts":false}', 'flush']);
  });

  it('clears the receive buffer even when no control lines are requested', async () => {
    await backend().open('COM22', { baud: 115_200 });
    expect(port().calls).toEqual(['open', 'flush']);
  });

  it('opens COM10 and above through the device namespace', async () => {
    await backend().open('COM22', { baud: 115_200 });
    expect(port().options.path).toBe('\\\\.\\COM22');
  });

  it('reports a port held by another program as PORT_BUSY_EXTERNAL, matching what an upload reports', async () => {
    const b = backend();
    FakePort.openError = new Error('Opening COM22: Access denied');
    await expect(b.open('COM22', { baud: 115_200 })).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
      retryable: true,
    });
  });

  it('fails the open with a retryable error when the buffer cannot be cleared', async () => {
    const b = backend();
    FakePort.flushError = new Error('The device does not recognize the command.');
    await expect(b.open('COM22', { baud: 115_200 })).rejects.toMatchObject({
      code: 'PORT_OPEN_FAILED',
      retryable: true,
    });
  });
});
