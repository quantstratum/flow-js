import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpClient } from "../src/http.js";
import {
  ApiError,
  ApiKey,
  FlowClient,
  type FlowClientOptions,
  ProtocolError,
  StreamClosedError,
  type StreamMessage,
  type Subscription,
  TransportError,
} from "../src/index.js";
import { readStream } from "../src/stream.js";
import { type Peer, type StreamServer, streamServer } from "./server.js";
import { failure, fixture, type Reply, SECRET } from "./support.js";

const TRADES: Subscription = { channel: "trades", market: "ETH" };
const BOOK: Subscription = { channel: "book", market: "xyz:NVDA" };
const BOOK_DATA = {
  book: {
    event_ms: 1,
    received_ms: 2,
    bids: [{ price: "1.50", size: "2", orders: null }],
    asks: [],
  },
};
const NO_WAIT: FlowClientOptions = { retry: { baseMs: 0, capMs: 0 } };
const refusal = (name: string): Reply => (fixture(name) as { response: Reply }).response;

const client = ({ baseUrl }: StreamServer, options = NO_WAIT): FlowClient =>
  new FlowClient(SECRET, { baseUrl, ...options });

function data(type: string, sequence: number, fields: object = {}): Record<string, unknown> {
  const head = { stream: "trades:ETH", epoch: "e1", generated_ms: 1, data: { trades: [] } };
  return { type, sequence, ...head, ...fields };
}

function refused(id: string | null, fields: object): Record<string, unknown> {
  const error = { code: "c", message: "m", retryable: true, retry_after_ms: null, details: {} };
  return { type: "error", id, stream: null, error: { ...error, ...fields } };
}

async function message(stream: AsyncGenerator<StreamMessage>): Promise<StreamMessage> {
  const result = await stream.next();
  if (result.done === true) throw new Error("the stream ended");
  return result.value;
}

/** A stream of trades that has its first snapshot. */
async function live(
  server: StreamServer,
  stream: AsyncGenerator<StreamMessage>,
): Promise<{ peer: Peer }> {
  const first = message(stream);
  const peer = await server.peers.take();
  await peer.frames.take();
  peer.send(data("snapshot", 7));
  expect(await first).toMatchObject({ type: "tradesSnapshot", sequence: 7, trades: [] });
  return { peer };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the arguments of a stream", () => {
  it("are checked before a connection", async () => {
    const server = await streamServer();
    const flow = client(server);
    for (const wrong of [
      [],
      [TRADES, BOOK, TRADES],
      [{ channel: "trades", market: "" }],
      [{ channel: "trades", market: "x".repeat(65) }],
      [{ channel: "events", market: "ETH" } as unknown as Subscription],
    ] satisfies Subscription[][]) {
      expect(() => flow.stream(wrong)).toThrow(RangeError);
    }
    expect(server.peers.size).toBe(0);
  });
});

describe("the opening", () => {
  it("ends with the ApiError of a key that is not valid", async () => {
    const server = await streamServer(refusal("rest-error-unauthorized.json"));
    const error = await failure(message(client(server).stream([TRADES])));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, code: "unauthorized", retryable: false });
    expect(server.peers.size).toBe(0);
  });

  it("is tried again as a read, with the wait that the server asks", async () => {
    const busy = refusal("rest-error-unavailable.json");
    const body = (busy.body ?? "").replace("2500", "80");
    const server = await streamServer({ ...busy, body });
    const start = performance.now();
    await live(server, client(server).stream([TRADES]));
    expect(performance.now() - start).toBeGreaterThanOrEqual(79);
  });

  it("has the attempts and the deadline of a read", async () => {
    const busy: Reply = { status: 503 };
    const server = await streamServer(busy, busy, busy);
    const flow = client(server, { retry: { attempts: 2, baseMs: 0, capMs: 0 } });
    const error = await failure(message(flow.stream([TRADES])));
    expect(error).toMatchObject({ status: 503, code: null, retryable: true });
    expect(server.refusals).toHaveLength(1);

    const slow = await streamServer(refusal("rest-error-unavailable.json"));
    const short = client(slow, { deadlineMs: 1_000 });
    expect(await failure(message(short.stream([TRADES])))).toMatchObject({ retryAfterMs: 2_500 });
  });

  it("does not follow a redirect", async () => {
    const other = await streamServer();
    const Location = `${other.baseUrl.replace("http", "ws")}/stream`;
    const server = await streamServer({ status: 302, headers: { Location } });
    const error = await failure(message(client(server).stream([TRADES])));
    expect(error).toMatchObject({ status: 302, code: null, retryable: false });
    expect(other.peers.size).toBe(0);
  });

  it("ends the stream also later when the server refuses the key", async () => {
    const server = await streamServer();
    const stream = client(server).stream([TRADES]);
    const { peer } = await live(server, stream);
    server.refusals.push({ status: 502 }, refusal("rest-error-forbidden.json"));
    peer.socket.close(1012);
    expect(await message(stream)).toMatchObject({ type: "disconnected", error: { code: 1012 } });
    expect(await message(stream)).toMatchObject({ type: "disconnected", error: { status: 502 } });
    expect(await failure(message(stream))).toMatchObject({ status: 403, code: "forbidden" });
  });
});

