# flow-js

Read only TypeScript and JavaScript client for the QuantStratum Flow data API, version 1.

**Draft.** The service is not open and no key exists yet. This client follows the REST contract of Flow at
the commit in `CONTRACT` and passes its 41 REST examples, copied to `tests/fixtures`. The stream comes later.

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

It needs Node.js 26 or later and has no runtime dependencies. There are no orders, wallets, signing or paper
trading. Publication and licence are not decided.

Run `make pre-push` for every check.
