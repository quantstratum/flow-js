import { decodeJson, Fields } from "./decode.js";
import { ApiError, FlowError, ProtocolError, StreamClosedError, StreamError } from "./errors.js";
import { type HttpClient, MAX_TIMER_MS, sleep } from "./http.js";
import { type Book, readBook, readTrade, type Trade } from "./models.js";
import { openSocket, type Socket } from "./socket.js";

const SILENCE_MS = 45_000;
const TOO_MANY_WAIT_MS = 60_000;

export type Channel = "trades" | "book";

export interface Subscription {
  readonly channel: Channel;
  readonly market: string;
}

interface Sequenced {
  readonly market: string;
  readonly epoch: string;
  readonly sequence: number;
  readonly generatedMs: number;
}

/** The last prints. They replace all that the caller had, and there can be none. */
export interface TradesSnapshot extends Sequenced {
  readonly type: "tradesSnapshot";
  readonly trades: readonly Trade[];
}

/** New prints. */
export interface TradesUpdate extends Sequenced {
  readonly type: "tradesUpdate";
  readonly trades: readonly Trade[];
}

/** The whole present book, or null when there is none. */
export interface BookSnapshot extends Sequenced {
  readonly type: "bookSnapshot";
  readonly book: Book | null;
}

/** The whole book after a change. */
export interface BookUpdate extends Sequenced {
  readonly type: "bookUpdate";
  readonly book: Book | null;
}

/**
 * Flow lost the venue since `fromMs`, and what came in between is not known. `toMs` is null while it
 * lasts. Another one with the same `fromMs` has its end.
 */
export interface StreamGap extends Subscription {
  readonly type: "gap";
  readonly fromMs: number;
  readonly toMs: number | null;
  readonly reason: string;
}

/**
 * The connection is lost and will be tried again. The data can be old until each stream gives
 * `resumed` or a snapshot.
 */
export interface Disconnected {
  readonly type: "disconnected";
  readonly error: FlowError;
  readonly retryInMs: number;
}

/** After `disconnected`, this stream goes on without a loss. */
export interface Resumed extends Subscription {
  readonly type: "resumed";
}

/** The server refused this subscription and will not take it later. The others go on. */
export interface Refused extends Subscription {
  readonly type: "refused";
  readonly error: StreamError;
}

export type StreamMessage =
  | TradesSnapshot
  | TradesUpdate
  | BookSnapshot
  | BookUpdate
  | StreamGap
  | Disconnected
  | Resumed
  | Refused;

interface State extends Subscription {
  phase: "waiting" | "live" | "resuming" | "refused";
  epoch: string;
  applied: number;
  /** The connection was lost and the caller does not know yet that this stream goes on. */
  lost: boolean;
  /** Subscriptions in a row that failed and can be tried again. */
  failures: number;
  /** Do not subscribe before this time of `performance.now()`. */
  notBefore: number;
}

/** The streams of one caller, through all its connections. */
class Streams {
  /** Connections in a row that were lost before they lasted. */
  #failures = 0;
  /** When this connection gave its first snapshot or resumed. */
  #goodSince: number | null = null;
  /** What the last error of this connection asked to wait. */
  retryAfterMs: number | null = null;
  readonly #http: HttpClient;
  readonly #states: ReadonlyMap<string, State>;
  readonly #requests = new Map<string, State>();
  readonly #timers = new Set<NodeJS.Timeout>();
  #socket: Socket;
  #lastId = 0;

