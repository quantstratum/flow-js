import { readFileSync } from "node:fs";
import { FlowClient, type FlowClientOptions } from "../src/index.js";

export const SECRET = "qsk_example_not_a_real_key";
export const FIXTURES = new URL("fixtures/", import.meta.url);

export interface Reply {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

export interface Sent {
  readonly url: string;
  readonly init: RequestInit;
  readonly atMs: number;
}

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8"));
}

/** A client whose requests get these replies in order. The last one repeats. */
export function mocked(
  replies: readonly (Reply | Error)[],
  options: FlowClientOptions = {},
): { flow: FlowClient; sent: Sent[] } {
  const sent: Sent[] = [];
  const flow = new FlowClient(SECRET, {
    ...options,
    fetch: (url, init) => {
      const reply = replies[Math.min(sent.length, replies.length - 1)];
      sent.push({ url, init, atMs: performance.now() });
      if (reply === undefined) throw new Error("no reply is left");
      if (reply instanceof Error) return Promise.reject(reply);
      const { status, headers = {}, body } = reply;
      return Promise.resolve(
        new Response(status === 204 ? null : (body ?? ""), { status, headers }),
      );
    },
  });
  return { flow, sent };
}

export async function failure(read: Promise<unknown>): Promise<unknown> {
  try {
    await read;
  } catch (error) {
    return error;
  }
  throw new Error("the read did not fail");
}

export async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
}
