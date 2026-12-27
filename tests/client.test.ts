import { describe, expect, it } from "vitest";
import { ProtocolError } from "../src/index.js";
import { collect, failure, fixture, mocked, type Reply } from "./support.js";

const { response: EMPTY } = fixture("rest-trades-empty-page-continues.json") as { response: Reply };

describe("FlowClient", () => {
  it("uses version one by default and keeps the case of a market", async () => {
    const { flow, sent } = mocked([EMPTY]);
    await flow.trades("xyz:NVDA").page();
    expect(sent.map(({ url }) => url)).toEqual([
      "https://flow.quantstratum.com/api/v1/history/trades?market=xyz%3ANVDA",
    ]);
  });

  it("stops the iteration when a cursor repeats", async () => {
    const { flow, sent } = mocked([EMPTY]);
    const error = await failure(collect(flow.trades("ETH")));
    expect(error).toBeInstanceOf(ProtocolError);
    expect(String(error)).toContain("cursor");
    expect(sent).toHaveLength(2);
    await failure(collect(flow.trades("ETH", { cursor: "c2_example" })));
    expect(sent).toHaveLength(3);
  });

  it("does not start again after cursor_expired", async () => {
    const { response } = fixture("rest-error-cursor-expired.json") as { response: Reply };
    const { flow, sent } = mocked([EMPTY, response]);
    expect(await failure(collect(flow.trades("ETH")))).toMatchObject({
      code: "cursor_expired",
    });
    expect(sent).toHaveLength(2);
  });

  it("does not try a wrong field again", async () => {
    const { flow, sent } = mocked([{ status: 200, body: '{"meta": {}}' }]);
    const error = await failure(flow.trades("ETH").page());
    expect(error).toBeInstanceOf(ProtocolError);
    expect(error).toMatchObject({ retryable: false });
    expect(String(error)).toContain("answer.meta.request_id is missing");
    expect(sent).toHaveLength(1);
  });

  it("sends an event id as one segment", async () => {
    const { flow, sent } = mocked([{ status: 200, body: "{}" }]);
    expect(await failure(flow.event("a/b?c"))).toBeInstanceOf(ProtocolError);
    for (const id of ["", ".", "..", "x".repeat(97)]) {
      expect(await failure(flow.event(id))).toBeInstanceOf(RangeError);
    }
    expect(sent.map(({ url }) => new URL(url).pathname)).toEqual(["/api/v1/events/a%2Fb%3Fc"]);
  });

  it("gives the parameters and the metrics of an event as text", async () => {
    const { response } = fixture("rest-events.json") as { response: Reply };
    const { rows, meta } = await mocked([response]).flow.events().page();
    const [event] = rows;
    if (event === undefined) return expect.fail("no event");
    expect(event).toMatchObject({ kind: "large-print", knownMs: 1798372740100 });
    expect(event.parameters).toEqual({ minimum_quote: "250000" });
    expect(event.metrics).toEqual({
      notional_quote: "299910",
      price_quote: "2999.1",
      reported_side: "buy",
    });
    expect(meta.calculation).toBe("events@1");
  });

  it("asks for the removed markets only when told", async () => {
    const { response } = fixture("rest-markets.json") as { response: Reply };
    const { flow, sent } = mocked([response]);
    await flow.markets();
    await flow.markets({ delisted: true });
    expect(sent.map(({ url }) => new URL(url).search)).toEqual(["", "?delisted=true"]);
  });

  it("refuses wrong arguments before a request", async () => {
    const { flow, sent } = mocked([{ status: 200, body: "{}" }]);
    const wrong: [() => unknown, RegExp][] = [
      [() => flow.trades(""), /market/],
      [() => flow.trades("x".repeat(65)), /market/],
      [() => flow.trades(undefined as unknown as string), /market/],
      [() => flow.trades("ETH", { fromMs: 2, toMs: 2 }), /before/],
      [() => flow.trades("ETH", { fromMs: true as unknown as number }), /fromMs/],
      [() => flow.trades("ETH", { fromMs: 1.5 }), /fromMs/],
      [() => flow.trades("ETH", { toMs: -1 }), /toMs/],
      [() => flow.trades("ETH", { toMs: 2 ** 53 }), /toMs/],
      [() => flow.trades("ETH", { limit: 0 }), /limit/],
      [() => flow.trades("ETH", { cursor: "" }), /cursor/],
      [() => flow.candles("ETH", ""), /interval/],
      [() => flow.events({ kind: "" }), /kind/],
    ];
    for (const [read, reason] of wrong) {
      expect(read).toThrow(RangeError);
      expect(read).toThrow(reason);
    }
    expect(await failure(flow.coverage(""))).toBeInstanceOf(RangeError);
    // 64 characters outside the basic plane are 128 units of JavaScript.
    expect(() => flow.trades("\u{1F600}".repeat(64))).not.toThrow();
    expect(sent).toEqual([]);
  });
});
