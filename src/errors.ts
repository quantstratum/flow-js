/** What the headers say of the limits of the key. Null when a header is absent or not valid. */
export interface Limits {
  readonly rateLimit: number | null;
  readonly rateRemaining: number | null;
  readonly rateResetS: number | null;
  readonly quotaLimit: number | null;
  readonly quotaRemaining: number | null;
  readonly quotaResetMs: number | null;
}

/** Root of every failure raised by this package. No message holds a key. */
export abstract class FlowError extends Error {
  /** True when the same request can work later. */
  abstract readonly retryable: boolean;
}

/** The request got no complete answer. */
export class TransportError extends FlowError {
  override readonly name: string = "TransportError";
  readonly retryable = true;
}

/** The total time of the call, retries included, ran out. */
export class DeadlineExceededError extends TransportError {
  override readonly name = "DeadlineExceededError";
}

/** A correct status with an answer that does not follow the contract. Never an empty list. */
export class ProtocolError extends FlowError {
  override readonly name = "ProtocolError";
  readonly retryable: boolean;

  constructor(message: string, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}

export interface ApiErrorFields {
  readonly status: number;
  readonly code: string | null;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly details: Readonly<Record<string, unknown>>;
  readonly requestId: string | null;
  readonly limits: Limits;
}

/**
 * The service refused the request or failed.
 *
 * `code` is null when the body is not an error of Flow, for example from a proxy. A code that this
 * version does not know arrives as it came.
 */
export class ApiError extends FlowError {
  override readonly name = "ApiError";
  readonly status: number;
  readonly code: string | null;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly details: Readonly<Record<string, unknown>>;
  readonly requestId: string | null;
  readonly limits: Limits;

  constructor(fields: ApiErrorFields) {
    super(fields.message);
    this.status = fields.status;
    this.code = fields.code;
    this.retryable = fields.retryable;
    this.retryAfterMs = fields.retryAfterMs;
    this.details = fields.details;
    this.requestId = fields.requestId;
    this.limits = fields.limits;
  }
}

export interface StreamErrorFields {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly details: Readonly<Record<string, unknown>>;
}

/** The server refused a request inside an open stream. It has no HTTP status. */
export class StreamError extends FlowError {
  override readonly name = "StreamError";
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(fields: StreamErrorFields) {
    super(fields.message);
    this.code = fields.code;
    this.retryable = fields.retryable;
    this.retryAfterMs = fields.retryAfterMs;
    this.details = fields.details;
  }
}

/** The connection of a stream was closed. `code` is that of WebSocket, and 1006 without a close frame. */
export class StreamClosedError extends FlowError {
  override readonly name = "StreamClosedError";
  readonly code: number;
  readonly retryable: boolean;

  constructor(code: number) {
    super(`the stream was closed with the code ${code}`);
    this.code = code;
    this.retryable = code !== 4400 && code !== 4401;
  }
}
