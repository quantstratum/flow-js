# flow-js

Read only TypeScript and JavaScript client for the QuantStratum Flow data API, version 1.

**Draft.** The service is not open and no customer has a key yet. This client follows the contract of Flow at the
commit in `CONTRACT` and passes its examples of REST and of the stream, copied to `tests/fixtures`.

```ts
import { FlowClient } from "@quantstratum/flow";

const flow = new FlowClient(process.env.FLOW_API_KEY ?? "");

const first = await flow.trades("ETH", { limit: 100 }).page(); // one page
console.log(first.rows.length, first.limits.quotaRemaining);

for await (const page of flow.trades("ETH")) {                 // every page
  for (const trade of page.rows) {
    console.log(trade.receivedMs, `${trade.price} ${trade.size}`);
  }
  if (!page.coverage.complete) console.log("not known:", page.coverage.gaps);
}
```

* Operations: `markets`, `coverage`, `trades`, `books`, `contexts`, `candles`, `funding`, `events`, `event`.
* Prices, sizes and rates are `Decimal`, never a float. It has `toString`, `equals`, `compare` and an inexact
  `toNumber`. The operators of JavaScript throw. `coefficient` and `scale` give the exact parts for arithmetic.
* Times are UTC milliseconds and windows are `[fromMs, toMs)`.
* No rows and `coverage.complete` is a quiet market. No rows and a gap means that Flow does not know.
* A measure that is `null` has its reason in `unavailable`. A zero was observed.
* After `cursor_expired` the client does not start again alone: see "Pages" in the README of the contract.
* `ApiError` has `code`, `retryable`, `retryAfterMs` and `details`. `ProtocolError` is an answer that breaks the contract.
* Reads that can be tried again are tried up to four times within `deadlineMs`. Each page has its own deadline.
* An `AbortSignal` in the option `signal` stops a read, which then rejects with the reason of the signal.
* The key is only for servers. It travels in a header, and the client does not follow redirects.

## Stream

```ts
const subscriptions = [
  { channel: "trades", market: "ETH" },
  { channel: "book", market: "ETH" },
] as const;

for await (const message of flow.stream(subscriptions)) {
  switch (message.type) {
    case "tradesSnapshot":                             // replaces what you had, and can be empty
    case "tradesUpdate":                               // new prints
      console.log(message.type, message.trades.length);
      break;
    case "bookSnapshot":
    case "bookUpdate":                                 // a whole book, or null when there is none
      console.log(String(message.book?.bids[0]?.price));
      break;
    case "disconnected":
      console.log("old data for now, next try in", message.retryInMs);
      break;
    default:                                           // gap, resumed, refused
      console.log(message);
  }
}
```

* The client keeps the order, asks for what it missed and connects again alone. After `disconnected`, each stream gives
  `resumed` (nothing was lost) or a new snapshot (prints in between can be missing: ask `trades` later).
* `gap` is a time that Flow did not see. While it lasts its `toMs` is `null`; another one with the same `fromMs` ends it.
* `refused` ends one stream and the others go on. A key that is not valid ends all with `ApiError` or `StreamClosedError`.
* Leave the loop or abort the `signal` to stop. The signal also stops a wait for the next message.
* Read without long pauses. The service closes the connection of a slow reader, and then the client resumes.

It needs Node.js 26 or later. Its only runtime dependency is `ws`, since the WebSocket of Node.js does not give the
HTTP answer of a refused opening. There are no orders, wallets, signing or paper trading. Publication and licence
are not decided.

Run `make pre-push` for every check.
