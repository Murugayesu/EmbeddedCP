/**
 * Structured errors carried across the whole server.
 *
 * Every failure a tool can produce is one of these, so the MCP layer can map it
 * to a machine-readable envelope without each tool inventing its own shape. The
 * `remediation` lines are written for the model to read out to a human: they say
 * what to do, not what went wrong.
 */

export type ErrorCode =
  // toolchain / process
  | 'TOOLCHAIN_NOT_FOUND'
  | 'TOOL_NOT_EXECUTABLE'
  | 'TOOL_FAILED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'ENV_NOT_READY'
  // projects
  | 'PROJECT_NOT_FOUND'
  | 'UNSUPPORTED_PROJECT'
  | 'PATH_NOT_ALLOWED'
  | 'NO_ALLOWED_ROOTS'
  // ports and serial
  | 'PORT_NOT_FOUND'
  | 'PORT_BUSY'
  | 'PORT_BUSY_EXTERNAL'
  | 'PORT_AMBIGUOUS'
  | 'PORT_OPEN_FAILED'
  | 'DRIVER_MISSING'
  | 'SERIAL_DISCONNECTED'
  | 'SESSION_NOT_FOUND'
  | 'TELEMETRY_NOT_STARTED'
  | 'SESSION_CLOSED'
  | 'SESSION_LIMIT'
  | 'SERIAL_BACKEND_UNAVAILABLE'
  // probes and targets
  | 'PROBE_NOT_FOUND'
  | 'TARGET_NOT_FOUND'
  | 'BOOT_MODE'
  | 'BOARD_MISMATCH'
  | 'VERSION_MISMATCH'
  // build and flash
  | 'BUILD_FAILED'
  /** The binaries on disk do not correspond to the current sources, so flashing them would mislead. */
  | 'BUILD_STALE'
  | 'FLASH_FAILED'
  | 'VERIFY_FAILED'
  | 'READ_PROTECTED'
  | 'SIZE_OVERFLOW'
  | 'MISSING_LIBRARY'
  | 'ARTIFACT_INVALID'
  | 'ADDRESS_INVALID'
  // safety
  | 'CONFIRMATION_REQUIRED'
  | 'NEVER_ALLOWED'
  | 'ARG_UNSAFE_FOR_CMD'
  | 'PERMISSION_DENIED'
  // generic
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_PLATFORM'
  | 'INTERNAL';

export interface StructuredError {
  code: ErrorCode;
  message: string;
  hint?: string;
  remediation?: string[];
  stderrTail?: string;
  details?: Record<string, unknown>;
  retryable?: boolean;
}

export interface EmbeddedErrorOptions {
  hint?: string;
  remediation?: string[];
  stderrTail?: string;
  details?: Record<string, unknown>;
  retryable?: boolean;
  cause?: unknown;
}

/** Longest stderr excerpt attached to an error, in characters. */
const STDERR_TAIL_LIMIT = 2048;

export class EmbeddedError extends Error {
  readonly code: ErrorCode;
  readonly hint?: string;
  readonly remediation?: string[];
  readonly stderrTail?: string;
  readonly details?: Record<string, unknown>;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, options: EmbeddedErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'EmbeddedError';
    this.code = code;
    this.hint = options.hint;
    this.remediation = options.remediation;
    this.stderrTail = tail(options.stderrTail, STDERR_TAIL_LIMIT);
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }

  toStructured(): StructuredError {
    const out: StructuredError = { code: this.code, message: this.message };
    if (this.hint !== undefined) out.hint = this.hint;
    if (this.remediation !== undefined && this.remediation.length > 0) {
      out.remediation = this.remediation;
    }
    if (this.stderrTail !== undefined) out.stderrTail = this.stderrTail;
    if (this.details !== undefined) out.details = this.details;
    if (this.retryable) out.retryable = true;
    return out;
  }

  /** One line a human can act on: what failed, then what to do about it. */
  toDisplayString(): string {
    const parts = [`${this.code}: ${this.message}`];
    if (this.hint) parts.push(this.hint);
    for (const step of this.remediation ?? []) parts.push(`- ${step}`);
    return parts.join('\n');
  }
}

/** Narrows an unknown throw to an EmbeddedError, wrapping anything else as INTERNAL. */
export function asEmbeddedError(err: unknown): EmbeddedError {
  if (err instanceof EmbeddedError) return err;
  if (err instanceof Error) {
    return new EmbeddedError('INTERNAL', err.message, { cause: err });
  }
  return new EmbeddedError('INTERNAL', String(err));
}

export function isEmbeddedError(err: unknown, code?: ErrorCode): err is EmbeddedError {
  return err instanceof EmbeddedError && (code === undefined || err.code === code);
}

function tail(text: string | undefined, limit: number): string | undefined {
  if (text === undefined) return undefined;
  const trimmed = text.trimEnd();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= limit) return trimmed;
  return `...${trimmed.slice(trimmed.length - limit)}`;
}
