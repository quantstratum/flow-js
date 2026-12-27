import { decodeJson, Fields } from "./decode.js";
import {
  ApiError,
  DeadlineExceededError,
  FlowError,
  type Limits,
  ProtocolError,
  TransportError,
} from "./errors.js";

// Only for an answer that is not an error of Flow. Otherwise its body decides.
const RETRYABLE = new Set([429, 502, 503, 504]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// The longest time that a timer of the platform can hold.
export const MAX_TIMER_MS = 2 ** 31 - 1;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** A key. Its text form is always redacted. */
export class ApiKey {
  readonly #secret: string;

  constructor(secret: string) {
    if (typeof secret !== "string" || !/^[\x21-\x7e]+$/.test(secret)) {
      throw new RangeError("the key must be visible ASCII without spaces");
    }
    this.#secret = secret;
  }

  toString(): string {
    return "ApiKey(redacted)";
  }

  toJSON(): string {
    return this.toString();
  }

  /** The value of the Authorization header. */
  header(): string {
    return `Bearer ${this.#secret}`;
  }
}

/** Attempts in total and the bounds of the random wait between them. */
export interface RetryPolicy {
  /** 4 by default. */
  readonly attempts?: number | undefined;
  /** 500 by default. */
  readonly baseMs?: number | undefined;
  /** 30,000 by default. */
  readonly capMs?: number | undefined;
}

export interface HttpOptions {
  readonly baseUrl: string;
  /** Total time of one read, with its retries and waits, or of the opening of a stream. 60,000 by default. */
  readonly deadlineMs?: number | undefined;
  readonly retry?: RetryPolicy | undefined;
  /** Size limit of a body after decompression, or of a message of a stream. 32 MiB by default. */
  readonly maxBodyBytes?: number | undefined;
  /** Another `fetch`, for tests. It receives the key in the headers. */
  readonly fetch?: Fetch | undefined;
}

/** A correct answer, decoded but not read yet. */
export interface Answer {
  readonly fields: Fields;
  readonly limits: Limits;
}

function baseAddress(text: string): string {
  // The error of URL shows its input, so it is not passed on.
  if (!URL.canParse(text)) throw new RangeError("the base address is not a URL");
  const url = new URL(text);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new RangeError("the base address must use https");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new RangeError("the base address must have no user, query or fragment");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function retryAfterMs(value: string | null): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (/^[0-9]{1,9}$/.test(text)) return Number(text) * 1000;
  // Date.parse takes nearly anything, such as "1.5". An HTTP date starts with the day of the week.
  if (!/^[A-Z][a-z]{2,8},? /.test(text)) return null;
  const moment = Date.parse(text.endsWith("GMT") ? text : `${text} GMT`);
  return Number.isNaN(moment) ? null : Math.max(0, moment - Date.now());
}

function readLimits(headers: Headers): Limits {
  const number = (name: string): number | null => {
    const text = headers.get(name) ?? "";
    const value = Number(text);
    return /^[0-9]+$/.test(text) && Number.isSafeInteger(value) ? value : null;
  };
  return {
    rateLimit: number("X-RateLimit-Limit"),
    rateRemaining: number("X-RateLimit-Remaining"),
    rateResetS: number("X-RateLimit-Reset"),
    quotaLimit: number("X-Quota-Limit"),
    quotaRemaining: number("X-Quota-Remaining"),
    quotaResetMs: number("X-Quota-Reset-Ms"),
  };
}

export function apiError(status: number, headers: Headers, body: Uint8Array): ApiError {
  const headerMs = retryAfterMs(headers.get("Retry-After"));
  const limits = readLimits(headers);
  try {
    const answer = new Fields(decodeJson(body), "answer");
    const error = answer.child("error");
    return new ApiError({
      status,
      code: error.text("code"),
      message: error.text("message"),
      retryable: error.boolean("retryable"),
      retryAfterMs: error.integerOrNull("retry_after_ms") ?? headerMs,
      details: error.rawMap("details"),
      requestId: answer.text("request_id"),
      limits,
    });
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    return new ApiError({
      status,
      code: null,
      message: "the answer is not an error of Flow",
      retryable: RETRYABLE.has(status),
      retryAfterMs: headerMs,
      details: {},
      requestId: headers.get("X-Request-Id"),
      limits,
    });
  }
}

/** The names of a failure of `fetch` or of a socket. Its own text is left out, since it can show the request. */
export function transportFailure(error: unknown): FlowError {
  const cause = error instanceof Error ? (error.cause ?? error) : undefined;
  const code = cause instanceof Error && "code" in cause ? String(cause.code) : "";
  if (/^(?:Z_|ERR__?(?:BROTLI|ZSTD))/.test(code)) {
    return new ProtocolError("the answer has a broken content encoding");
  }
  const known = /^[A-Z0-9_]+$/.test(code) ? `: ${code}` : "";
  return new TransportError(`the request failed${known}`);
}

/** Ends after the time or when the signal aborts. The caller looks at the signal. */
export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.min(ms, MAX_TIMER_MS));
    signal.addEventListener("abort", done);
  });
}

