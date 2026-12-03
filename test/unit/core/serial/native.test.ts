import { describe, expect, it } from 'vitest';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type { NativeBackendHost } from '../../../../src/core/serial/backends/native.js';
import { NativeSerialBackend } from '../../../../src/core/serial/backends/native.js';
import { hostFs } from '../os/fake-host-fs.js';

/**
 * A stand-in for the `serialport` binding that models the two places bytes
 * wait before anyone reads them: the OS receive buffer (cleared by flush) and
 * the stream's own buffer (drained by read).
 */
class FakePort {
  static last: FakePort | undefined;
  static openError: Error | undefined;
  static setError: Error | undefined;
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
    if (FakePort.setError) {
      cb(FakePort.setError);
      return;
    }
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

function backend(host: NativeBackendHost = { os: buildOsInfo('win32') }): NativeSerialBackend {
  FakePort.last = undefined;
  FakePort.openError = undefined;
  FakePort.setError = undefined;
  FakePort.flushError = undefined;
  return new NativeSerialBackend(silentLogger(), async () => ({ SerialPort: FakePort }), host);
}

function port(): FakePort {
  if (!FakePort.last) throw new Error('no port was constructed');
  return FakePort.last;
}

describe('open failures on Linux, from the binding error strings', () => {
  // Messages as built by serialport_unix.cpp in @serialport/bindings-cpp. They
  // carry no `code`, so the text is all there is. Read, not seen on Linux. [R]
  const DENIED = 'Error: Permission denied, cannot open /dev/ttyUSB0';
  const LOCKED = 'Error Resource temporarily unavailable Cannot lock port';
  const GONE = 'Error: No such file or directory, cannot open /dev/ttyUSB0';
  const dev = { uid: 1000, gids: [1000], user: 'dev' };

  async function linuxBackend() {
    return backend({
      os: buildOsInfo('linux'),
      fs: await hostFs('host-pc-phantom-ttys.json'),
      identity: dev,
    });
  }

  it('turns a denial into the command that fixes this machine', async () => {
    const b = await linuxBackend();
    FakePort.openError = new Error(DENIED);
    await expect(b.open('/dev/ttyUSB0', { baud: 115_200 })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      hint: '/dev/ttyUSB0 is owned by group dialout.',
      remediation: expect.arrayContaining(['Run: sudo usermod -aG dialout dev']),
    });
  });

  it('still reports a denial when the group cannot be read', async () => {
    const b = await linuxBackend();
    FakePort.openError = new Error(DENIED);
    await expect(b.open('/dev/ttyACM7', { baud: 115_200 })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('reads a failed flock as another program holding the port', async () => {
    const b = await linuxBackend();
    FakePort.openError = new Error(LOCKED);
    await expect(b.open('/dev/ttyUSB0', { baud: 115_200 })).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
    });
  });

  it('reports a missing node as missing', async () => {
    const b = await linuxBackend();
    FakePort.openError = new Error(GONE);
    await expect(b.open('/dev/ttyUSB0', { baud: 115_200 })).rejects.toMatchObject({
      code: 'PORT_NOT_FOUND',
    });
  });

  it('keeps reading EACCES as busy on Windows, where that is what it means', async () => {
    const b = backend();
    FakePort.openError = Object.assign(new Error('Access denied'), { code: 'EACCES' });
    await expect(b.open('COM22', { baud: 115_200 })).rejects.toMatchObject({
      code: 'PORT_BUSY_EXTERNAL',
    });
  });
});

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

  it('lowers RTS with DTR, because serialport would otherwise raise it and hold an ESP32 in reset', async () => {
    await backend().open('COM22', { baud: 115_200, dtr: false });
    expect(port().calls).toEqual(['open', 'set:{"dtr":false,"rts":false}', 'flush']);
  });

  it('always sets both lines, using a named one as given', async () => {
    const cases: Array<[{ dtr?: boolean; rts?: boolean }, string]> = [
      [{ dtr: true }, 'set:{"dtr":true,"rts":true}'],
      [{ rts: false }, 'set:{"dtr":true,"rts":false}'],
      [{ dtr: false, rts: true }, 'set:{"dtr":false,"rts":true}'],
    ];
    for (const [lines, expected] of cases) {
      await backend().open('COM22', { baud: 115_200, ...lines });
      expect(port().calls).toContain(expected);
    }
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

  it('fails the open with a retryable error and closes the handle when the buffer cannot be cleared', async () => {
    const b = backend();
    FakePort.flushError = new Error('The device does not recognize the command.');
    await expect(b.open('COM22', { baud: 115_200 })).rejects.toMatchObject({
      code: 'PORT_OPEN_FAILED',
      retryable: true,
    });
    expect(port().isOpen).toBe(false);
  });

  it('closes the handle when setting control lines fails after open', async () => {
    const b = backend();
    FakePort.setError = new Error('SetCommState failed');
    await expect(b.open('COM22', { baud: 115_200, dtr: false })).rejects.toMatchObject({
      code: 'PORT_OPEN_FAILED',
    });
    expect(port().isOpen).toBe(false);
  });
});
