import { createServer, type RequestListener, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { inspect } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  ApiKey,
  DeadlineExceededError,
  FlowClient,
  type FlowClientOptions,
  ProtocolError,
  TransportError,
} from "../src/index.js";
import { failure, fixture, mocked, type Reply, SECRET } from "./support.js";

const { response: OK } = fixture("rest-markets.json") as { response: Reply & { body: string } };
const FAST: FlowClientOptions = { retry: { attempts: 3, baseMs: 0, capMs: 0 } };

const servers: Server[] = [];

async function serve(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

function errorBody(fields: Record<string, unknown>): string {
  const error = { code: "c", message: "m", retryable: true, retry_after_ms: null, details: {} };
  return JSON.stringify({ request_id: "r", error: { ...error, ...fields } });
}

describe("the key", () => {
  it("goes only in the header", async () => {
    const seen: (string | undefined)[] = [];
    const baseUrl = await serve((request, response) => {
      seen.push(request.url, request.headers.authorization);
      response.end(OK.body);
    });
    await new FlowClient(SECRET, { baseUrl }).markets();
    expect(seen).toEqual(["/markets", `Bearer ${SECRET}`]);
  });

  it("is in no error and in no form of an object", async () => {
    const leak = new TypeError(`failed with ${SECRET}`, { cause: new Error(SECRET) });
    const { flow } = mocked([leak], FAST);
    const key = new ApiKey(SECRET);
    const error = await failure(flow.markets());
    expect(error).toBeInstanceOf(TransportError);
    for (const value of [error, flow, flow.trades("ETH"), key, { key }]) {
      const shown = inspect(value, { showHidden: true, depth: 20 });
      expect(shown + String(value) + JSON.stringify(value)).not.toContain(SECRET);
    }
    expect(String(key)).toBe("ApiKey(redacted)");
  });

  it.each(["", "secret\r\nX: y", "secret key", "secret\u00e9", "secret\n"])(
    "is refused without showing it: %j",
    (text) => {
      expect(() => new FlowClient(text)).toThrow("the key must be visible ASCII without spaces");
    },
  );
});

describe("the base address", () => {
  it.each([
    ...["http://flow.test", "ftp://flow.test", "https://a:b@flow.test", "https://flow.test?k=1"],
    ...["https://flow.test#x", "http://localhost.flow.test", "no address"],
  ])("is refused: %s", (baseUrl) => {
    expect(() => new FlowClient(SECRET, { baseUrl })).toThrow(/base address/);
  });

  it.each(["http://localhost:1", "http://127.0.0.1:1", "http://[::1]:1/v1/", "https://flow.test"])(
    "is taken: %s",
    (baseUrl) => {
      expect(() => new FlowClient(SECRET, { baseUrl })).not.toThrow();
    },
  );
});

describe("wrong options", () => {
  it.each<FlowClientOptions>([
    { deadlineMs: 0 },
    { deadlineMs: NaN },
    { deadlineMs: 2 ** 31 },
    { maxBodyBytes: 0 },
    { retry: { attempts: 0 } },
    { retry: { attempts: 1.5 } },
    { retry: { baseMs: -1 } },
    { retry: { capMs: NaN } },
  ])("are refused: %o", (options) => {
    expect(() => new FlowClient(SECRET, options)).toThrow(RangeError);
  });
});

describe("retries", () => {
  it.each([429, 502, 503, 504])("try %i again", async (status) => {
    const { flow, sent } = mocked([{ status }, OK], FAST);
    expect((await flow.markets()).markets).toHaveLength(3);
    expect(sent).toHaveLength(2);
  });

  it.each([204, 302, 400, 401, 403, 404, 410, 413, 500])("end at once with %i", async (status) => {
    const { flow, sent } = mocked([{ status, body: "why", headers: { Location: "/x" } }], FAST);
    const error = await failure(flow.markets());
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, code: null, retryable: false });
    expect(sent).toHaveLength(1);
  });

  it("are four attempts by default and bounded by the policy", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const down = new TypeError("fetch failed");
    for (const [retry, attempts] of [
      [{ baseMs: 0 }, 4],
      [{ baseMs: 0, attempts: 2 }, 2],
    ] as const) {
      const { flow, sent } = mocked([down], { retry });
      expect(await failure(flow.markets())).toBeInstanceOf(TransportError);
      expect(sent).toHaveLength(attempts);
    }
  });

  it("wait a random time that grows up to the cap", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      for (const [chance, waits] of [
        [0, [500, 500, 500]],
        [1, [1_000, 2_000, 3_000]],
      ] as const) {
        vi.spyOn(Math, "random").mockReturnValue(chance);
        const { flow, sent } = mocked([{ status: 503 }], { retry: { capMs: 3_000 } });
        const error = failure(flow.markets());
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await error).toBeInstanceOf(ApiError);
        const found = sent.slice(1).map(({ atMs }, index) => atMs - (sent[index]?.atMs ?? NaN));
        expect(found.map(Math.round)).toEqual(waits);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["3600", "Fri, 31 Dec 2100 00:00:00 GMT", "Fri Dec 31 00:00:00 2100"])(
    "give the reason at once when Retry-After is past the deadline: %s",
    async (wait) => {
      const { flow, sent } = mocked([{ status: 429, headers: { "Retry-After": wait } }]);
      const error = await failure(flow.markets());
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).retryAfterMs).toBeGreaterThanOrEqual(3_600_000);
      expect(sent).toHaveLength(1);
    },
  );

  it.each(["1.5", "-1", "soon", ""])("ignore a wrong Retry-After: %j", async (wait) => {
    const { flow } = mocked([{ status: 429, headers: { "Retry-After": wait } }], FAST);
    expect(await failure(flow.markets())).toMatchObject({ retryAfterMs: null });
  });

  it("respect Retry-After", async () => {
    const { flow, sent } = mocked([{ status: 503, headers: { "Retry-After": "1" } }, OK], FAST);
    await flow.markets();
    expect((sent[1]?.atMs ?? 0) - (sent[0]?.atMs ?? 0)).toBeGreaterThanOrEqual(990);
  });

  it("prefer the delay of the body to the header", async () => {
    const headers = { "Retry-After": "3600" };
    const { flow, sent } = mocked(
      [{ status: 429, headers, body: errorBody({ retry_after_ms: 1 }) }, OK],
      FAST,
    );
    await flow.markets();
    expect(sent).toHaveLength(2);
  });

  it("do not happen when the body says so", async () => {
    const body = errorBody({ retryable: false, details: { reset_ms: 5 } });
    const { flow, sent } = mocked([{ status: 429, body }], FAST);
    expect(await failure(flow.markets())).toMatchObject({
      code: "c",
      message: "m",
      requestId: "r",
      details: { reset_ms: 5 },
    });
    expect(sent).toHaveLength(1);
  });

  it("happen for a cut answer and not for a large one", async () => {
    for (const [body, attempts] of [
      ["<html>", 3],
      [" ".repeat(1_001), 1],
    ] as const) {
      const { flow, sent } = mocked([{ status: 200, body }], { ...FAST, maxBodyBytes: 1_000 });
      expect(await failure(flow.markets())).toBeInstanceOf(ProtocolError);
      expect(sent).toHaveLength(attempts);
    }
  });
});