/** Where a stream opens. */
export interface StreamTarget {
  readonly url: string;
  readonly key: ApiKey;
  readonly maxBytes: number;
}

/** GET requests to one base address, with a deadline and bounded retries. */
export class HttpClient {
  readonly #base: string;
  readonly #key: ApiKey;
  readonly #fetch: Fetch;
  readonly #deadlineMs: number;
  readonly #maxBodyBytes: number;
  readonly #retry: { attempts: number; baseMs: number; capMs: number };

  constructor(key: ApiKey, options: HttpOptions) {
    const { deadlineMs = 60_000, maxBodyBytes = 32 * 1024 * 1024, retry = {} } = options;
    const { attempts = 4, baseMs = 500, capMs = 30_000 } = retry;
    if (!(deadlineMs > 0 && deadlineMs <= MAX_TIMER_MS) || !(maxBodyBytes > 0)) {
      throw new RangeError("the deadline and the size limit must be positive and within range");
    }
    if (!Number.isInteger(attempts) || attempts < 1 || !(baseMs >= 0) || !(capMs >= 0)) {
      throw new RangeError("a retry policy needs one attempt or more and waits of zero or more");
    }
    this.#base = baseAddress(options.baseUrl);
    this.#key = key;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#deadlineMs = deadlineMs;
    this.#maxBodyBytes = maxBodyBytes;
    this.#retry = { attempts, baseMs, capMs };
  }

  get streamTarget(): StreamTarget {
    const url = `${this.#base.replace(/^http/, "ws")}/stream`;
    return { url, key: this.#key, maxBytes: this.#maxBodyBytes };
  }

  /** Reads one JSON object. */
  async get(
    path: string,
    query: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<Answer> {
    const search = new URLSearchParams(query).toString();
    const url = this.#base + path + (search && `?${search}`);
    return this.attempt((stop) => this.#once(url, stop), signal);
  }

  /** Does it until it works. The deadline covers every attempt and wait. */
  async attempt<T>(
    once: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    attempts = this.#retry.attempts,
  ): Promise<T> {
    signal?.throwIfAborted();
    const end = performance.now() + this.#deadlineMs;
    const stop = new AbortController();
    const cancel = (): void => {
      stop.abort(signal?.reason);
    };
    const timer = setTimeout(() => {
      stop.abort(new DeadlineExceededError(`no answer within ${this.#deadlineMs} ms`));
    }, this.#deadlineMs);
    signal?.addEventListener("abort", cancel);
    try {
      return await this.#attempts(once, stop.signal, attempts, end);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  async #attempts<T>(
    once: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
    attempts: number,
    end: number,
  ): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await once(signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof FlowError) || !error.retryable) throw error;
        if (attempt >= attempts) throw error;
        const asked = error instanceof ApiError ? error.retryAfterMs : null;
        const wait = asked ?? this.randomWaitMs(attempt);
        // The caller learns the real reason now instead of a deadline later.
        if (performance.now() + wait >= end) throw error;
        await sleep(wait, signal);
        signal.throwIfAborted();
      }
    }
  }

  /** A random wait after the attempt with this number, counted from 1. */
  /** No random wait is longer. */
  get longestWaitMs(): number {
    return this.#retry.capMs;
  }

  randomWaitMs(attempt: number): number {
    const { baseMs, capMs } = this.#retry;
    const least = Math.min(baseMs, capMs);
    const most = Math.min(capMs, baseMs * 2 ** Math.min(attempt, 60));
    return least + Math.random() * (most - least);
  }

  async #once(url: string, signal: AbortSignal): Promise<Answer> {
    let response: Response;
    let body: Uint8Array;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        headers: { Authorization: this.#key.header(), Accept: "application/json" },
        // The key must not reach another host.
        redirect: "manual",
        signal,
      });
      body = await this.#read(response);
    } catch (error) {
      throw error instanceof FlowError ? error : transportFailure(error);
    }
    if (response.status !== 200) throw apiError(response.status, response.headers, body);
    return { fields: new Fields(decodeJson(body), "answer"), limits: readLimits(response.headers) };
  }

  async #read(response: Response): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const stream: AsyncIterable<Uint8Array> | Uint8Array[] = response.body ?? [];
    for await (const chunk of stream) {
      size += chunk.byteLength;
      if (size > this.#maxBodyBytes) {
        throw new ProtocolError(`the answer exceeds ${this.#maxBodyBytes} bytes`);
      }
      chunks.push(chunk);
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  }
}
