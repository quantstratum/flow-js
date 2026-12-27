import { createServer, type IncomingMessage } from "node:http";
import { type AddressInfo } from "node:net";
import { afterEach } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { type Reply } from "./support.js";

/** Items that arrive in order, for one reader. */
class Inbox<T> {
  readonly #items: T[] = [];
  #waiter: ((item: T) => void) | undefined;

  get size(): number {
    return this.#items.length;
  }

  put(item: T): void {
    const waiter = this.#waiter;
    this.#waiter = undefined;
    if (waiter === undefined) this.#items.push(item);
    else waiter(item);
  }

  take(): Promise<T> {
    if (this.#items.length > 0) return Promise.resolve(this.#items.shift() as T);
    return new Promise((resolve) => (this.#waiter = resolve));
  }
}

/** The side of the server of one connection. */
export class Peer {
  readonly socket: WebSocket;
  readonly request: IncomingMessage;
  readonly frames = new Inbox<unknown>();
  readonly closed: Promise<number>;

  constructor(socket: WebSocket, request: IncomingMessage) {
    this.socket = socket;
    this.request = request;
    socket.on("message", (data: Buffer) => {
      this.frames.put(JSON.parse(data.toString()));
    });
    this.closed = new Promise((resolve) => socket.once("close", resolve));
  }

  send(message: Record<string, unknown> | string): void {
    this.socket.send(typeof message === "string" ? message : JSON.stringify(message));
  }
}

export interface StreamServer {
  readonly baseUrl: string;
  readonly peers: Inbox<Peer>;
  /** Answers for the next openings. Without one an opening is accepted. */
  readonly refusals: Reply[];
}

const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

export async function streamServer(...refusals: Reply[]): Promise<StreamServer> {
  const server = createServer();
  const sockets = new WebSocketServer({ noServer: true });
  const peers = new Inbox<Peer>();
  server.on("upgrade", (request, socket, head) => {
    const reply = refusals.shift();
    if (reply === undefined) {
      sockets.handleUpgrade(request, socket, head, (ws) => {
        peers.put(new Peer(ws, request));
      });
      return;
    }
    const { status, headers = {}, body = "" } = reply;
    const lines = Object.entries({ ...headers, "Content-Length": String(Buffer.byteLength(body)) });
    const head2 = lines.map(([name, value]) => `${name}: ${value}\r\n`).join("");
    socket.end(`HTTP/1.1 ${status} Refused\r\n${head2}\r\n${body}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => {
    for (const socket of sockets.clients) socket.terminate();
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/api/v1`, peers, refusals };
}
