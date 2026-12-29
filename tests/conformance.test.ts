/**
 * Every REST example of the contract, through the public client. CONTRACT names its commit.
 * The stream comes later, so stream-*.json is not read here yet.
 */
import { readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, Decimal, type FlowClient, PagedRead, ProtocolError } from "../src/index.js";
import {
  collect,
  failure,
  fixture,
  FIXTURES,
  mocked,
  type Reply,
  SECRET,
  type Sent,
} from "./support.js";

type Query = Record<string, string | number>;

interface Request {
  readonly method: string;
  readonly path: string;
  readonly query: Query;
  readonly targets?: readonly string[];
}

interface Expected {
  readonly result: "ok" | "error";
  readonly [key: string]: unknown;
}

interface Case {
  readonly request: Request;
  readonly response: Required<Reply>;
  readonly responses: readonly Required<Reply>[];
  readonly expected: Expected;
}

const BASE = "https://flow.test/api/v1";
const names = readdirSync(FIXTURES).sort();
const CASES = names.filter((name) => name.startsWith("rest-"));
const RETRIES = names.filter((name) => name.startsWith("retry-"));

const LISTS = new Set(["trades", "books", "contexts", "candles", "funding", "events"]);

const camel = (name: string): string =>
  name.replace(/_([a-z0-9])/g, (_, next: string) => next.toUpperCase());

function call(flow: FlowClient, { path, query }: Request): PagedRead<unknown> | Promise<unknown> {
  const { market: key, interval, from, to, limit, cursor, kind, delisted, ...rest } = query;
  expect(rest).toEqual({});
  const market = String(key);
  const options = {
    fromMs: from as number | undefined,
    toMs: to as number | undefined,
    limit: limit as number | undefined,
    cursor: cursor as string | undefined,
  };
  if (path.startsWith("/events/")) return flow.event(path.slice("/events/".length));
  switch (path) {
    case "/markets":
      return flow.markets({ delisted: delisted === "true" });
    case "/coverage":
      return flow.coverage(market, options);
    case "/history/trades":
      return flow.trades(market, options);
    case "/history/book":
      return flow.books(market, options);
    case "/history/contexts":
      return flow.contexts(market, options);
    case "/history/candles":
      return flow.candles(market, String(interval), options);
    case "/history/funding":
      return flow.funding(market, options);
    case "/events":
      return flow.events({
        ...options,
        market: key as string | undefined,
        kind: kind as string | undefined,
      });
    default:
      throw new Error(`no operation for ${path}`);
  }
}

const read = (operation: PagedRead<unknown> | Promise<unknown>): Promise<unknown> =>
  operation instanceof PagedRead ? operation.page() : operation;

function at(result: unknown, path: string): unknown {
  let node = result;
  for (const [index, part] of path.split(".").entries()) {
    const fields = node as Record<string, unknown>;
    const name = index === 0 && LISTS.has(part) ? "rows" : camel(part);
    expect(fields).toHaveProperty([name]);
    node = fields[name];
  }
  return node instanceof Decimal ? node.toString() : node;
}

function rowsOf(result: unknown): number {
  const { rows, markets, datasets } = result as Record<string, unknown[] | undefined>;
  return (rows ?? markets ?? datasets ?? expect.fail("this answer has no rows")).length;
}

/** Compares every key, except the ones that the caller compares, and fails on an unknown one. */
function check(outcome: unknown, expected: Expected, others: readonly string[]): void {
  for (const [key, value] of Object.entries(expected)) {
    switch (key) {
      case "result":
        if (value === "ok") expect(at(outcome, "limits.quota_reset_ms")).toBe(1798416000000);
        else expect(outcome instanceof ApiError || outcome instanceof ProtocolError).toBe(true);
        break;
      case "rows":
        expect(rowsOf(outcome)).toBe(value);
        break;
      case "end":
        expect(at(outcome, "next_cursor") === null).toBe(value);
        break;
      case "complete":
        expect(at(outcome, "coverage.complete")).toBe(value);
        break;
      case "gaps":
        expect(at(outcome, "coverage.gaps")).toHaveLength(value as number);
        break;
      case "values":
        for (const [path, wanted] of Object.entries(value as Record<string, unknown>)) {
          expect(at(outcome, path)).toBe(wanted);
        }
        break;
      case "status":
      case "code":
      case "retry_after_ms":
        // A correct status with a wrong body is a ProtocolError, which has none of the three.
        if (outcome instanceof ProtocolError) expect(value).toBe(key === "status" ? 200 : null);
        else expect(at(outcome, key)).toBe(value);
        break;
      case "retryable":
        expect(at(outcome, key)).toBe(value);
        break;
      default:
        expect(others).toContain(key);
    }
  }
}

