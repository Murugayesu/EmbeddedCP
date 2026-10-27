/**
 * The `serialport` binding, loaded only if it will load.
 *
 * This is the preferred backend because it is the only one that can drive DTR
 * and RTS, and those lines are not decoration: on a classic AVR board DTR is
 * capacitively coupled to reset, and on an ESP32 behind a USB-to-UART bridge
 * DTR and RTS drive IO0 and EN, which is how the bootloader is entered.
 *
 * It is a native optional dependency, so the import is lazy and wrapped. A
 * machine whose prebuilt binary did not install must still get a working server
 * that says why serial is unavailable, rather than a server that will not start.
 */

import { EmbeddedError } from '../../errors.js';
import type { Logger } from '../../logging.js';
import { toOpenPath } from '../../os/ports.js';
import type { SerialBackend, SerialConnection, SerialOpenOptions } from '../types.js';

/**
 * The slice of `serialport` used here.
 *
 * Declared structurally rather than imported as a type: the package is optional,
 * and a type-only import of a module that may not be installed makes the build
 * depend on it being present.
 */
interface NativePort {
  open(callback: (err: Error | null) => void): void;
  close(callback: (err: Error | null) => void): void;
  set(
    options: { dtr?: boolean; rts?: boolean; brk?: boolean },
    cb: (e: Error | null) => void,
  ): void;
  write(data: Buffer, callback: (err: Error | null | undefined) => void): boolean;
  drain(callback: (err: Error | null | undefined) => void): void;
  /** Discards bytes the OS has received but nobody has read yet. */
  flush(callback: (err: Error | null | undefined) => void): void;
  /** Takes whatever the stream has buffered; null once it is empty. */
  read(): Buffer | null;
  on(event: 'data', handler: (chunk: Buffer) => void): void;
  on(event: 'close', handler: (err?: Error) => void): void;
  on(event: 'error', handler: (err: Error) => void): void;
  readonly isOpen: boolean;
}

interface NativePortOptions {
  path: string;
  baudRate: number;
  dataBits?: number;
  stopBits?: number;
  parity?: string;
  autoOpen: boolean;
}

interface NativeModule {
  SerialPort: new (options: NativePortOptions) => NativePort;
}

export class NativeSerialBackend implements SerialBackend {
  readonly id = 'native' as const;
  private module?: NativeModule;
  private loadError?: string;

  /** `importModule` is replaceable so tests can hand in a fake binding. */
  constructor(
    private readonly logger: Logger,
    private readonly importModule: () => Promise<unknown> = () => import('serialport'),
  ) {}

  async isAvailable(): Promise<boolean> {
    return (await this.load()) !== undefined;
  }

  /** Why the binding would not load, for the doctor to report. */
  get unavailableReason(): string | undefined {
    return this.loadError;
  }

  async open(port: string, options: SerialOpenOptions): Promise<SerialConnection> {
    const mod = await this.load();
    if (!mod) {
      throw new EmbeddedError(
        'SERIAL_BACKEND_UNAVAILABLE',
        'The native serial binding could not be loaded, so no port can be opened.',
        {
          hint: this.loadError,
          remediation: [
            'Reinstall embedded-mcp so the prebuilt binding for this platform is fetched.',
            'Check that ~/.npmrc does not pin `os` or `cpu` to another platform.',
            'Run embedded_doctor for the full diagnosis.',
          ],
        },
      );
    }

    const portOptions: NativePortOptions = {
      // Windows needs the device-namespace prefix once the number reaches COM10.
      path: toOpenPath(port),
      baudRate: options.baud,
      autoOpen: false,
    };
    if (options.dataBits !== undefined) portOptions.dataBits = options.dataBits;
    if (options.stopBits !== undefined) portOptions.stopBits = options.stopBits;
    if (options.parity !== undefined) portOptions.parity = options.parity;

    let native: NativePort;
    try {
      native = new mod.SerialPort(portOptions);
    } catch (err) {
      throw openFailure(err, port);
    }

    await new Promise<void>((resolve, reject) => {
      native.open((err) => (err ? reject(openFailure(err, port)) : resolve()));
    });

    if (options.dtr !== undefined || options.rts !== undefined) {
      const signals: { dtr?: boolean; rts?: boolean } = {};
      if (options.dtr !== undefined) signals.dtr = options.dtr;
      if (options.rts !== undefined) signals.rts = options.rts;
      await setSignals(native, signals);
    }

    // The OS keeps receiving while nobody reads, so a board that was printing
    // before this open has its old output queued here, and opening usually
    // resets the board too. Without this the session starts with stale lines,
    // one of them spliced into the fresh boot banner, which a model reads as
    // current data. A session therefore starts with what arrives after it.
    await discardPending(native, port);

    return new NativeConnection(port, native);
  }