describe("a loss", () => {
  it("of a silent connection is found, and a ping is not silence", async () => {
    const server = await streamServer();
    const http = new HttpClient(new ApiKey(SECRET), { ...NO_WAIT, baseUrl: server.baseUrl });
    const stream = readStream(http, [TRADES], undefined, 200);
    const { peer } = await live(server, stream);
    // The time of the caller does not count.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const next = message(stream);
    const start = performance.now();
    for (let count = 0; count < 3; count += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      peer.socket.ping();
    }
    const lost = await next;
    expect(performance.now() - start).toBeGreaterThanOrEqual(450);
    expect(lost).toMatchObject({ type: "disconnected" });
    expect(lost.type === "disconnected" && lost.error).toBeInstanceOf(TransportError);
    const again = message(stream);
    const second = await server.peers.take();
    expect(await second.frames.take()).toMatchObject({ op: "resume", epoch: "e1", after: 7 });
    second.send({ type: "resumed", id: "1", stream: "trades:ETH", epoch: "e1", after: 7 });
    expect(await again).toEqual({ type: "resumed", ...TRADES });
    await stream.return();
  });

  it("asks for a book again and goes on with trades", async () => {
    const server = await streamServer();
    const stream = client(server).stream([TRADES, BOOK]);
    const { peer } = await live(server, stream);
    const subscribe = { op: "subscribe", id: "2", ...BOOK };
    expect(await peer.frames.take()).toEqual(subscribe);
    peer.send(data("snapshot", 0, { stream: "book:xyz:NVDA", data: { book: null } }));
    expect(await message(stream)).toMatchObject({ type: "bookSnapshot", book: null });
    peer.send(data("update", 1, { stream: "book:xyz:NVDA", data: BOOK_DATA }));
    const update = await message(stream);
    expect(update).toMatchObject({ type: "bookUpdate", market: "xyz:NVDA", sequence: 1 });
    expect(update.type === "bookUpdate" && String(update.book?.bids[0]?.price)).toBe("1.50");
    peer.socket.terminate();
    expect(await message(stream)).toMatchObject({ type: "disconnected", error: { code: 1006 } });

    const again = message(stream);
    const second = await server.peers.take();
    expect(await second.frames.take()).toMatchObject({ op: "resume", id: "1", after: 7 });
    expect(await second.frames.take()).toEqual(subscribe);
    // The prints are not kept any more: not shown, and the snapshot replaces them.
    second.send(refused("1", { code: "resume_expired", retryable: false }));
    second.send(data("snapshot", 3, { epoch: "e2" }));
    expect(await again).toMatchObject({ type: "tradesSnapshot", epoch: "e2", sequence: 3 });
    await stream.return();
  });

  it("with 4429 waits what the last error asked, or a minute", async () => {
    for (const asked of [120, null]) {
      const server = await streamServer();
      const stream = client(server).stream([TRADES]);
      const { peer } = await live(server, stream);
      if (asked !== null) peer.send(refused(null, { retry_after_ms: asked }));
      peer.socket.close(4429);
      const lost = await message(stream);
      expect(lost).toMatchObject({ error: { code: 4429 }, retryInMs: asked ?? 60_000 });
      if (asked !== null) {
        const start = performance.now();
        const next = message(stream);
        const second = await server.peers.take();
        expect(performance.now() - start).toBeGreaterThanOrEqual(110);
        second.send({ type: "resumed", id: "1", stream: "trades:ETH", epoch: "e1", after: 7 });
        expect(await next).toMatchObject({ type: "resumed" });
      }
      await stream.return();
    }
  });

  it.each(["at once", "after frames that nobody read yet"])(
    "keeps what the server said before it closed %s, also when a send fails",
    async (moment) => {
      const server = await streamServer();
      const markets = Array.from({ length: 5 }, (_, index) => `M${index}`);
      const stream = client(server).stream(
        markets.map((market) => ({ channel: "trades", market })),
      );
      let next = message(stream);
      const peer = await server.peers.take();
      if (moment !== "at once") {
        for (const market of markets) {
          await peer.frames.take();
          peer.send(data("snapshot", 1, { stream: `trades:${market}` }));
          await next;
          if (market !== markets.at(-1)) next = message(stream);
        }
        // Each one makes the client send a resume, while the rest is still in the system. All of it
        // must fit there: Linux discards what a server that closes did not send yet. With less on
        // macOS the client reads all before it sends.
        const filler = "x".repeat(process.platform === "linux" ? 20_000 : 100_000);
        for (const market of markets) {
          peer.send(data("update", 9, { stream: `trades:${market}`, filler }));
        }
      }
      peer.send(refused(null, { retry_after_ms: 7_777 }));
      peer.socket.close(4429);
      peer.request.socket.destroySoon();
      if (moment !== "at once") {
        await new Promise((resolve) => setTimeout(resolve, 100));
        next = message(stream);
      }
      expect(await next).toMatchObject({ error: { code: 4429 }, retryInMs: 7_777 });
      await stream.return();
    },
  );

  it("waits longer each time until a connection lasts", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const server = await streamServer();
    const stream = client(server, { retry: { baseMs: 10, capMs: 300 } }).stream([TRADES]);
    let { peer } = await live(server, stream);
    peer.socket.terminate();
    let next = message(stream);
    for (const retryInMs of [20, 40, 80]) {
      expect(await next).toMatchObject({ type: "disconnected", retryInMs });
      next = message(stream);
      peer = await server.peers.take();
      if (retryInMs < 80) peer.socket.terminate();
    }
    for (const [lastedMs, retryInMs] of [
      [0, 160],
      [310, 20],
    ] as const) {
      peer.send({ type: "resumed", id: "1", stream: "trades:ETH", epoch: "e1", after: 7 });
      expect(await next).toMatchObject({ type: "resumed" });
      await new Promise((resolve) => setTimeout(resolve, lastedMs));
      peer.socket.terminate();
      expect(await message(stream)).toMatchObject({ type: "disconnected", retryInMs });
      if (lastedMs > 0) break;
      next = message(stream);
      peer = await server.peers.take();
    }
    await stream.return();
  });
});

