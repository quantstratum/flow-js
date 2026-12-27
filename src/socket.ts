import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type ClientOptions, WebSocket } from "ws";
import { type FlowError, ProtocolError, StreamClosedError, TransportError } from "./errors.js";
import { apiError, MAX_TIMER_MS, type StreamTarget, transportFailure } from "./http.js";

/** One open connection. It reads only while somebody waits for a frame, so nothing piles up. */
export class Socket {
  readonly #ws: WebSocket;
  /** Frames of the last chunk that nobody took yet, and at the end why there are no more. */
  readonly #queue: (Uint8Array | FlowError)[] = [];
  #waiter: ((item: Uint8Array | FlowError) => void) | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(ws: WebSocket, maxBytes: number) {
    this.#ws = ws;
    ws.on("message", (data: Buffer) => {
      this.#push(data);
    });
    ws.on("ping", () => this.#timer?.refresh());
    ws.on("close", (code) => {
      this.#push(new StreamClosedError(code));
    });
    ws.on("error", (error) => {
      const large = "code" in error && error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH";
      this.#push(
        large
          ? new ProtocolError(`the message exceeds ${maxBytes} bytes`)
          : transportFailure(error),
      );
    });
  }

  #push(item: Uint8Array | FlowError): void {
    if (this.#waiter === undefined) {
      this.#queue.push(item);
      return;
    }
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#ws.pause();
    this.#waiter(item);
    this.#waiter = undefined;
  }

  /** The next frame, or the error that ended the connection. */
  async next(silenceMs: number): Promise<Uint8Array | FlowError> {
    const item = this.#queue.shift();
    if (item !== undefined) return item;
    return new Promise((resolve) => {
      this.#waiter = resolve;
      this.#timer = setTimeout(() => {
        this.#push(new TransportError(`no frame arrived in ${silenceMs} ms`));
      }, silenceMs);
      this.#ws.resume();
    });
  }

  send(message: Readonly<Record<string, unknown>>): void {
    this.#ws.send(JSON.stringify(message));
  }

  /** Closes at once, without waiting for the answer of the server. */
  close(): void {
    this.#ws.close();
    this.#ws.terminate();
    this.#push(new TransportError("the stream is closed"));
  }
}

/**
 * A failed write destroys a socket of Node.js, with all that it has not read yet. The server can have
 * said before why it closed, so the end is left to the reading, which finds it after the last frame.
 */
function ignoreFailedWrites(socket: Duplex): void {
  const write = socket._write.bind(socket);
  const writev = socket._writev?.bind(socket);
  socket._write = (chunk, encoding, done) => {
    write(chunk, encoding, () => {
      done();
    });
  };
  if (writev === undefined) return;
  socket._writev = (chunks, done) => {
    writev(chunks, () => {
      done();
    });
  };
}

async function refusal(response: IncomingMessage, maxBytes: number): Promise<FlowError> {
  const headers = new Headers();
  for (const [name, values] of Object.entries(response.headersDistinct)) {
    for (const value of values ?? []) headers.append(name, value);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) return new ProtocolError(`the answer exceeds ${maxBytes} bytes`);
      chunks.push(chunk);
    }
  } catch (error) {
    return transportFailure(error);
  }
  return apiError(response.statusCode ?? 0, headers, Buffer.concat(chunks));
}

/** Opens one connection. A refused opening rejects with the same ApiError as a read. */
export async function openSocket(target: StreamTarget, signal: AbortSignal): Promise<Socket> {
  const { url, key, maxBytes } = target;
  // The types of the library do not have closeTimeout yet.
  const options: ClientOptions & { closeTimeout: number } = {
    headers: { Authorization: key.header() },
    followRedirects: false,
    perMessageDeflate: false,
    // The library keeps 32 bits of it.
    maxPayload: Math.min(Math.ceil(maxBytes), MAX_TIMER_MS),
    // After a close frame of the server, for a socket that stays open.
    closeTimeout: 1_000,
  };
  const ws = new WebSocket(url, options);
  const socket = new Socket(ws, maxBytes);
  const stop = (): void => {
    socket.close();
  };
  signal.addEventListener("abort", stop);
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("upgrade", ({ socket }) => {
        ignoreFailedWrites(socket);
      });
      ws.once("open", resolve);
      ws.once("error", (error) => {
        reject(transportFailure(error));
      });
      ws.once("unexpected-response", (_, response) => {
        void refusal(response, maxBytes).then(reject);
      });
    });
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
