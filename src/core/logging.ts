/**
 * stderr-only logging.
 *
 * stdout is the MCP JSON-RPC channel: a single stray write corrupts the stream
 * and the host drops the connection. Nothing here ever touches stdout, and
 * `installStdoutGuard` redirects accidental `console.log` calls from anywhere in
 * the process (including dependencies) to stderr.
 *
 * The MCP `logging/setLevel` notification path is deprecated in protocol
 * revision 2026-07-28, which directs stdio servers to log to stderr instead.
 * This is that stderr.
 */

export const LOG_LEVELS = ['silent', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_RANK: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
};

export type LogFormat = 'pretty' | 'json';

export interface Logger {
  error(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  debug(msg: string, fields?: Record<string, unknown>): void;
  trace(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
  readonly level: LogLevel;
}

export interface LoggerOptions {
  level?: LogLevel;
  format?: LogFormat;
  /** Injected for tests; defaults to writing to the real stderr. */
  write?: (line: string) => void;
  bindings?: Record<string, unknown>;
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LOG_LEVELS as readonly string[]).includes(value);
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const format = options.format ?? 'pretty';
  const write = options.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const bindings = options.bindings ?? {};

  const emit = (
    msgLevel: Exclude<LogLevel, 'silent'>,
    msg: string,
    fields?: Record<string, unknown>,
  ) => {
    if (LEVEL_RANK[msgLevel] > LEVEL_RANK[level]) return;
    const merged = { ...bindings, ...(fields ?? {}) };
    if (format === 'json') {
      write(
        JSON.stringify({
          time: new Date().toISOString(),
          level: msgLevel,
          msg,
          ...merged,
        }),
      );
      return;
    }
    const suffix = Object.keys(merged).length > 0 ? ` ${formatFields(merged)}` : '';
    write(`${new Date().toISOString()} ${msgLevel.padEnd(5)} ${msg}${suffix}`);
  };

  return {
    level,
    error: (m, f) => emit('error', m, f),
    warn: (m, f) => emit('warn', m, f),
    info: (m, f) => emit('info', m, f),
    debug: (m, f) => emit('debug', m, f),
    trace: (m, f) => emit('trace', m, f),
    child: (extra) => createLogger({ level, format, write, bindings: { ...bindings, ...extra } }),
  };
}

function formatFields(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' ');
}

/** A logger that discards everything, for tests and for `--doctor` runs. */
export function silentLogger(): Logger {
  return createLogger({ level: 'silent', write: () => {} });
}

/**
 * Redirects console.log/info/debug/warn to stderr for the lifetime of the
 * process. console.error already writes to stderr and is left alone.
 * Returns a restore function so tests can undo it.
 */
export function installStdoutGuard(logger: Logger): () => void {
  const original = {
    log: console.log,
    info: console.info,
    debug: console.debug,
    warn: console.warn,
  };
  const redirect =
    (method: string) =>
    (...args: unknown[]) => {
      logger.warn('console output redirected away from the MCP stdout channel', {
        method,
        text: args
          .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
          .join(' ')
          .slice(0, 500),
      });
    };
  console.log = redirect('log');
  console.info = redirect('info');
  console.debug = redirect('debug');
  console.warn = redirect('warn');
  return () => {
    console.log = original.log;
    console.info = original.info;
    console.debug = original.debug;
    console.warn = original.warn;
  };
}