describe("a refused subscription", () => {
  it("that can be tried again is asked again without a message", async () => {
    const server = await streamServer();
    const stream = client(server).stream([TRADES, BOOK]);
    const { peer } = await live(server, stream);
    await peer.frames.take();
    peer.send(refused("2", { code: "unavailable", retry_after_ms: 60 }));
    peer.send(data("update", 8));
    expect(await message(stream)).toMatchObject({ type: "tradesUpdate", sequence: 8 });
    expect(await peer.frames.take()).toEqual({ op: "subscribe", id: "3", ...BOOK });
    await stream.return();
  });

  it("keeps the wait that the server asked after a loss", async () => {
    const server = await streamServer();
    const stream = client(server).stream([TRADES]);
    const lost = message(stream);
    const peer = await server.peers.take();
    await peer.frames.take();
    const start = performance.now();
    peer.send(refused("1", { code: "unavailable", retry_after_ms: 300 }));
    peer.socket.close(1001);
    expect(await lost).toMatchObject({ type: "disconnected" });
    const next = message(stream);
    const second = await server.peers.take();
    expect(await second.frames.take()).toMatchObject({ op: "subscribe", id: "1" });
    expect(performance.now() - start).toBeGreaterThanOrEqual(290);
    second.send(data("snapshot", 1));
    expect(await next).toMatchObject({ type: "tradesSnapshot" });
    await stream.return();
  });

  it("for ever leaves the others and is not asked again", async () => {
    const server = await streamServer();
    const stream = client(server).stream([TRADES, BOOK]);
    const { peer } = await live(server, stream);
    peer.send(refused("2", { code: "unknown_market", retryable: false }));
    expect(await message(stream)).toMatchObject({
      type: "refused",
      ...BOOK,
      error: { name: "StreamError", code: "unknown_market" },
    });
    peer.socket.close(1001);
    expect(await message(stream)).toMatchObject({ type: "disconnected" });
    const next = message(stream);
    const second = await server.peers.take();
    expect(await second.frames.take()).toMatchObject({ op: "resume", id: "1" });
    second.send({ type: "resumed", id: "1", stream: "trades:ETH", epoch: "e1", after: 7 });
    await next;
    expect(second.frames.size).toBe(0);
    await stream.return();
  });
});

