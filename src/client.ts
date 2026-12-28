import type { Fields } from "./decode.js";
import { ProtocolError } from "./errors.js";
import { ApiKey, HttpClient, type HttpOptions } from "./http.js";
import { readStream, type StreamMessage, type Subscription } from "./stream.js";
import {
  type Book,
  type Candle,
  type Context,
  type CoverageReport,
  type Event,
  type EventAnswer,
  type Funding,
  type MarketList,
  type Page,
  readBook,
  readCandle,
  readContext,
  readCoverage,
  readEvent,
  readFunding,
  readMarket,
  readMeta,
  readTrade,
  readWindow,
  type Trade,
} from "./models.js";

export const BASE_URL = "https://flow.quantstratum.com/api/v1";

type Query = Readonly<Record<string, string>>;

export interface ReadOptions {
  /** Stops a request or a wait. The read then rejects with the reason of the signal. */
  readonly signal?: AbortSignal | undefined;
}

/** A window [fromMs, toMs) of UTC milliseconds. */
export interface WindowOptions extends ReadOptions {
  readonly fromMs?: number | undefined;
  readonly toMs?: number | undefined;
}

export interface ListOptions extends WindowOptions {
  /** Most rows of one page. */
  readonly limit?: number | undefined;
  /** `nextCursor` of an earlier page, for the same market and method. `limit` can change. */
  readonly cursor?: string | undefined;
}

export interface EventsOptions extends ListOptions {
  readonly market?: string | undefined;
  readonly kind?: string | undefined;
}

export interface MarketsOptions extends ReadOptions {
  /** Also the markets that the venue removed. */
  readonly delisted?: boolean | undefined;
}

export type FlowClientOptions = Partial<HttpOptions>;

function text(name: string, value: string, longest: number): string {
  // A character is a code point, as in the contract.
  const length = typeof value === "string" && value.isWellFormed() ? Array.from(value).length : 0;
  if (length < 1 || length > longest) {
    throw new RangeError(`${name} must have from 1 to ${longest} characters`);
  }
  return value;
}