  constructor(http: HttpClient, subscriptions: readonly Subscription[], socket: Socket) {
    this.#http = http;
    this.#socket = socket;
    this.#states = new Map(
      subscriptions.map(({ channel, market }) => [
        `${channel}:${market}`,
        {
          channel,
          market,
          phase: "waiting",
          epoch: "",
          applied: 0,
          lost: false,
          failures: 0,
          notBefore: 0,
        },
      ]),
    );
    this.#ask();
  }

  get ended(): boolean {
    return [...this.#states.values()].every(({ phase }) => phase === "refused");
  }

  /** Closes the connection. */
  close(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#socket.close();
  }

  /**
   * Counts a loss and gives the random wait after it. Each opening costs a request of the quota, so
   * only a connection that lasted ends the growth of the waits.
   */
  lose(): number {
    const since = this.#goodSince;
    if (since !== null && performance.now() - since >= this.#http.longestWaitMs) this.#failures = 0;
    this.#goodSince = null;
    this.#failures += 1;
    return this.#http.randomWaitMs(this.#failures);
  }

  /** Goes on with a new connection. */
  reopen(socket: Socket): void {
    this.#socket = socket;
    this.#requests.clear();
    this.#lastId = 0;
    this.retryAfterMs = null;
    for (const state of this.#states.values()) state.lost = true;
    this.#ask();
  }

  #ask(): void {
    for (const state of this.#states.values()) {
      if (state.phase === "refused") continue;
      // A book has another epoch in each connection, so it cannot go on.
      if (state.channel === "trades" && state.phase !== "waiting") this.#resume(state);
      else if (state.notBefore > performance.now()) this.#subscribeLater(state);
      else this.#subscribe(state);
    }
  }

  #send(state: State, op: string, fields: Readonly<Record<string, unknown>>): void {
    this.#lastId += 1;
    const id = String(this.#lastId);
    this.#requests.set(id, state);
    this.#socket.send({ op, id, ...fields });
  }

  #subscribe(state: State): void {
    state.phase = "waiting";
    this.#send(state, "subscribe", { channel: state.channel, market: state.market });
  }

  #resume(state: State): void {
    const { channel, market, epoch, applied } = state;
    state.phase = "resuming";
    this.#send(state, "resume", { stream: `${channel}:${market}`, epoch, after: applied });
  }

  next(silenceMs: number): Promise<Uint8Array | FlowError> {
    return this.#socket.next(silenceMs);
  }

  /** Reads one frame. Gives what the caller must see of it. */
  read(frame: Uint8Array): StreamMessage | undefined {
    const f = new Fields(decodeJson(frame), "message");
    const type = f.text("type");
    switch (type) {
      case "snapshot":
      case "update":
      case "gap":
        return this.#data(type, f);
      case "resumed":
        return this.#resumed(f);
      case "error":
        return this.#error(f);
      case "subscribed":
        f.text("id");
        f.text("stream");
        f.text("epoch");
        return undefined;
      case "heartbeat":
        f.integer("generated_ms");
        return undefined;
      default:
        return undefined;
    }
  }

  #data(type: "snapshot" | "update" | "gap", f: Fields): StreamMessage | undefined {
    const state = this.#states.get(f.text("stream"));
    const epoch = f.text("epoch");
    const sequence = f.integer("sequence");
    if (state === undefined) return undefined;
    const message = readData(type, f, state, epoch, sequence);
    if (state.phase === "refused") return undefined;
    if (type === "snapshot") {
      Object.assign(state, { phase: "live", epoch, applied: sequence, lost: false });
      Object.assign(state, { failures: 0, notBefore: 0 });
      this.#goodSince ??= performance.now();
      return message;
    }
    if (state.phase !== "live" || epoch !== state.epoch || sequence <= state.applied) {
      return undefined;
    }
    if (sequence !== state.applied + 1) {
      this.#resume(state);
      return undefined;
    }
    state.applied = sequence;
    return message;
  }

  #resumed(f: Fields): StreamMessage | undefined {
    const id = f.text("id");
    f.text("stream");
    f.integer("after");
    const epoch = f.text("epoch");
    const state = this.#requests.get(id);
    this.#requests.delete(id);
    if (state?.phase !== "resuming" || epoch !== state.epoch) return undefined;
    state.phase = "live";
    this.#goodSince ??= performance.now();
    if (!state.lost) return undefined;
    state.lost = false;
    return { type: "resumed", channel: state.channel, market: state.market };
  }

  #error(f: Fields): StreamMessage | undefined {
    const id = f.textOrNull("id");
    f.textOrNull("stream");
    const e = f.child("error");
    const error = new StreamError({
      code: e.text("code"),
      message: e.text("message"),
      retryable: e.boolean("retryable"),
      retryAfterMs: e.integerOrNull("retry_after_ms"),
      details: e.rawMap("details"),
    });
    this.retryAfterMs = error.retryAfterMs;
    const state = id === null ? undefined : this.#requests.get(id);
    if (id === null || state === undefined) return undefined;
    this.#requests.delete(id);
    if (error.code === "resume_expired") {
      state.phase = "waiting";
      return undefined;
    }
    if (error.retryable) {
      state.failures += 1;
      const wait = error.retryAfterMs ?? this.#http.randomWaitMs(state.failures);
      state.notBefore = performance.now() + wait;
      this.#subscribeLater(state);
      return undefined;
    }
    state.phase = "refused";
    return { type: "refused", channel: state.channel, market: state.market, error };
  }

  #subscribeLater(state: State): void {
    state.phase = "waiting";
    const timer = setTimeout(
      () => {
        this.#timers.delete(timer);
        if (state.phase === "waiting") this.#subscribe(state);
      },
      Math.min(Math.ceil(state.notBefore - performance.now()), MAX_TIMER_MS),
    );
    this.#timers.add(timer);
  }
}