describe("an answer that breaks the contract", () => {
  it.each([
    ["a missing field of the channel", data("snapshot", 1, { data: { book: null } })],
    ["a wrong sequence", data("update", 1.5)],
    ["a heartbeat without its time", { type: "heartbeat" }],
    ["no type", {}],
  ])("ends the stream: %s", async (_, wrong) => {
    const server = await streamServer();
    const stream = client(server).stream([TRADES]);
    const { peer } = await live(server, stream);
    peer.send(wrong);
    expect(await failure(message(stream))).toMatchObject({ name: "ProtocolError" });
    await peer.closed;
    expect(server.peers.size).toBe(0);
  });

  it("ends the stream: a message over the size limit", async () => {
    const server = await streamServer();
    const stream = client(server, { ...NO_WAIT, maxBodyBytes: 1_000 }).stream([TRADES]);
    const { peer } = await live(server, stream);
    peer.send(" ".repeat(1_001));
    const error = await failure(message(stream));
    expect(error).toBeInstanceOf(ProtocolError);
    expect(String(error)).toContain("1000 bytes");
  });

  it("ends the stream: 4400", async () => {
    const server = await streamServer();
    const stream = client(server).stream([TRADES]);
    const { peer } = await live(server, stream);
    peer.socket.close(4400);
    const error = await failure(message(stream));
    expect(error).toBeInstanceOf(StreamClosedError);
    expect(error).toMatchObject({ code: 4400 });
  });
});

describe("a stop", () => {
  it("closes the connection when the caller leaves the loop", async () => {
    const server = await streamServer();
    const stream = client(server).stream([TRADES]);
    const { peer } = await live(server, stream);
    await stream.return();
    await peer.closed;
    expect(await stream.next()).toEqual({ value: undefined, done: true });
  });

  it("by the signal ends a read, a pause of the caller, a wait and an opening", async () => {
    const reason = new Error("enough");
    for (const moment of ["read", "pause", "wait", "opening"]) {
      const server = await streamServer();
      const stop = new AbortController();
      const stream = client(server).stream([TRADES], { signal: stop.signal });
      const start = performance.now();
      if (moment === "opening") {
        server.refusals.push(refusal("rest-error-unavailable.json"));
        const next = failure(message(stream));
        setTimeout(() => {
          stop.abort(reason);
        }, 30);
        expect(await next).toBe(reason);
      } else {
        const { peer } = await live(server, stream);
        if (moment === "wait") {
          peer.socket.close(4429);
          await message(stream);
        }
        if (moment === "pause") {
          stop.abort(reason);
          await peer.closed;
        }
        const next = failure(message(stream));
        setTimeout(() => {
          stop.abort(reason);
        }, 30);
        expect(await next).toBe(reason);
        await peer.closed;
      }
      expect(performance.now() - start).toBeLessThan(2_000);
    }
  });
});

describe("a slow caller", () => {
  it("stops the reading, so that the server sees it", async () => {
    const server = await streamServer();
    const stream = client(server).stream([TRADES]);
    const { peer } = await live(server, stream);
    const filler = "x".repeat(1_000_000);
    for (let sequence = 8; sequence < 48; sequence += 1) {
      peer.send(data("update", sequence, { filler }));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(peer.socket.bufferedAmount).toBeGreaterThan(10_000_000);
    for (let sequence = 8; sequence < 48; sequence += 1) {
      expect(await message(stream)).toMatchObject({ sequence });
    }
    await stream.return();
  });
});

describe("the key", () => {
  it("is in no error and in no form of a stream", async () => {
    const server = await streamServer({ status: 503 });
    const flow = client(server, { retry: { attempts: 1 } });
    const stream = flow.stream([TRADES]);
    const error = await failure(message(stream));
    const down = client({ ...server, baseUrl: "http://127.0.0.1:1" }, { retry: { attempts: 1 } });
    const other = await failure(message(down.stream([TRADES])));
    expect(other).toBeInstanceOf(TransportError);
    expect(String(other)).toContain("ECONNREFUSED");
    for (const value of [stream, error, other]) {
      expect(inspect(value, { showHidden: true, depth: 20 })).not.toContain(SECRET);
      expect(String((value as Error).stack)).not.toContain(SECRET);
    }
  });
});
