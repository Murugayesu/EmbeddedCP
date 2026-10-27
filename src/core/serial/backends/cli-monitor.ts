/**
 * A fallback that borrows `arduino-cli`'s own monitor.
 *
 * It exists for the machine where the native binding will not load at all. A
 * user with arduino-cli installed already has a working path to the port, and
 * reading a boot log through a subprocess is far better than reporting that
 * serial is unavailable.
 *
 * The limitation is real and not a rough edge to be polished away: `arduino-cli
 * monitor` exposes no way to drive DTR or RTS, so this backend cannot reset an
 * AVR board or put an ESP32 into its bootloader. Anything that depends on those
 * lines needs the native binding.
 */

import { EmbeddedError } from '../../errors.js';
import type { Logger } from '../../logging.js';
import { toCliPath } from '../../os/ports.js';
import type {
  LongLivedProcess,
  LongLivedRunner,
  ResolvedExecutable,
} from '../../process/runner.js';
import type { SerialBackend, SerialConnection, SerialOpenOptions } from '../types.js';

export interface CliMonitorDeps {
  runner: LongLivedRunner;
  /** The located `arduino-cli`, or undefined when it was not found. */
  arduinoCli?: ResolvedExecutable;
  logger: Logger;
  env?: NodeJS.ProcessEnv;
}

/** How long a silent monitor is watched before it is assumed to have started. */
const STARTUP_GRACE_MS = 1500;

export class CliMonitorBackend implements SerialBackend {
  readonly id = 'cli-monitor' as const;

  constructor(private readonly deps: CliMonitorDeps) {}

  async isAvailable(): Promise<boolean> {
    return this.deps.arduinoCli !== undefined;
  }

  async open(port: string, options: SerialOpenOptions): Promise<SerialConnection> {
    const cli = this.deps.arduinoCli;
    if (!cli) {
      throw new EmbeddedError(
        'SERIAL_BACKEND_UNAVAILABLE',
        'The arduino-cli monitor fallback needs arduino-cli, which was not found.',
        {
          remediation: [
            'Install arduino-cli, or set ARDUINO_CLI_PATH to its location.',
            'Run embedded_doctor to see every path that was searched.',
          ],
        },
      );
    }

    const args = [
      'monitor',
      '-p',
      // arduino-cli rejects the Windows `\\\\.\\COM10` device-namespace spelling.
      toCliPath(port),
      '-c',
      `baudrate=${options.baud}`,
      '--quiet',
      '--raw',
    ];
    const child = this.deps.runner.spawnLongLived(cli, args, { env: this.deps.env });
    const connection = new CliMonitorConnection(port, child, this.deps.logger);
    await connection.waitForStartup();
    return connection;
  }
}

class CliMonitorConnection implements SerialConnection {
  private closeHandler?: (reason?: Error) => void;
  private stderrTail = '';
  private stopped = false;
  private exited?: { code: number | null };
  private started = false;
  private onStarted?: () => void;

  constructor(
    readonly port: string,
    private readonly child: LongLivedProcess,
    private readonly logger: Logger,
  ) {
    child.onStdout(() => this.markStarted());
    child.onStderr((chunk) => {
      // arduino-cli reports "port busy" and driver problems here, and that text
      // is the only diagnosis available when the monitor refuses to start.
      this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-2048);
    });
    child.onExit((exit) => {
      this.exited = { code: exit.code };
      this.markStarted();
      if (this.stopped) return;
      this.closeHandler?.(exit.error ?? new Error(this.exitReason(exit.code)));
    });
  }

  onData(handler: (chunk: Buffer) => void): void {
    this.child.onStdout(handler);
  }

  onClose(handler: (reason?: Error) => void): void {
    this.closeHandler = handler;
    if (this.exited && !this.stopped) handler(new Error(this.exitReason(this.exited.code)));
  }

  async write(data: Buffer): Promise<void> {
    await this.child.write(data);
  }

  async setSignals(): Promise<void> {
    throw new EmbeddedError(
      'SERIAL_BACKEND_UNAVAILABLE',
      'The arduino-cli monitor cannot drive DTR or RTS.',
      {
        hint: 'Those lines are how an AVR board is reset and an ESP32 enters its bootloader.',
        remediation: [
          'Install the native serial binding so this server can control the port directly.',
          'Run embedded_doctor to see why the native binding did not load.',
        ],
        details: { backend: 'cli-monitor', port: this.port },
      },
    );
  }

  async close(): Promise<void> {
    this.stopped = true;
    await this.child.stop();
  }

  /**
   * A monitor that cannot open the port exits almost immediately, so a short
   * wait turns "the tool died" into an error at open() rather than a session
   * that looks healthy and never produces a byte. The first byte of output ends
   * the wait early, so a chatty board is not made to sit through it.
   */
  async waitForStartup(): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, STARTUP_GRACE_MS);
      this.onStarted = () => {
        clearTimeout(timer);
        resolve();
      };
      if (this.started) this.onStarted();
    });
    if (!this.exited) return;
    this.logger.debug('arduino-cli monitor exited during startup', { port: this.port });
    throw new EmbeddedError('PORT_OPEN_FAILED', `arduino-cli could not monitor ${this.port}.`, {
      stderrTail: this.stderrTail,
      remediation: [
        'Close any other serial monitor holding the port, then try again.',
        'Run port_list to confirm the board is still connected.',
      ],
      details: { port: this.port, backend: 'cli-monitor' },
      retryable: true,
    });
  }

  private markStarted(): void {
    this.started = true;
    this.onStarted?.();
  }

  private exitReason(code: number | null): string {
    const tail = this.stderrTail.trim();
    const base = `arduino-cli monitor exited with code ${code ?? 'null'}`;
    return tail.length > 0 ? `${base}: ${tail}` : base;
  }
}
