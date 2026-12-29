/**
 * What the service answers.
 *
 * Text such as a side, a kind or a reason is kept as it came, since new values can be added.
 */
import type { Decimal } from "./decimal.js";
import type { Fields } from "./decode.js";
import type { Limits } from "./errors.js";

/** Origin of an answer. `calculation` is null for observed data. */
export interface Meta {
  readonly requestId: string;
  readonly generatedMs: number;
  readonly source: string;
  readonly calculation: string | null;
}

export function readMeta(f: Fields): Meta {
  return {
    requestId: f.text("request_id"),
    generatedMs: f.integer("generated_ms"),
    source: f.text("source"),
    calculation: f.textOrNull("calculation"),
  };
}

/** The times t with fromMs <= t < toMs. */
export interface Window {
  readonly fromMs: number;
  readonly toMs: number;
}

export function readWindow(f: Fields): Window {
  return {
    fromMs: f.integer("from_ms"),
    toMs: f.integer("to_ms"),
  };
}

/** A part [fromMs, toMs) of the window without data. It is never a zero. */
export interface Gap {
  readonly fromMs: number;
  readonly toMs: number;
  readonly reason: string;
}

export function readGap(f: Fields): Gap {
  return {
    fromMs: f.integer("from_ms"),
    toMs: f.integer("to_ms"),
    reason: f.text("reason"),
  };
}

/** A kind of event that Flow did not look for in the part [fromMs, toMs) of the window. */
export interface Unexamined {
  readonly kind: string;
  readonly fromMs: number;
  readonly toMs: number;
  /** Such as not_applied or no_level. Other values can be added. */
  readonly reason: string;
}

export function readUnexamined(f: Fields): Unexamined {
  return { kind: f.text("kind"), ...readGap(f) };
}

/** What is missing. No rows and complete is a quiet market; no rows and a gap is not known. */
export interface Coverage {
  readonly dataset: string;
  readonly complete: boolean;
  readonly throughMs: number | null;
  readonly gaps: readonly Gap[];
  /**
   * Only in the events of one market: the kinds that Flow did not look for, also when `complete`
   * is true. Empty is that it looked for all. Null is that it does not say.
   */
  readonly notExamined: readonly Unexamined[] | null;
}

export function readCoverage(f: Fields): Coverage {
  return {
    dataset: f.text("dataset"),
    complete: f.boolean("complete"),
    throughMs: f.integerOrNull("through_ms"),
    gaps: f.rows("gaps", readGap),
    notExamined: f.rowsIfThere("not_examined", readUnexamined),
  };
}

/** One market of the catalog. `dex` is empty for the main list of the venue. */
export interface Market {
  readonly market: string;
  readonly kind: string;
  readonly dex: string;
  readonly base: string;
  readonly quote: string;
  readonly sizeDecimals: number;
  readonly delisted: boolean;
}

export function readMarket(f: Fields): Market {
  return {
    market: f.text("market"),
    kind: f.text("kind"),
    dex: f.text("dex"),
    base: f.text("base"),
    quote: f.text("quote"),
    sizeDecimals: f.integer("size_decimals"),
    delisted: f.boolean("delisted"),
  };
}

/** One print. `side` is what the venue publishes and does not say who took liquidity. */
export interface Trade {
  readonly eventMs: number;
  readonly receivedMs: number;
  readonly tradeId: number;
  readonly side: string;
  readonly price: Decimal;
  readonly size: Decimal;
}

export function readTrade(f: Fields): Trade {
  return {
    eventMs: f.integer("event_ms"),
    receivedMs: f.integer("received_ms"),
    tradeId: f.integer("trade_id"),
    side: f.text("side"),
    price: f.decimal("price"),
    size: f.decimal("size"),
  };
}

/** One level of a book. `orders` is null when it was not kept. */
export interface Level {
  readonly price: Decimal;
  readonly size: Decimal;
  readonly orders: number | null;
}

export function readLevel(f: Fields): Level {
  return {
    price: f.decimal("price"),
    size: f.decimal("size"),
    orders: f.integerOrNull("orders"),
  };
}

/** One recorded book. Two of them do not say what happened in between. */
export interface Book {
  readonly eventMs: number;
  readonly receivedMs: number;
  readonly bids: readonly Level[];
  readonly asks: readonly Level[];
}

export function readBook(f: Fields): Book {
  return {
    eventMs: f.integer("event_ms"),
    receivedMs: f.integer("received_ms"),
    bids: f.rows("bids", readLevel),
    asks: f.rows("asks", readLevel),
  };
}