  private async load(): Promise<NativeModule | undefined> {
    if (this.module) return this.module;
    if (this.loadError !== undefined) return undefined;
    try {
      this.module = (await this.importModule()) as NativeModule;
      return this.module;
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      this.logger.debug('native serial backend unavailable', { detail: this.loadError });
      return undefined;
    }
  }
}

class NativeConnection implements SerialConnection {
  constructor(
    readonly port: string,
    private readonly native: NativePort,
  ) {}

  onData(handler: (chunk: Buffer) => void): void {
    this.native.on('data', handler);
  }

  onClose(handler: (reason?: Error) => void): void {
    this.native.on('close', handler);
    // A binding-level error (the device was unplugged) arrives on 'error' and
    // may never be followed by 'close', so both feed the same handler.
    this.native.on('error', handler);
  }

  async write(data: Buffer): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.native.write(data, (err) => (err ? reject(writeFailure(err, this.port)) : resolve()));
    });
    // Without draining, a close() immediately after a write can discard bytes
    // that never reached the wire.
    await new Promise<void>((resolve, reject) => {
      this.native.drain((err) => (err ? reject(writeFailure(err, this.port)) : resolve()));
    });
  }

  async setSignals(signals: { dtr?: boolean; rts?: boolean; brk?: boolean }): Promise<void> {
    await setSignals(this.native, signals);
  }

  async close(): Promise<void> {
    if (!this.native.isOpen) return;
    await new Promise<void>((resolve, reject) => {
      this.native.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function setSignals(
  native: NativePort,
  signals: { dtr?: boolean; rts?: boolean; brk?: boolean },
): Promise<void> {
  return new Promise((resolve, reject) => {
    native.set(signals, (err) =>
      err
        ? reject(
            new EmbeddedError(
              'PORT_OPEN_FAILED',
              `Could not set the control lines: ${err.message}`,
              {
                hint: 'DTR and RTS drive reset and bootloader entry on many boards.',
                remediation: ['Check the board is still connected, then try again.'],
                cause: err,
              },
            ),
          )
        : resolve(),
    );
  });
}

async function discardPending(native: NativePort, port: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    native.flush((err) =>
      err
        ? reject(
            new EmbeddedError('PORT_OPEN_FAILED', `Could not clear ${port}'s receive buffer.`, {
              hint: err.message,
              remediation: ['Close the session and open it again.'],
              details: { port },
              retryable: true,
              cause: err,
            }),
          )
        : resolve(),
    );
  });
  // Bytes the stream had already pulled from the OS before the flush.
  while (native.read() !== null) {
    // discard
  }
}

function openFailure(err: unknown, port: string): EmbeddedError {
  const code = (err as NodeJS.ErrnoException)?.code;
  const message = err instanceof Error ? err.message : String(err);

  // Another program holds it. Within this server a contended port is PORT_BUSY
  // from the coordinator; this code matches what an upload reports for the
  // same situation, so a model sees one name for "close the other program".
  if (code === 'EBUSY' || code === 'EACCES' || /access denied|resource busy/i.test(message)) {
    return new EmbeddedError('PORT_BUSY_EXTERNAL', `${port} is already open somewhere else.`, {
      hint: 'A serial port admits one owner at a time.',
      remediation: [
        'Close the Arduino IDE serial monitor, PlatformIO monitor, screen or PuTTY.',
        'On Linux, add your user to the `dialout` group if this is a permissions failure.',
      ],
      details: { port, errno: code },
      retryable: true,
      cause: err,
    });
  }
  if (code === 'ENOENT' || code === 'ENXIO' || /file not found|no such file/i.test(message)) {
    return new EmbeddedError('PORT_NOT_FOUND', `${port} does not exist.`, {
      hint: 'A board that was just reset can take a second or two to re-enumerate.',
      remediation: [
        'Run port_list to see the ports this machine can see right now.',
        'Check the cable carries data; charge-only USB cables enumerate nothing.',
      ],
      details: { port, errno: code },
      retryable: true,
      cause: err,
    });
  }
  return new EmbeddedError('PORT_OPEN_FAILED', `Could not open ${port}: ${message}`, {
    remediation: [
      'Run embedded_doctor to check the serial backend and USB driver.',
      'Unplug and replug the board, then run port_list.',
    ],
    details: { port, errno: code },
    retryable: true,
    cause: err,
  });
}

function writeFailure(err: unknown, port: string): EmbeddedError {
  const message = err instanceof Error ? err.message : String(err);
  return new EmbeddedError('SERIAL_DISCONNECTED', `Writing to ${port} failed: ${message}`, {
    remediation: ['Run port_list to check the board is still connected.'],
    details: { port },
    cause: err,
  });
}