function time(name: string, value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be an integer of UTC milliseconds`);
  }
  return String(value);
}

function toQuery(options: ListOptions & { market?: string | undefined }): Record<string, string> {
  const { market, fromMs, toMs, limit, cursor } = options;
  const query: Record<string, string> = {};
  if (market !== undefined) query["market"] = text("market", market, 64);
  if (fromMs !== undefined) query["from"] = time("fromMs", fromMs);
  if (toMs !== undefined) query["to"] = time("toMs", toMs);
  if (fromMs !== undefined && toMs !== undefined && fromMs >= toMs) {
    throw new RangeError("fromMs must be before toMs");
  }
  if (limit !== undefined) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError("limit must be an integer of 1 or more");
    }
    query["limit"] = String(limit);
  }
  if (cursor !== undefined) query["cursor"] = text("cursor", cursor, 512);
  return query;
}

/** A list that is not read yet: `page()` reads one page and `for await` every page to the end. */
export class PagedRead<T> implements AsyncIterable<Page<T>> {
  readonly #http: HttpClient;
  readonly #path: string;
  readonly #name: string;
  readonly #read: (fields: Fields) => T;
  readonly #query: Query;
  readonly #signal: AbortSignal | undefined;

  /** @internal */
  constructor(
    http: HttpClient,
    path: string,
    name: string,
    read: (fields: Fields) => T,
    query: Query,
    signal: AbortSignal | undefined,
  ) {
    this.#http = http;
    this.#path = path;
    this.#name = name;
    this.#read = read;
    this.#query = query;
    this.#signal = signal;
  }

  page(): Promise<Page<T>> {
    return this.#page(this.#query);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Page<T>, void, undefined> {
    let query = this.#query;
    const seen = new Set([query["cursor"]]);
    for (;;) {
      const page = await this.#page(query);
      yield page;
      if (page.nextCursor === null) return;
      if (seen.has(page.nextCursor)) throw new ProtocolError("the service repeated a cursor");
      seen.add(page.nextCursor);
      query = { ...this.#query, cursor: page.nextCursor };
    }
  }

  async #page(query: Query): Promise<Page<T>> {
    const { fields: f, limits } = await this.#http.get(this.#path, query, this.#signal);
    const events = this.#name === "events";
    return {
      meta: readMeta(f.child("meta")),
      market: events ? null : f.text("market"),
      window: readWindow(f.child("window")),
      coverage: readCoverage(f.child("coverage")),
      rows: f.rows(this.#name, this.#read),
      nextCursor: f.child("page").textOrNull("next"),
      withheld: events ? f.integer("withheld") : null,
      limits,
    };
  }
}

/**
 * Read only client. Times are UTC milliseconds and a window is [fromMs, toMs).
 *
 * Without `fromMs` or `toMs` the service uses its default and the answer says the window. A market
 * key keeps its case: ETH, xyz:NVDA, spot:HYPE-USDC. A wrong argument is a RangeError.
 */
export class FlowClient {
  readonly #http: HttpClient;

  constructor(key: ApiKey | string, options: FlowClientOptions = {}) {
    this.#http = new HttpClient(key instanceof ApiKey ? key : new ApiKey(key), {
      ...options,
      baseUrl: options.baseUrl ?? BASE_URL,
    });
  }

  /** Every market of the catalog. */
  async markets(options: MarketsOptions = {}): Promise<MarketList> {
    const query: Query = options.delisted ? { delisted: "true" } : {};
    const { fields: f, limits } = await this.#http.get("/markets", query, options.signal);
    return {
      meta: readMeta(f.child("meta")),
      catalogMs: f.integer("catalog_ms"),
      markets: f.rows("markets", readMarket),
      limits,
    };
  }

  /** What Flow recorded of one market: trades, book and contexts. */
  async coverage(market: string, options: WindowOptions = {}): Promise<CoverageReport> {
    const { fromMs, toMs, signal } = options;
    const query = toQuery({ market: text("market", market, 64), fromMs, toMs });
    const { fields: f, limits } = await this.#http.get("/coverage", query, signal);
    return {
      meta: readMeta(f.child("meta")),
      market: f.text("market"),
      window: readWindow(f.child("window")),
      datasets: f.rows("datasets", readCoverage),
      limits,
    };
  }

  /** Recorded prints, from the oldest to the newest by receivedMs. */
  trades(market: string, options: ListOptions = {}): PagedRead<Trade> {
    return this.#history("trades", "trades", readTrade, market, options);
  }

  /** Recorded books of up to 20 levels a side, by receivedMs. */
  books(market: string, options: ListOptions = {}): PagedRead<Book> {
    return this.#history("book", "books", readBook, market, options);
  }

  /** Mark, oracle, open interest and funding as they were, by receivedMs. */
  contexts(market: string, options: ListOptions = {}): PagedRead<Context> {
    return this.#history("contexts", "contexts", readContext, market, options);
  }

  /**
   * Candles of 1m, 5m, 15m, 1h, 4h or 1d, by openMs.
   *
   * The service rounds both ends out to whole candles, and the page says the result.
   */
  candles(market: string, interval: string, options: ListOptions = {}): PagedRead<Candle> {
    const extra = { interval: text("interval", interval, 16) };
    return this.#history("candles", "candles", readCandle, market, options, extra);
  }

  /** Settled funding of a perpetual, by eventMs. */
  funding(market: string, options: ListOptions = {}): PagedRead<Funding> {
    return this.#history("funding", "funding", readFunding, market, options);
  }

  /** Market events, from the newest to the oldest by knownMs. */
  events(options: EventsOptions = {}): PagedRead<Event> {
    const query = toQuery(options);
    if (options.kind !== undefined) query["kind"] = text("kind", options.kind, 64);
    return new PagedRead(this.#http, "/events", "events", readEvent, query, options.signal);
  }

  /** One event at any age. */
  async event(eventId: string, options: ReadOptions = {}): Promise<EventAnswer> {
    if ([".", ".."].includes(text("eventId", eventId, 96))) {
      throw new RangeError("eventId is not an identifier");
    }
    const path = `/events/${encodeURIComponent(eventId)}`;
    const { fields: f, limits } = await this.#http.get(path, {}, options.signal);
    return { meta: readMeta(f.child("meta")), event: readEvent(f.child("event")), limits };
  }

  /**
   * Live prints and books of a fixed list of streams, over one connection.
   *
   * It connects when the first message is asked for, and connects again alone after a loss. Leave the
   * loop or abort the signal to stop it. A slow caller loses the connection and not the order.
   */
  stream(
    subscriptions: readonly Subscription[],
    options: ReadOptions = {},
  ): AsyncGenerator<StreamMessage, void, undefined> {
    const names = subscriptions.map(({ channel, market }) => {
      if (!["trades", "book"].includes(channel)) {
        throw new RangeError("channel must be trades or book");
      }
      return `${channel}:${text("market", market, 64)}`;
    });
    if (names.length === 0) throw new RangeError("a stream needs one subscription or more");
    if (new Set(names).size < names.length) throw new RangeError("a subscription is repeated");
    return readStream(this.#http, subscriptions, options.signal);
  }

  #history<T>(
    path: string,
    name: string,
    read: (fields: Fields) => T,
    market: string,
    options: ListOptions,
    extra: Query = {},
  ): PagedRead<T> {
    const query = { ...toQuery({ ...options, market: text("market", market, 64) }), ...extra };
    return new PagedRead(this.#http, `/history/${path}`, name, read, query, options.signal);
  }
}
