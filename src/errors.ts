/**
 * Typed errors raised by SW RDC (Schema Weaver Revenue Data Connector).
 *
 * Every error is safe to serialize into logs and MCP tool responses. Upstream
 * Razorpay error bodies are summarized, never copied verbatim with headers.
 */

export type ConnectorErrorCode =
  | 'INVALID_ARGS'
  | 'AUTH_EXPIRED'
  | 'PERMISSION'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'UPSTREAM_ERROR'
  | 'NETWORK_ERROR'
  | 'ABORTED'
  | 'UNSUPPORTED';

export interface ConnectorErrorOptions {
  retryable?: boolean;
  statusCode?: number;
  details?: unknown;
  cause?: unknown;
}

export class ConnectorError extends Error {
  readonly code: ConnectorErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly details?: unknown;

  constructor(
    code: ConnectorErrorCode,
    message: string,
    options: ConnectorErrorOptions = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'ConnectorError';
    this.code = code;
    this.retryable = options.retryable ?? defaultRetryable(code);
    this.statusCode = options.statusCode;
    this.details = options.details;
  }

  toJSON(): {
    ok: false;
    error: {
      code: ConnectorErrorCode;
      message: string;
      retryable: boolean;
      statusCode?: number;
      details?: unknown;
    };
  } {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        retryable: this.retryable,
        ...(this.statusCode !== undefined
          ? { statusCode: this.statusCode }
          : {}),
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

function defaultRetryable(code: ConnectorErrorCode): boolean {
  return code === 'RATE_LIMITED' || code === 'NETWORK_ERROR';
}

export function isConnectorError(value: unknown): value is ConnectorError {
  return value instanceof ConnectorError;
}

export function asConnectorError(value: unknown): ConnectorError {
  if (value instanceof ConnectorError) return value;
  if (value instanceof Error) {
    return new ConnectorError('UPSTREAM_ERROR', value.message, {
      cause: value,
    });
  }
  return new ConnectorError('UPSTREAM_ERROR', String(value));
}