function checkRequest({ url, init }: Sent, base: string, path: string, query: Query): void {
  const target = new URL(url);
  expect(target.origin + target.pathname).toBe(base + path);
  expect(Object.fromEntries(target.searchParams)).toEqual(
    Object.fromEntries(Object.entries(query).map(([name, value]) => [name, String(value)])),
  );
  expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${SECRET}`);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the examples of the contract", () => {
  it("are all there", () => {
    expect(CASES).toHaveLength(41);
    expect(RETRIES).toHaveLength(2);
  });

  it.each(CASES)("%s", async (name) => {
    const { request, response, expected } = fixture(name) as Case;
    const options = { baseUrl: BASE, retry: { attempts: 1 } };
    const { flow, sent } = mocked([response], options);
    const operation = read(call(flow, request));
    const outcome = await (expected.result === "error" ? failure(operation) : operation);
    check(outcome, expected, ["next_query"]);

    const [first] = sent;
    if (first === undefined) return expect.fail("no request was sent");
    expect(sent).toHaveLength(1);
    expect(first.init.method).toBe(request.method);
    checkRequest(first, BASE, request.path, request.query);
    if (request.targets !== undefined) {
      expect(request.targets.map((target) => BASE + target)).toContain(first.url);
    }

    if ("next_query" in expected) {
      const last = JSON.parse(response.body) as { page: { next: string | null } };
      last.page.next = null;
      const again = mocked([response, { ...response, body: JSON.stringify(last) }], options);
      const pages = await collect(call(again.flow, request) as PagedRead<unknown>);
      expect(pages).toHaveLength(2);
      expect(again.sent).toHaveLength(2);
      const [, second] = again.sent;
      if (second === undefined) return expect.fail("no second request was sent");
      checkRequest(second, BASE, request.path, expected["next_query"] as Query);
    }
  });

  it.each(["one", "none", "absent"])("say the kinds that were not examined: %s", async (listed) => {
    const { response } = fixture("rest-events-kind-not-examined.json") as Case;
    const body = JSON.parse(response.body) as { coverage: { not_examined?: unknown[] } };
    if (listed === "none") body.coverage.not_examined = [];
    if (listed === "absent") delete body.coverage.not_examined;
    const { flow } = mocked([{ ...response, body: JSON.stringify(body) }], { baseUrl: BASE });
    const { coverage } = await flow.events({ market: "SOL", kind: "depth-shock" }).page();
    const one = {
      kind: "depth-shock",
      fromMs: 1798286400000,
      toMs: 1798372800000,
      reason: "not_applied",
    };
    expect(coverage.notExamined).toEqual({ one: [one], none: [], absent: null }[listed]);
  });

  it.each(RETRIES)("%s", async (name) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { request, responses, expected } = fixture(name) as Case;
    const { flow, sent } = mocked(responses, { baseUrl: BASE });
    const state = { ended: false };
    const operation = read(call(flow, request));
    const outcome = (expected.result === "error" ? failure(operation) : operation).finally(() => {
      state.ended = true;
    });
    for (let step = 0; step < 1_000 && !state.ended; step += 1) {
      await vi.advanceTimersByTimeAsync(10);
    }
    check(await outcome, expected, ["attempts", "waits_ms"]);
    expect(sent).toHaveLength(expected["attempts"] as number);
    const waits = sent.slice(1).map(({ atMs }, index) => atMs - (sent[index]?.atMs ?? NaN));
    const least = expected["waits_ms"] as number[];
    expect(waits).toHaveLength(least.length);
    for (const [index, wait] of waits.entries()) {
      expect(wait).toBeGreaterThanOrEqual(least[index] ?? NaN);
    }
    for (const one of sent) checkRequest(one, BASE, request.path, request.query);
  });
});