function readData(
  type: "snapshot" | "update" | "gap",
  f: Fields,
  { channel, market }: Subscription,
  epoch: string,
  sequence: number,
): StreamMessage {
  if (type === "gap") {
    const [fromMs, toMs] = [f.integer("from_ms"), f.integerOrNull("to_ms")];
    return { type, channel, market, fromMs, toMs, reason: f.text("reason") };
  }
  const head = { market, epoch, sequence, generatedMs: f.integer("generated_ms") };
  const data = f.child("data");
  if (channel === "trades") {
    const trades = data.rows("trades", readTrade);
    return { type: type === "snapshot" ? "tradesSnapshot" : "tradesUpdate", ...head, trades };
  }
  const fields = data.childOrNull("book");
  const book = fields && readBook(fields);
  return { type: type === "snapshot" ? "bookSnapshot" : "bookUpdate", ...head, book };
}

/** Every message of the streams, until the caller stops or an error that waiting does not mend. */
export async function* readStream(
  http: HttpClient,
  subscriptions: readonly Subscription[],
  signal: AbortSignal = new AbortController().signal,
  silenceMs = SILENCE_MS,
): AsyncGenerator<StreamMessage, void, undefined> {
  const open = (stop: AbortSignal): Promise<Socket> => openSocket(http.streamTarget, stop);
  const streams = new Streams(http, subscriptions, await http.attempt(open, signal));
  const stop = (): void => {
    streams.close();
  };
  signal.addEventListener("abort", stop);
  try {
    while (!streams.ended) {
      signal.throwIfAborted();
      let lost = await streams.next(silenceMs);
      signal.throwIfAborted();
      if (!(lost instanceof FlowError)) {
        try {
          const message = streams.read(lost);
          if (message !== undefined) yield message;
          continue;
        } catch (error) {
          if (!(error instanceof ProtocolError)) throw error;
          lost = error;
        }
      }
      streams.close();
      for (let socket: Socket | undefined; socket === undefined;) {
        if (!lost.retryable) throw lost;
        const randomMs = streams.lose();
        const retryInMs = askedWaitMs(lost, streams) ?? randomMs;
        const due = performance.now() + retryInMs;
        yield { type: "disconnected", error: lost, retryInMs };
        await sleep(Math.max(0, due - performance.now()), signal);
        signal.throwIfAborted();
        try {
          socket = await http.attempt(open, signal, 1);
          streams.reopen(socket);
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof FlowError)) throw error;
          lost = error;
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", stop);
    streams.close();
  }
}

function askedWaitMs(lost: FlowError, streams: Streams): number | null {
  if (lost instanceof ApiError) return lost.retryAfterMs;
  if (lost instanceof StreamClosedError && lost.code === 4429) {
    return streams.retryAfterMs ?? TOO_MANY_WAIT_MS;
  }
  return null;
}