/**
 * One sample. A measure that is null has its reason in `unavailable`, by its name in the contract,
 * such as funding_hourly. A zero was observed.
 */
export interface Context {
  readonly receivedMs: number;
  readonly mark: Decimal | null;
  readonly oracle: Decimal | null;
  readonly openInterest: Decimal | null;
  readonly fundingHourly: Decimal | null;
  readonly volume24h: Decimal | null;
  readonly unavailable: Readonly<Record<string, string>>;
}

export function readContext(f: Fields): Context {
  return {
    receivedMs: f.integer("received_ms"),
    mark: f.decimalOrNull("mark"),
    oracle: f.decimalOrNull("oracle"),
    openInterest: f.decimalOrNull("open_interest"),
    fundingHourly: f.decimalOrNull("funding_hourly"),
    volume24h: f.decimalOrNull("volume_24h"),
    unavailable: f.textMap("unavailable"),
  };
}

/** One candle [openMs, closeMs). `partial` says that a part was not recorded. */
export interface Candle {
  readonly openMs: number;
  readonly closeMs: number;
  readonly open: Decimal;
  readonly high: Decimal;
  readonly low: Decimal;
  readonly close: Decimal;
  readonly volume: Decimal;
  readonly volumeQuote: Decimal;
  readonly trades: number;
  readonly partial: boolean;
}

export function readCandle(f: Fields): Candle {
  return {
    openMs: f.integer("open_ms"),
    closeMs: f.integer("close_ms"),
    open: f.decimal("open"),
    high: f.decimal("high"),
    low: f.decimal("low"),
    close: f.decimal("close"),
    volume: f.decimal("volume"),
    volumeQuote: f.decimal("volume_quote"),
    trades: f.integer("trades"),
    partial: f.boolean("partial"),
  };
}

/** One settlement. The rate is a fraction for one hour: 0.0000125 is 0.00125%. */
export interface Funding {
  readonly eventMs: number;
  readonly rateHourly: Decimal;
  readonly premium: Decimal | null;
}

export function readFunding(f: Fields): Funding {
  return {
    eventMs: f.integer("event_ms"),
    rateHourly: f.decimal("rate_hourly"),
    premium: f.decimalOrNull("premium"),
  };
}

/** One event found by a rule. Before `knownMs` nobody could know it. */
export interface Event {
  readonly id: string;
  readonly market: string;
  readonly kind: string;
  readonly rule: string;
  readonly state: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly knownMs: number;
  readonly parameters: Readonly<Record<string, string>>;
  /** Each value is a decimal or a word, such as buy in reported_side. Use `Decimal.parse` only on one that you know. */
  readonly metrics: Readonly<Record<string, string>>;
}

export function readEvent(f: Fields): Event {
  return {
    id: f.text("id"),
    market: f.text("market"),
    kind: f.text("kind"),
    rule: f.text("rule"),
    state: f.text("state"),
    startMs: f.integer("start_ms"),
    endMs: f.integer("end_ms"),
    knownMs: f.integer("known_ms"),
    parameters: f.textMap("parameters"),
    metrics: f.textMap("metrics"),
  };
}

/** The catalog. `catalogMs` is the time of the list of the venue. */
export interface MarketList {
  readonly meta: Meta;
  readonly catalogMs: number;
  readonly markets: readonly Market[];
  readonly limits: Limits;
}

/**
 * What Flow recorded of one market: trades, book and contexts.
 *
 * Candles, funding and events say theirs in their own answer.
 */
export interface CoverageReport {
  readonly meta: Meta;
  readonly market: string;
  readonly window: Window;
  readonly datasets: readonly Coverage[];
  readonly limits: Limits;
}

/** One event with its origin. */
export interface EventAnswer {
  readonly meta: Meta;
  readonly event: Event;
  readonly limits: Limits;
}

/**
 * One page of a list. Only a null `nextCursor` is the end: a page can have no rows.
 *
 * `coverage` is of the whole window in every page. Rows inside a gap are real, but there can be
 * more. `market` is null in a list of events. `withheld` is only for events: how many of this page a
 * data quality decision holds back.
 */
export interface Page<T> {
  readonly meta: Meta;
  readonly market: string | null;
  readonly window: Window;
  readonly coverage: Coverage;
  readonly rows: readonly T[];
  readonly nextCursor: string | null;
  readonly withheld: number | null;
  readonly limits: Limits;
}