describe("the limits", () => {
  it("are null when a header is absent or not valid", async () => {
    const headers = {
      "X-RateLimit-Limit": "5",
      "X-RateLimit-Remaining": "-1",
      "X-RateLimit-Reset": "1.5",
      "X-Quota-Limit": "99999999999999999999",
      "X-Quota-Remaining": "",
    };
    const limits = {
      rateLimit: 5,
      rateRemaining: null,
      rateResetS: null,
      quotaLimit: null,
      quotaRemaining: null,
      quotaResetMs: null,
    };
    const { flow } = mocked([
      { ...OK, headers },
      { status: 400, headers },
    ]);
    expect((await flow.markets()).limits).toEqual(limits);
    expect(await failure(flow.markets())).toMatchObject({ limits });
  });
});

describe("over a real connection", () => {
  it("a redirect is an ApiError and is not followed", async () => {
    let reached = 0;
    const elsewhere = await serve((_, response) => {
      reached += 1;
      response.end(OK.body);
    });
    const baseUrl = await serve((_, response) => {
      response.writeHead(302, { Location: elsewhere }).end();
    });
    const error = await failure(new FlowClient(SECRET, { baseUrl, ...FAST }).markets());
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 302, code: null, retryable: false });
    expect(reached).toBe(0);
  });

  it("the size limit counts after decompression", async () => {
    const baseUrl = await serve((_, response) => {
      response.writeHead(200, { "Content-Encoding": "gzip" }).end(gzipSync(OK.body));
    });
    const size = Buffer.byteLength(OK.body);
    const read = (maxBodyBytes: number): Promise<unknown> =>
      new FlowClient(SECRET, { baseUrl, maxBodyBytes, ...FAST }).markets();
    await expect(read(size)).resolves.toBeDefined();
    expect(gzipSync(OK.body).length).toBeLessThan(size - 1);
    const error = await failure(read(size - 1));
    expect(error).toBeInstanceOf(ProtocolError);
    expect(error).toMatchObject({ retryable: false });
  });

  it("a broken content encoding is not tried again", async () => {
    let calls = 0;
    const baseUrl = await serve((_, response) => {
      calls += 1;
      response.writeHead(200, { "Content-Encoding": "gzip" }).end("this is not gzip");
    });
    const error = await failure(new FlowClient(SECRET, { baseUrl, ...FAST }).markets());
    expect(error).toBeInstanceOf(ProtocolError);
    expect(error).toMatchObject({ retryable: false });
    expect(calls).toBe(1);
  });

  it("a connection that ends early is tried again", async () => {
    let calls = 0;
    const baseUrl = await serve((_, response) => {
      calls += 1;
      if (calls > 1) return response.end(OK.body);
      response.writeHead(200, { "Content-Length": "100" });
      response.write("{", () => response.destroy());
      return undefined;
    });
    await new FlowClient(SECRET, { baseUrl, ...FAST }).markets();
    expect(calls).toBe(2);
  });

  it.each(["before the headers", "inside the body"])(
    "the deadline and a cancellation stop a read %s",
    async (moment) => {
      let started = (): void => undefined;
      const baseUrl = await serve((_, response) => {
        if (moment === "inside the body") response.write("{");
        setTimeout(started, 20);
      });
      const short = new FlowClient(SECRET, { baseUrl, deadlineMs: 100 });
      expect(await failure(short.markets())).toBeInstanceOf(DeadlineExceededError);

      const stop = new AbortController();
      const reason = new Error("enough");
      started = () => {
        stop.abort(reason);
      };
      const flow = new FlowClient(SECRET, { baseUrl });
      expect(await failure(flow.trades("ETH", { signal: stop.signal }).page())).toBe(reason);
    },
  );
});

describe("a cancellation", () => {
  it("stops a wait at once", async () => {
    const { flow, sent } = mocked([{ status: 503, headers: { "Retry-After": "30" } }]);
    const start = performance.now();
    const error = await failure(flow.markets({ signal: AbortSignal.timeout(20) }));
    expect(error).toMatchObject({ name: "TimeoutError" });
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(sent).toHaveLength(1);
  });

  it("before the read sends nothing", async () => {
    const { flow, sent } = mocked([OK]);
    const error = await failure(flow.markets({ signal: AbortSignal.abort() }));
    expect(error).toMatchObject({ name: "AbortError" });
    expect(sent).toEqual([]);
  });
});
