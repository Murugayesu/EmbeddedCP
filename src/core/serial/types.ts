/**
 * Serial session contracts.
 *
 * A session is a long-lived, buffered connection to a port. The model does not
 * stream: it asks for what has arrived since a cursor it holds. That shape is
 * what makes a monitor usable through a request-response protocol, and it is
 * why the buffer, the cursor and the drop accounting live here rather than in
 * each backend.
 */

export type SessionState = 'open' | 'suspended' | 'closed' | 'error';

export type NewlineStyle = 'lf' | 'crlf' | 'cr' | 'none';

export interface SerialOpenOptions {
  baud: number;
  dataBits?: 5 | 6 | 7 | 8;
  stopBits?: 1 | 2;
  parity?: 'none' | 'even' | 'odd';
  /**
   * Control lines asserted on open.
   *
   * These are not cosmetic. On a classic AVR board DTR is wired to reset
   * through a capacitor, so opening with DTR asserted restarts the sketch. On
   * an ESP32 behind a USB-to-UART bridge, DTR and RTS drive IO0 and EN, so
   * asserting them can hold the chip in reset or drop it into the bootloader.
   */
  dtr?: boolean;
  rts?: boolean;
  /** How bytes are rendered to the caller. */
  encoding?: 'utf8' | 'latin1' | 'hex';
  /** Appended by write() unless overridden per call. */
  newline?: NewlineStyle;
  bufferBytes?: number;
  idleTtlMs?: number;
  label?: string;
}

export interface SessionInfo {
  sessionId: string;
  port: string;
  portKey: string;
  state: SessionState;
  baud: number;
  openedAt: number;
  lastDataAt?: number;
  /** Absolute byte offset of the newest byte received. */
  cursor: number;
  bytesTotal: number;
  label?: string;
}

export interface SerialReadOptions {
  /** Absolute offset to read from. Omitted means "whatever is buffered". */
  sinceCursor?: number;
  maxBytes?: number;
  /** Long-poll for up to this long if nothing new has arrived. Capped at 30s. */
  waitMs?: number;
  /** Return as soon as a line matches this regular expression source. */
  until?: string;
}

export interface SessionEvent {
  at: number;
  type: 'opened' | 'suspended' | 'resumed' | 'closed' | 'error' | 'disconnected';
  detail?: string;
}

export interface SerialReadResult {
  sessionId: string;
  /** Pass this back as `sinceCursor` next time. */
  cursor: number;
  lines: string[];
  /** Trailing text with no line terminator yet. */
  partial: string;
  /** Bytes that were overwritten before the caller read them. */
  dropped: number;
  matched?: { pattern: string; line: string };
  state: SessionState;
  events: SessionEvent[];
}

/**
 * A source of bytes from a port.
 *
 * Two implementations are planned: the native binding, and a subprocess
 * wrapping a toolchain's own monitor for platforms where the native one cannot
 * load. A third, scripted implementation backs the tests.
 */
export interface SerialBackend {
  readonly id: 'native' | 'cli-monitor' | 'fake';
  open(port: string, options: SerialOpenOptions): Promise<SerialConnection>;
  isAvailable(): Promise<boolean>;
}

export interface SerialConnection {
  readonly port: string;
  onData(handler: (chunk: Buffer) => void): void;
  onClose(handler: (reason?: Error) => void): void;
  write(data: Buffer): Promise<void>;
  setSignals(signals: { dtr?: boolean; rts?: boolean; brk?: boolean }): Promise<void>;
  close(): Promise<void>;
}

/**
 * An observer of a session's raw bytes and lifecycle.
 *
 * A tap exists because read() consumes the event log: a second consumer that
 * called read() would steal events from serial_read. A tap sees the same bytes
 * and events without consuming anything.
 */
export interface SessionTap {
  /** `at` is the host clock when the chunk arrived, the same value as `lastDataAt`. */
  onData(chunk: Buffer, at: number): void;
  /** `state` is already updated when this runs. */
  onEvent?(event: SessionEvent, state: SessionState): void;
  /** The session left its registry; release anything held for it. Called once. */
  onRetired?(): void;
}

export interface SessionTapHandle {
  info(): SessionInfo;
  /** Counts as caller activity, so the idle sweeper leaves the session open. */
  touch(): void;
  /** A copy of every byte the ring still retains. */
  buffered(): Buffer;
}

export interface SerialSessionManager {
  open(port: string, options: SerialOpenOptions): Promise<SessionInfo>;
  read(sessionId: string, options?: SerialReadOptions): Promise<SerialReadResult>;
  prepareWrite(
    sessionId: string,
    data: string,
    options?: { newline?: NewlineStyle; hex?: boolean },
  ): { payload: Buffer; newline: NewlineStyle };
  write(
    sessionId: string,
    data: string,
    options?: { newline?: NewlineStyle; hex?: boolean },
  ): Promise<{ bytes: number }>;
  setSignals(
    sessionId: string,
    signals: { dtr?: boolean; rts?: boolean; brk?: boolean },
  ): Promise<void>;
  close(sessionId: string): Promise<void>;
  list(): SessionInfo[];
  /** Used by the port coordinator to find a session holding a port. */
  findByPortKey(key: string): SessionInfo | undefined;
  /** Releases the OS handle but keeps the buffer, so a flash can proceed. */
  suspend(sessionId: string): Promise<void>;
  /** Reopens after a flash, retrying while the device re-enumerates. */
  resume(sessionId: string): Promise<void>;
  closeAll(): Promise<void>;
}
