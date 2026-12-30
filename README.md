[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![Version](https://img.shields.io/github/v/tag/quantstratum/flow-js?label=version)](https://github.com/quantstratum/flow-js/tags)
[![Flow API](https://img.shields.io/badge/flow%20api-v1%20draft%205-purple)](./CONTRACT)
[![TypeScript](https://img.shields.io/badge/node-26%2B-green)](#installation)
[![Stars](https://img.shields.io/github/stars/quantstratum/flow-js.svg)](https://github.com/quantstratum/flow-js/stargazers)
[![Issues](https://img.shields.io/github/issues/quantstratum/flow-js.svg)](https://github.com/quantstratum/flow-js/issues)
[![PRs](https://img.shields.io/github/issues-pr/quantstratum/flow-js.svg)](https://github.com/quantstratum/flow-js/pulls)
[![Flow](https://img.shields.io/badge/live-flow.quantstratum.com-brightgreen)](https://flow.quantstratum.com)

# flow-js

Official TypeScript and JavaScript client library for the data API of [QuantStratum Flow](https://flow.quantstratum.com), the order flow and market microstructure terminal for Hyperliquid.

`flow-js` gives typed, exact and promise based access to what Flow records and computes: **trades**, **order books**, **market contexts**, **candles**, **funding** and **market events** over REST, and **live trades and books** over one WebSocket. Prices, sizes and rates are exact decimals and never a float, and every answer says what is missing.

> **Status: draft.** The data API is built and tested, and it is not open yet: no customer has a key and there is no opening date. The client is ready for that day, and its interface can change until then.

It is read only. There are no orders, wallets, signing or paper trading.

## Service Compatibility

The contract of the service is pinned by its commit in [`CONTRACT`](./CONTRACT). Its 56 examples of REST, of retries and of the stream are in [`tests/fixtures`](./tests/fixtures), and the tests run them all.

| `flow-js` | Flow API | Contract | REST | Stream |
|---|---|---|---|---|
| `0.1.x` | `v1` | Draft 5 | 9 operations | `trades` and `book` |

## Key Features

- **The whole data API**: the nine operations of REST, with lists that follow their cursor to the end, and the live stream with its order, its resume and its new connections.
- **Exact numbers**: `Decimal` has `toString`, `equals`, `compare` and an inexact `toNumber` for a chart. `coefficient` (a `bigint`) and `scale` give the exact parts for arithmetic. The operators of JavaScript throw, so a price cannot turn into a float by accident.
- **Honest about missing data**: `coverage` says which parts of a window Flow does not know. A measure without a value is `null` with its reason in `unavailable`, never a zero.
- **Careful retries**: up to four attempts within one deadline. The service decides if an error can be tried again and how long to wait.
- **A stream that recovers alone**: the client checks the sequence of each message, asks for what it missed and connects again after a loss. It tells you when the data is old, and whether something was lost.
- **Strict reading**: an answer that breaks the contract is an error, never an empty list. A new field or a new value does not break the client.
- **The key stays private**: it travels only in a header over TLS, the client follows no redirect, and neither its text form nor an error shows it.
- **Typed and read only**: every answer is a `readonly` interface, and the messages of the stream are one union that `switch` narrows by `type`.
- **Native iteration**: `page()` reads one page and `for await` every page. An `AbortSignal` stops a read, a wait or a stream.
- **One runtime dependency**: `ws`, since the WebSocket of Node.js does not give the HTTP answer of a refused opening. REST uses the `fetch` of Node.js.

## Architecture

```mermaid
flowchart LR
    App["Your Node.js service"] --> Client["FlowClient"]
    Client --> Rest["Reads and lists by page\n(retries, deadline, limits)"]
    Client --> Stream["Live stream\n(order, resume, new connections)"]
    Rest -->|"HTTPS GET /api/v1/*"| Flow["flow.quantstratum.com"]
    Stream -->|"WSS /api/v1/stream"| Flow
```

## Modules

| File | What it has |
|---|---|
| `src/index.ts` | Every public name. Import from `@quantstratum/flow` |
| `src/client.ts` | `FlowClient`, `PagedRead`, `BASE_URL` and the options of each read |
| `src/http.ts` | `ApiKey`, `RetryPolicy`, retries, deadline and limits of a body |
| `src/stream.ts` | The messages of the stream, order, resume and new connections |
| `src/socket.ts` | One WebSocket connection (internal) |
| `src/models.ts` | `Page`, `Trade`, `Book`, `Candle` and the other answers |
| `src/decimal.ts` | `Decimal` |
| `src/errors.ts` | `FlowError` and its subclasses, `Limits` |

## Endpoints & API Key

| Protocol | Address | Format | Key |
|---|---|---|---|
| **REST** | `https://flow.quantstratum.com/api/v1` | HTTPS, JSON, gzip | `Authorization: Bearer qsk_…` |
| **Stream** | `wss://flow.quantstratum.com/api/v1/stream` | WSS, one JSON object in each text frame | The same header in the opening |

A key is only for servers: a page in a browser cannot keep it secret. The examples read it from the environment variable `FLOW_API_KEY`. Do not write it in the code. Its permissions are `history:read`, `aggregates:read`, `events:read` and `ws:stream`, which opens the stream.

## Units & Data Model

| Concept | Form | Meaning |
|---|---|---|
| **Price, size, amount, rate** | Exact decimal, at most 38 digits | A rate is a fraction: `0.0000125` is 0.00125% |
| **Time** | Integer of UTC milliseconds | Its name ends in `Ms` |
| **Window** | `[from, to)` | The start is in it and the end is not |
| **Market** | Text with its case | `ETH`, `xyz:NVDA`, `spot:HYPE-USDC` |
| **Side** | Text of the venue | It does not say who took liquidity |
| **No value** | `null` | The service does not know it. A zero was observed |

What the main types have:

| Type | Fields |
|---|---|
| `Trade` | `eventMs`, `receivedMs`, `tradeId`, `side`, `price`, `size` |
| `Book` | `eventMs`, `receivedMs`, `bids`, `asks` |
| `Level` | `price`, `size`, `orders` |
| `Context` | `receivedMs`, `mark`, `oracle`, `openInterest`, `fundingHourly`, `volume24h`, `unavailable` |
| `Candle` | `openMs`, `closeMs`, `open`, `high`, `low`, `close`, `volume`, `volumeQuote`, `trades`, `partial` |
| `Funding` | `eventMs`, `rateHourly`, `premium` |
| `Event` | `id`, `market`, `kind`, `rule`, `state`, `startMs`, `endMs`, `knownMs`, `parameters`, `metrics` |
| `Market` | `market`, `kind`, `dex`, `base`, `quote`, `sizeDecimals`, `delisted` |
| `Page` | `meta`, `market`, `window`, `coverage`, `rows`, `nextCursor`, `withheld`, `limits` |
| `Coverage` | `dataset`, `complete`, `throughMs`, `gaps`, `notExamined` |
| `Unexamined` | `kind`, `fromMs`, `toMs`, `reason` |
| `Limits` | `rateLimit`, `rateRemaining`, `rateResetS`, `quotaLimit`, `quotaRemaining`, `quotaResetMs` |

`trade_id` alone is not unique in a market: compare it together with the time of the venue.

## Installation

It needs Node.js 26 or later, ES modules. The package is not in a public registry yet: install it from its tag.

```sh
npm install github:quantstratum/flow-js#v0.2.0
```

npm builds the package from its source during the installation.
## Operations

| Operation | Endpoint | What it reads | Permission |
|---|---|---|---|
| `markets({ delisted })` | `GET /markets` | Every market of the catalog | `history:read` |
| `coverage(market)` | `GET /coverage` | What Flow recorded of a market: trades, book and contexts | `history:read` |
| `trades(market)` | `GET /history/trades` | Recorded prints | `history:read` |
| `books(market)` | `GET /history/book` | Recorded books of up to 20 levels a side | `history:read` |
| `contexts(market)` | `GET /history/contexts` | Mark, oracle, open interest, funding and volume as they were | `history:read` |
| `candles(market, interval)` | `GET /history/candles` | Candles of 1m, 5m, 15m, 1h, 4h or 1d | `aggregates:read` |
| `funding(market)` | `GET /history/funding` | Settled funding of a perpetual | `history:read` |
| `events({ market, kind })` | `GET /events` | Market events, from the newest to the oldest | `events:read` |
| `event(eventId)` | `GET /events/{id}` | One event at any age | `events:read` |

A list has `page()` for one page and `for await` for every page. Lists take `fromMs`, `toMs`, `limit`, `cursor` and `signal`.

### Windows

Without a start or an end the service uses its default, and `window` in the answer says which one.

| Data | Default | Longest window | How far back | Ordered by |
|---|---|---|---|---|
| Trades | 15 min | 1 h | 24 h | `receivedMs` |
| Books | 1 min | 15 min | 24 h | `receivedMs` |
| Contexts | 24 h | 24 h | 6 days | `receivedMs` |
| Candles | 240 candles | 1,500 candles and 91 days | The recording | `openMs` |
| Funding | 7 days | 30 days | 30 days | `eventMs` |
| Events | 24 h | 24 h | 24 h | `knownMs` |
| Coverage | 24 h | 6 days | 6 days | `receivedMs` |

Divide a longer period into windows: the end of one is the start of the next. The service rounds a window of candles out to whole candles.

### Pages and Missing Data

* Only a `nextCursor` of `null` is the end of a list. A page can have no rows and still have a next one.
* No rows and `coverage.complete`: nothing happened. No rows and a gap: Flow does not know.
* Flow does not look for every kind of event in every market. In the events of one market, `coverage.notExamined` has the kinds that it did not look for, each with its part of the window and a reason, also when `complete` is true. An empty list means that it looked for all of them. Without a market it is `null`, and the answer does not say.
* Rows inside a gap are real, but there can be more. Never fill a gap with zeros or with the last value.
* A cursor lasts one hour, and a list lasts six. After `cursor_expired` the client does not start again alone: ask again from the time of the last row that you kept, and leave out the rows that you have. Events go from the newest to the oldest, so for them move the end of the window.

## Quick Start

Each example takes the key from `FLOW_API_KEY` or gets a client that is already made.

### 1. Recorded Trades

```ts
import { type Coverage, FlowClient } from "@quantstratum/flow";

const flow = new FlowClient(process.env["FLOW_API_KEY"] ?? "");

const first = await flow.trades("ETH", { limit: 100 }).page(); // one page of the default window
console.log(first.rows.length, "rows, quota left:", first.limits.quotaRemaining);

let coverage: Coverage | undefined;
// Every page of the last hour.
for await (const page of flow.trades("ETH", { fromMs: Date.now() - 3_600_000 })) {
  for (const trade of page.rows) {
    console.log(trade.receivedMs, trade.side, String(trade.price), String(trade.size));
  }
  coverage = page.coverage; // each page has the one of the whole window
}
for (const gap of coverage?.gaps ?? []) {
  console.log("MISSING DATA", gap.fromMs, gap.toMs, gap.reason);
}
```

### 2. Catalog, Coverage, Candles, Funding, Contexts and Events

```ts
import { FlowClient } from "@quantstratum/flow";

const flow = new FlowClient(process.env["FLOW_API_KEY"] ?? "");

const catalog = await flow.markets();
console.log(catalog.markets.length, "markets");

const report = await flow.coverage("ETH");
for (const { dataset, complete, gaps } of report.datasets) {
  console.log(dataset, complete ? "complete" : gaps);
}

const candles = await flow.candles("ETH", "1h").page();
for (const candle of candles.rows) {
  console.log(candle.openMs, String(candle.open), String(candle.close), candle.partial);
}

const funding = await flow.funding("ETH").page();
for (const settlement of funding.rows) {
  console.log(settlement.eventMs, String(settlement.rateHourly));
}

const contexts = await flow.contexts("ETH").page();
for (const sample of contexts.rows) {
  if (sample.openInterest === null) {
    console.log("no open interest:", sample.unavailable["open_interest"]);
  }
}

for await (const page of flow.events({ market: "ETH" })) {
  for (const event of page.rows) console.log(event.knownMs, event.kind, event.metrics);
}
```

### 3. Live Trades and Books

```ts
import { FlowClient, type Trade } from "@quantstratum/flow";

const flow = new FlowClient(process.env["FLOW_API_KEY"] ?? "");
const subscriptions = [
  { channel: "trades", market: "ETH" },
  { channel: "book", market: "ETH" },
] as const;

let last: Trade[] = [];
for await (const message of flow.stream(subscriptions)) {
  switch (message.type) {
    case "tradesSnapshot": // replaces what you had, and can be empty
      last = [...message.trades];
      break;
    case "tradesUpdate": // new prints
      last.push(...message.trades);
      break;
    case "bookSnapshot":
    case "bookUpdate": // a whole book, or null when there is no present one
      console.log("best bid:", String(message.book?.bids[0]?.price), "prints:", last.length);
      break;
    case "gap":
      console.log("MISSING DATA from", message.fromMs, "to", message.toMs ?? "now");
      break;
    case "disconnected":
      console.log("NOT LIVE:", message.error.message, "Next try in ms:", message.retryInMs);
      break;
    case "resumed":
      console.log(message.channel, message.market, "live again, and nothing was lost");
      break;
    case "refused":
      console.log(message.market, "refused:", message.error.code);
  }
}
```

### 4. Settings and Errors

```ts
import { ApiError, FlowClient, FlowError } from "@quantstratum/flow";

const flow = new FlowClient(process.env["FLOW_API_KEY"] ?? "", {
  deadlineMs: 20_000,
  retry: { attempts: 2 },
});

try {
  await flow.trades("ETH", { signal: AbortSignal.timeout(10_000) }).page();
} catch (error) {
  if (error instanceof ApiError) {
    console.error(error.status, error.code, error.retryAfterMs, error.requestId);
  } else if (error instanceof FlowError) {
    console.error(error.name, error.message); // transport, deadline or a broken contract
  } else {
    throw error; // such as the reason of the signal
  }
}
```

Two complete programs are in [`examples`](./examples): one reads the last hour of trades and the other follows a market live.

```sh
export FLOW_API_KEY=...
make build
node examples/history.ts
node examples/live.ts
```

## Live Stream

| Message | What it means |
|---|---|
| `tradesSnapshot` | The last prints. They replace all that you had, and there can be none |
| `tradesUpdate` | New prints. None is left out |
| `bookSnapshot` | The present book, or `null` when there is none |
| `bookUpdate` | The whole book after a change. It replaces the one that you had. Some in between can be left out |
| `gap` | A time that Flow did not see. While it lasts its `toMs` is `null`. Another one with the same `fromMs` has the end |
| `disconnected` | The connection is lost, and the client tries again after `retryInMs`. What you have can be old |
| `resumed` | After a loss, this subscription goes on and nothing was lost |
| `refused` | The service does not take this subscription. The others go on |

* After a loss, each subscription gives `resumed` or a new snapshot. With a snapshot, prints in between can be missing: read the recorded trades later.
* The first opening has the attempts and the deadline of a read. After it, the client connects again for as long as you read.
* A key that is not valid any more ends the stream with `ApiError` or `StreamClosedError`. When every subscription is refused, the stream ends.
* The waits grow while the connections are short, since each opening counts in the quota. They start again from the shortest one after a connection that gave data for 30 seconds, the longest wait of the retry setting.
* Without any frame for 45 seconds the connection is lost. The client answers the pings itself.
* Read without long pauses. The service closes the connection of a slow reader, and then the client resumes.
* The list of subscriptions is fixed. For other markets open another stream. The service allows 20 streams in a connection and 3 connections in an account, and these limits can change.
* Leave the loop or abort the `signal` to stop. The signal also stops a wait for the next message.

## Errors, Retries & Limits

| Error | When |
|---|---|
| `ApiError` | The service refused the request or failed. It has `status`, `code`, `message`, `retryable`, `retryAfterMs`, `details`, `requestId`, `limits` |
| `ProtocolError` | A correct status with an answer that does not follow the contract |
| `TransportError` | The request got no complete answer |
| `DeadlineExceededError` | The total time of the read ran out, retries included |
| `StreamClosedError` | The service closed the stream for good. 4401 is a key that is not valid any more |
| `RangeError` | A wrong argument |
| `StreamError` | Why a subscription was refused, inside `refused` |

Every failure of the package is a `FlowError` with `retryable`. A wrong argument is a `RangeError`, and nothing is sent. A read that a signal stops rejects with the reason of the signal.

| Code | HTTP | Tried again |
|---|---|---|
| `bad_request`, `cursor_invalid` | 400 | No |
| `unauthorized` | 401 | No |
| `forbidden` | 403 | No |
| `unknown_market`, `not_recorded`, `not_found` | 404 | No |
| `withheld` | 409 | No |
| `delisted_market`, `cursor_expired` | 410 | No |
| `window_too_large` | 413 | No |
| `not_ready` | 425 | Yes |
| `rate_limited` | 429 | Yes |
| `quota_exceeded` | 429 | No, until the next UTC day |
| `internal`, `unavailable`, `timeout` | 500, 503, 504 | Yes |

The wait is the one that the service asks for. Without one, it is a random wait that grows. The figures of a key come in `limits` with each answer: read them there and do not write them in your code.

### Settings

| Setting | Default | What it does |
|---|---|---|
| `baseUrl` | `BASE_URL` | Another address, for tests. It must use https, except on this machine |
| `deadlineMs` | `60_000` | Total time of one read, with its retries and waits |
| `retry` | `{ attempts: 4, baseMs: 500, capMs: 30_000 }` | Attempts in total and the bounds of the random wait |
| `maxBodyBytes` | 32 MiB | Largest body after decompression, or message of a stream |
| `fetch` | the one of Node.js | Another `fetch`, for tests. It receives the key |

They are the second argument: `new FlowClient(key, { ... })`. Each page of a list has its own deadline. With `NODE_USE_ENV_PROXY=1`, Node.js also sends plain http to the proxy, and the key with it: for a service on your own machine set `NO_PROXY=localhost,127.0.0.1`.

## Repository Layout

```text
flow-js/
├── src/
│   ├── index.ts          # Public names
│   ├── client.ts         # FlowClient and the lists by page
│   ├── http.ts           # Key, retries, deadline and limits
│   ├── stream.ts         # Live stream: order, resume and new connections
│   ├── socket.ts         # One WebSocket connection
│   ├── models.ts         # Answers of the service
│   ├── decimal.ts        # Exact decimal
│   ├── errors.ts         # FlowError and its subclasses
│   └── decode.ts         # Strict reading of JSON
├── examples/             # history.ts and live.ts
├── tests/                # Tests, and the fixtures of the contract
├── CONTRACT              # Commit of the contract
├── LICENSE
├── Makefile
└── package.json
```

## Building & Verification

```sh
make pre-push
```

`make pre-push` runs every check:

1. `fmt-check`: `prettier --check`
2. `build`: `tsc` to `dist`
3. `lint`: `eslint --max-warnings 0`
4. `typecheck`: `tsc --noEmit`, with the examples
5. `test`: `vitest run`, with every fixture of the contract

It needs only Node.js: `npm ci` runs first.

## Other Languages

- [flow-py](https://github.com/quantstratum/flow-py): Python
- [flow-go](https://github.com/quantstratum/flow-go): Go
- [flow-rs](https://github.com/quantstratum/flow-rs): Rust
- [flow-cpp](https://github.com/quantstratum/flow-cpp): C++

## License

MIT; see [LICENSE](./LICENSE). It covers this client. The Flow service is proprietary software of QuantStratum.

## Contact Information

- **Author:** Joaquín Béjar García
- **Email:** joaquin.bejar@quantstratum.com
- **Telegram:** `@joaquin_bejar`
- **Repository:** <https://github.com/quantstratum/flow-js>
- **Service:** <https://flow.quantstratum.com>
- **Web:** <https://quantstratum.com>
