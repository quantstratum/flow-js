/** Every stream example of the contract, played by a server on loopback. */
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type Channel,
  FlowClient,
  ProtocolError,
  StreamClosedError,
  type StreamMessage,
} from "../src/index.js";
import { type Peer, streamServer } from "./server.js";
import { fixture, FIXTURES, SECRET } from "./support.js";

interface Frame {
  readonly from?: "client" | "server";
  readonly text?: string;
  readonly close?: number;
  readonly action?: string;
  readonly applied?: number;
}

type Json = Record<string, unknown>;

const CASES = readdirSync(FIXTURES)
  .filter((name) => name.startsWith("stream-"))
  .sort();

/** What the caller must see of a frame of the server. */
function expected({ action, applied, text = "{}" }: Frame): object[] {
  const { from_ms, to_ms, reason } = (action === "mark_gap" ? JSON.parse(text) : {}) as Json;
  switch (action) {
    case "replace":
      return [{ type: "tradesSnapshot", sequence: applied, trades: [{ side: "buy" }] }];
    case "apply":
      return [{ type: "tradesUpdate", sequence: applied, trades: [{ side: "buy" }] }];
    case "mark_gap":
      return [{ type: "gap", fromMs: from_ms, toMs: to_ms, reason }];
    case "fail_request":
      return [{ type: "refused", error: (JSON.parse(text) as { error: Json }).error["code"] }];
    case "reconnect_and_resume":
      return [{ type: "disconnected" }, { type: "resumed" }];
    case "none":
    case "ignore":
    case "resume":
    case "wait_snapshot":
    case "stop":
      return [];
    default:
      throw new Error(`no meaning for the action ${String(action)}`);
  }
}

describe("the stream examples of the contract", () => {
  it("are all there", () => {
    expect(CASES).toHaveLength(13);
  });

  it.each(CASES)("%s", async (name) => {
    const { frames } = fixture(name) as { frames: Frame[] };
    // The client counts its requests from 1 in each connection.
    const script = frames.map(({ text = "", ...frame }) => ({
      ...frame,
      text: text.replace('"id":"21"', '"id":"1"'),
    }));
    const { channel, market } = JSON.parse(script[0]?.text ?? "") as {
      channel: Channel;
      market: string;
    };
    const server = await streamServer();
    const flow = new FlowClient(SECRET, {
      baseUrl: server.baseUrl,
      retry: { baseMs: 0, capMs: 0 },
    });

    const seen: StreamMessage[] = [];
    const run = (async (): Promise<unknown> => {
      try {
        for await (const message of flow.stream([{ channel, market }])) {
          seen.push(message);
          if (message.type === "gap" && message.reason === "end of the test") return "ended";
        }
        return "no stream is left";
      } catch (error) {
        return error;
      }
    })();

    let peer: Peer = await server.peers.take();
    expect(peer.request.url).toBe("/api/v1/stream");
    expect(peer.request.headers.authorization).toBe(`Bearer ${SECRET}`);
    let last: { epoch?: string; applied: number } = { applied: -1 };
    for (const frame of script) {
      if (frame.from === "client") {
        expect(await peer.frames.take()).toEqual(JSON.parse(frame.text));
        continue;
      }
      if (frame.close === undefined) peer.send(frame.text);
      else peer.socket.close(frame.close);
      if (frame.action === "replace") {
        last = { ...(JSON.parse(frame.text) as { epoch: string }), applied: 0 };
      }
      last.applied = frame.applied ?? last.applied;
      if (frame.action === "reconnect_and_resume") {
        peer = await server.peers.take();
        const { epoch, applied: after } = last;
        const stream = `${channel}:${market}`;
        expect(await peer.frames.take()).toEqual({ op: "resume", id: "1", stream, epoch, after });
        peer.send({ type: "resumed", id: "1", stream, epoch, after });
      }
    }

    const { action } = script.at(-1) ?? {};
    if (action === "stop") {
      expect(await run).toBeInstanceOf(StreamClosedError);
      expect(await run).toMatchObject({ code: 4401, retryable: false });
    } else if (action === "fail_request") {
      expect(await run).toBe("no stream is left");
    } else {
      // It is taken only as the next one, so it also proves what was applied before.
      peer.send({
        type: "gap",
        stream: `${channel}:${market}`,
        epoch: last.epoch,
        sequence: last.applied + 1,
        from_ms: 1,
        to_ms: 2,
        reason: "end of the test",
      });
      expect(await run).toBe("ended");
      expect(seen.pop()).toMatchObject({ type: "gap", channel, market });
    }
    expect(server.peers.size).toBe(0);
    expect(peer.frames.size).toBe(0);
    const wanted = script.filter(({ from }) => from !== "client").flatMap(expected);
    expect(
      seen.map((message) =>
        message.type === "refused" ? { ...message, error: message.error.code } : message,
      ),
    ).toMatchObject(wanted);
    const lost = seen.find((message) => message.type === "disconnected");
    if (lost !== undefined) {
      const kind = name === "stream-malformed.json" ? ProtocolError : StreamClosedError;
      expect(lost.error).toBeInstanceOf(kind);
    }
  });
});
