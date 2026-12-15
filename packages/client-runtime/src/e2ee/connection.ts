// 职责：一条到主机 /ws/e2ee 的加密 WebSocket（懒建、按通道多路复用），对外提供隧道化的 fetch 与虚拟 WebSocket。
// 边界：只依赖平台注入的 WebSocket 构造器与随机数/AES；不做重连（重试归 supervisor），连接断开即令全部通道失败。
// 不变量：握手只接受锁定主机公钥；之后只收发加密二进制帧，任何文本帧、解密或帧格式错误都关闭连接，绝不回退明文。

import * as Schema from "effect/Schema";
import type * as Socket from "effect/socket/Socket";
import {
  BinaryChannelOpcode,
  MAX_OPEN_BINARY_CHANNELS,
  decodeBinaryChannelFrame,
  encodeBinaryChannelFrame,
} from "@n9tools/shared/remoteE2ee/binaryChannel";
import {
  type AesGcmProvider,
  type E2eeSession,
  type RandomBytes,
  createClientHandshake,
} from "@n9tools/shared/remoteE2ee/session";
import {
  E2EE_SOCKET_PATH,
  MAX_TUNNEL_CHUNK_BYTES,
  type TunnelMessage,
  decodeTunnelMessage,
  encodeTunnelMessage,
} from "@n9tools/shared/remoteE2ee/tunnel";

// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Platform fetch and socket callbacks run outside an Effect runtime.

/** The host answered, but not with the key its pairing link pinned. Re-pairing is the only fix. */
export class E2eeHandshakeRefusedError extends Schema.TaggedError<E2eeHandshakeRefusedError>()(
  "E2eeHandshakeRefusedError",
  { origin: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `The host at ${this.origin} did not prove the key from its pairing link (${this.reason}).`;
  }
}

export class E2eeTransportError extends Schema.TaggedError<E2eeTransportError>()(
  "E2eeTransportError",
  { origin: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Encrypted connection to ${this.origin} failed: ${this.reason}`;
  }
}

export type WebSocketFactory = (
  url: string,
  options?: Socket.WebSocketConstructorOptions,
) => Socket.WebSocketLike;

/** What a platform supplies: the raw socket, randomness, and optionally hardware AES-GCM. */
export interface E2eeTransport {
  readonly webSocketConstructor: WebSocketFactory;
  readonly randomBytes: RandomBytes;
  readonly aesGcm?: AesGcmProvider;
}

export type TunnelFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface E2eeConnection {
  readonly fetch: TunnelFetch;
  readonly openWebSocket: WebSocketFactory;
  /** True after the host failed to prove the pinned key, until a later handshake succeeds. */
  readonly handshakeRefused: boolean;
  close(): void;
}

interface ChannelHandler {
  onMessage(message: TunnelMessage): void;
  /** The host closed the channel, or its payload was malformed. */
  onClose(): void;
  onFail(error: Error): void;
}

interface Link {
  readonly ready: Promise<void>;
  readonly dead: boolean;
  openChannel(handler: ChannelHandler): number;
  send(channel: number, message: TunnelMessage): void;
  release(channel: number): void;
  /** Resolves once the socket's send buffer drains below the high-water mark. */
  drain(): Promise<void>;
  fail(error: Error): void;
  /** A local socket gave up on this link; a link silent that long is presumed dead. */
  noteLocalClose(): void;
}

const HANDSHAKE_TIMEOUT_MS = 15_000;
const SEND_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const DRAIN_POLL_MS = 16;
// An idle RPC socket hears a Pong every ~5 s and gives up after 15 s of silence (PING_TIMEOUT), so
// a link silent this long when a socket closes is half-open and the next attempt dials fresh.
const SILENT_LINK_MS = 10_000;
// The link is shared and has no flow control, so a response body nobody reads cannot be left
// to buffer without limit.
const MAX_UNREAD_BODY_BYTES = 16 * 1024 * 1024;
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

const toBytes = (data: unknown): Uint8Array | null => {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
};

const asArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

function e2eeSocketUrl(httpBaseUrl: string): string {
  const url = new URL(httpBaseUrl);
  return `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}${E2EE_SOCKET_PATH}`;
}

function openLink(input: {
  readonly origin: string;
  readonly socketUrl: string;
  readonly hostKey: Uint8Array;
  readonly transport: E2eeTransport;
  readonly onRefused: (refused: boolean) => void;
}): Link {
  const { origin, transport } = input;
  const channels = new Map<number, ChannelHandler>();
  let nextChannel = 1;
  let session: E2eeSession | null = null;
  let failure: Error | null = null;
  let ws: Socket.WebSocketLike | null = null;
  let settleReady: { resolve: () => void; reject: (error: Error) => void } | null = null;
  const ready = new Promise<void>((resolve, reject) => {
    settleReady = { resolve, reject };
  });
  // A rejected handshake must not surface as an unhandled rejection when nobody waits.
  ready.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastInboundAt = Date.now();

  const fail = (error: Error) => {
    if (failure !== null) return;
    failure = error;
    if (timer !== undefined) clearTimeout(timer);
    settleReady?.reject(error);
    settleReady = null;
    try {
      ws?.close(1000);
    } catch {
      // Already closed.
    }
    const handlers = [...channels.values()];
    channels.clear();
    for (const handler of handlers) handler.onFail(error);
  };
  const transportError = (reason: string) => new E2eeTransportError({ origin, reason });

  const sendFrame = (opcode: BinaryChannelOpcode, channel: number, payload: Uint8Array) => {
    if (failure !== null) throw failure;
    if (session === null || ws === null) throw transportError("handshake not finished");
    try {
      const sealed = session.seal("binary", encodeBinaryChannelFrame({ opcode, channel, payload }));
      ws.send(sealed as Uint8Array<ArrayBuffer>);
    } catch (cause) {
      const error = transportError(`send failed: ${String(cause)}`);
      fail(error);
      throw error;
    }
  };

  const onMessage = (event: Socket.WebSocketEvent) => {
    if (failure !== null) return;
    lastInboundAt = Date.now();
    if (session === null) {
      if (typeof event.data !== "string") return fail(transportError("binary frame before ready"));
      let ready: unknown;
      try {
        ready = JSON.parse(event.data);
      } catch {
        return fail(transportError("ready was not JSON"));
      }
      session = handshake.acceptReady(ready);
      if (session === null) {
        input.onRefused(true);
        return fail(new E2eeHandshakeRefusedError({ origin, reason: "host key mismatch" }));
      }
      input.onRefused(false);
      if (timer !== undefined) clearTimeout(timer);
      settleReady?.resolve();
      settleReady = null;
      return;
    }
    const bytes = toBytes(event.data);
    if (bytes === null) return fail(transportError("plaintext frame after handshake"));
    let frame;
    try {
      frame = decodeBinaryChannelFrame(session.open("binary", bytes));
    } catch {
      return fail(transportError("frame failed authentication"));
    }
    if (frame === null) return fail(transportError("malformed channel frame"));
    const handler = channels.get(frame.channel);
    // A channel this side already released may still see the host's last frames.
    if (handler === undefined) return;
    if (frame.opcode === BinaryChannelOpcode.Close) {
      channels.delete(frame.channel);
      return handler.onClose();
    }
    const message = decodeTunnelMessage(frame.payload);
    if (message === null) {
      channels.delete(frame.channel);
      try {
        sendFrame(BinaryChannelOpcode.Close, frame.channel, new Uint8Array(0));
      } catch {
        // The link failed; every handler already heard.
      }
      return handler.onClose();
    }
    handler.onMessage(message);
  };

  const handshake = createClientHandshake({
    pinnedHostPublicKey: input.hostKey,
    randomBytes: transport.randomBytes,
    ciphers: ["aes-256-gcm", "xsalsa20-poly1305"],
    ...(transport.aesGcm ? { aesGcm: transport.aesGcm } : {}),
  });

  try {
    const socket = transport.webSocketConstructor(input.socketUrl);
    ws = socket;
    if ("binaryType" in socket) (socket as { binaryType: string }).binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      if (failure !== null) return;
      try {
        socket.send(JSON.stringify(handshake.hello));
      } catch (cause) {
        fail(transportError(`hello failed: ${String(cause)}`));
      }
    });
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", () => fail(transportError("socket error")));
    socket.addEventListener("close", (event) =>
      fail(transportError(`socket closed (${event.code ?? "no code"})`)),
    );
    timer = setTimeout(() => fail(transportError("handshake timed out")), HANDSHAKE_TIMEOUT_MS);
  } catch (cause) {
    fail(transportError(`socket could not open: ${String(cause)}`));
  }

  return {
    ready,
    get dead() {
      return failure !== null;
    },
    openChannel(handler) {
      if (failure !== null) throw failure;
      if (channels.size >= MAX_OPEN_BINARY_CHANNELS) {
        throw transportError("too many open channels");
      }
      if (nextChannel > 0xffffffff) {
        const error = transportError("channel numbers exhausted");
        fail(error);
        throw error;
      }
      const channel = nextChannel++;
      channels.set(channel, handler);
      return channel;
    },
    send(channel, message) {
      if (!channels.has(channel)) throw transportError("channel closed");
      sendFrame(BinaryChannelOpcode.Data, channel, encodeTunnelMessage(message));
    },
    release(channel) {
      if (!channels.delete(channel) || failure !== null) return;
      try {
        sendFrame(BinaryChannelOpcode.Close, channel, new Uint8Array(0));
      } catch {
        // The link failed; every handler already heard.
      }
    },
    drain() {
      const buffered = () => {
        const amount = (ws as { bufferedAmount?: unknown } | null)?.bufferedAmount;
        return typeof amount === "number" ? amount : 0;
      };
      if (failure !== null) return Promise.reject(failure);
      if (buffered() <= SEND_HIGH_WATER_BYTES) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const check = () => {
          if (failure !== null) return reject(failure);
          if (buffered() <= SEND_HIGH_WATER_BYTES) return resolve();
          setTimeout(check, DRAIN_POLL_MS);
        };
        setTimeout(check, DRAIN_POLL_MS);
      });
    },
    fail,
    noteLocalClose() {
      if (session !== null && Date.now() - lastInboundAt > SILENT_LINK_MS) {
        fail(transportError("the encrypted link went silent"));
      }
    },
  };
}

interface BodySource {
  readonly contentType: string | null;
  next(): Promise<Uint8Array | null>;
  cancel(): void;
}

function bytesSource(bytes: Uint8Array | null, contentType: string | null): BodySource {
  let done = bytes === null;
  return {
    contentType,
    next: async () => {
      if (done) return null;
      done = true;
      return bytes;
    },
    cancel: () => {
      done = true;
    },
  };
}

async function bodySource(body: BodyInit | null | undefined): Promise<BodySource> {
  if (body === null || body === undefined) return bytesSource(null, null);
  if (typeof body === "string") {
    return bytesSource(new TextEncoder().encode(body), "text/plain;charset=UTF-8");
  }
  const bytes = toBytes(body);
  if (bytes !== null) return bytesSource(bytes, null);
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    return {
      contentType: null,
      next: async () => {
        const result = await reader.read();
        if (result.done) return null;
        const chunk = toBytes(result.value);
        if (chunk === null) throw new TypeError("Request body stream yielded a non-byte chunk.");
        return chunk;
      },
      cancel: () => void reader.cancel().catch(() => undefined),
    };
  }
  // FormData, URLSearchParams and Blob: let the platform serialize them, as fetch would.
  const serialized = new Response(body);
  return bytesSource(
    new Uint8Array(await serialized.arrayBuffer()),
    serialized.headers.get("content-type"),
  );
}

const namedError = (name: string, message: string) => Object.assign(new Error(message), { name });

const abortError = (signal: AbortSignal): unknown =>
  signal.reason ?? namedError("AbortError", "The operation was aborted.");

function headerList(
  headers: HeadersInit | undefined,
  host: string,
  contentType: string | null,
): Array<readonly [string, string]> {
  const list: Array<readonly [string, string]> = [];
  new Headers(headers).forEach((value, name) => {
    if (name !== "host") list.push([name, value]);
  });
  if (contentType !== null && !list.some(([name]) => name === "content-type")) {
    list.push(["content-type", contentType]);
  }
  // The host checks DPoP proofs against the address this device dialed.
  list.push(["host", host]);
  return list;
}

/** UTF-8 takes at most 3 bytes per UTF-16 unit, so short strings skip the encode. */
const messageBytes = (data: string | Uint8Array): number =>
  typeof data !== "string"
    ? data.byteLength
    : data.length * 3 <= MAX_TUNNEL_CHUNK_BYTES
      ? data.length
      : new TextEncoder().encode(data).byteLength;

const unreadBodyStrategy: QueuingStrategy<Uint8Array> = {
  highWaterMark: 0,
  size: (chunk) => chunk.byteLength,
};

const STATE = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 } as const;
type SocketEventType = "open" | "message" | "error" | "close";
type Listener = (event: Socket.WebSocketEvent) => void;

class VirtualWebSocket implements Socket.WebSocketLike {
  readyState: number = STATE.CONNECTING;
  binaryType = "arraybuffer";
  #listeners = new Map<SocketEventType, Map<Listener, boolean>>();
  #send: ((message: TunnelMessage) => void) | null = null;
  #release: (() => void) | null = null;
  #onLocalClose: (() => void) | null = null;

  addEventListener(
    type: SocketEventType,
    listener: Listener,
    options?: { readonly once?: boolean },
  ) {
    let listeners = this.#listeners.get(type);
    if (listeners === undefined) {
      listeners = new Map();
      this.#listeners.set(type, listeners);
    }
    listeners.set(listener, options?.once === true);
  }

  removeEventListener(type: SocketEventType, listener: Listener) {
    this.#listeners.get(type)?.delete(listener);
  }

  #dispatch(event: Socket.WebSocketEvent & { readonly type: SocketEventType }) {
    const listeners = this.#listeners.get(event.type);
    if (listeners === undefined) return;
    for (const [listener, once] of Array.from(listeners)) {
      if (once) listeners.delete(listener);
      listener(event);
    }
  }

  attach(send: (message: TunnelMessage) => void, release: () => void, onLocalClose: () => void) {
    if (this.readyState !== STATE.CONNECTING) return release();
    this.#send = send;
    this.#release = release;
    this.#onLocalClose = onLocalClose;
    this.readyState = STATE.OPEN;
    this.#dispatch({ type: "open" });
  }

  receive(message: TunnelMessage) {
    if (this.readyState !== STATE.OPEN) return;
    switch (message.kind) {
      case "ws-text":
        return this.#dispatch({ type: "message", data: message.text });
      case "ws-binary":
        return this.#dispatch({ type: "message", data: asArrayBuffer(message.data) });
      case "ws-close":
        return this.#finish(message.code, message.reason, true);
      case "response-head":
        // The host's upgrade was refused with an HTTP answer.
        this.#dispatch({ type: "error" });
        return this.#finish(1006, `HTTP ${message.head.status}`, true);
      default:
        this.#dispatch({ type: "error" });
        return this.#finish(1002, "unexpected tunnel message", true);
    }
  }

  /** The channel ended without a ws-close, or the whole link failed. */
  abort(reason: string) {
    if (this.readyState === STATE.CLOSED) return;
    this.#dispatch({ type: "error", data: reason });
    this.#finish(1006, reason, false);
  }

  #finish(code: number, reason: string, release: boolean) {
    if (this.readyState === STATE.CLOSED) return;
    this.readyState = STATE.CLOSED;
    const releaseChannel = this.#release;
    this.#send = null;
    this.#release = null;
    this.#onLocalClose = null;
    if (release) releaseChannel?.();
    this.#dispatch({ type: "close", code, reason });
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    if (this.readyState === STATE.CONNECTING) {
      throw namedError("InvalidStateError", "WebSocket is still connecting.");
    }
    const send = this.#send;
    if (this.readyState !== STATE.OPEN || send === null) return;
    if (messageBytes(data) > MAX_TUNNEL_CHUNK_BYTES) {
      // One tunnel frame carries one WebSocket message; a bigger one cannot cross.
      this.#dispatch({ type: "error" });
      return this.close(1009, "message too big for the encrypted tunnel");
    }
    try {
      send(
        typeof data === "string" ? { kind: "ws-text", text: data } : { kind: "ws-binary", data },
      );
    } catch (cause) {
      this.abort(String(cause));
    }
  }

  close(code = 1000, reason = "") {
    if (this.readyState === STATE.CLOSED || this.readyState === STATE.CLOSING) return;
    const send = this.#send;
    if (send !== null) {
      try {
        send({ kind: "ws-close", code, reason });
      } catch {
        // The link failed; the channel is gone either way.
      }
    }
    const onLocalClose = this.#onLocalClose;
    this.#finish(code, reason, true);
    onLocalClose?.();
  }
}

/** A stand-in for a pinned origin that cannot be reached encrypted: every request fails with `error`. */
export function failedE2eeConnection(error: Error, handshakeRefused: boolean): E2eeConnection {
  return {
    fetch: () => Promise.reject(error),
    openWebSocket: () => {
      const socket = new VirtualWebSocket();
      queueMicrotask(() => socket.abort(error.message));
      return socket;
    },
    handshakeRefused,
    close: () => undefined,
  };
}

export function makeE2eeConnection(input: {
  readonly httpBaseUrl: string;
  readonly hostKey: Uint8Array;
  readonly transport: E2eeTransport;
}): E2eeConnection {
  const origin = new URL(input.httpBaseUrl).origin;
  const socketUrl = e2eeSocketUrl(input.httpBaseUrl);
  let current: Link | null = null;
  let refused = false;
  let closed = false;

  const link = async (): Promise<Link> => {
    if (closed) throw new E2eeTransportError({ origin, reason: "connection closed" });
    if (current === null || current.dead) {
      current = openLink({
        origin,
        socketUrl,
        hostKey: input.hostKey,
        transport: input.transport,
        onRefused: (value) => {
          refused = value;
        },
      });
    }
    const opened = current;
    await opened.ready;
    return opened;
  };

  const fetch: TunnelFetch = async (resource, init) => {
    const request = typeof Request !== "undefined" && resource instanceof Request ? resource : null;
    const url = new URL(request?.url ?? String(resource));
    if (url.origin !== origin) {
      throw new E2eeTransportError({ origin, reason: `refused request to ${url.origin}` });
    }
    const signal = init?.signal ?? request?.signal ?? null;
    if (signal?.aborted) throw abortError(signal);
    const source = await bodySource(init?.body ?? request?.body ?? null);
    const opened = await link().catch((error: unknown) => {
      source.cancel();
      throw error;
    });
    if (signal?.aborted) {
      source.cancel();
      throw abortError(signal);
    }
    return new Promise<Response>((resolve, reject) => {
      let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
      let state: "head" | "body" | "done" = "head";
      const finish = (error: unknown) => {
        source.cancel();
        signal?.removeEventListener("abort", onAbort);
        if (state === "head") reject(error);
        else if (state === "body") controller?.error(error);
        state = "done";
      };
      const channel = opened.openChannel({
        onMessage(message) {
          if (state === "head" && message.kind === "response-head") {
            const { status, headers } = message.head;
            try {
              const body = NULL_BODY_STATUSES.has(status)
                ? null
                : new ReadableStream<Uint8Array>(
                    {
                      start: (c) => {
                        controller = c;
                      },
                      cancel: () => {
                        state = "done";
                        opened.release(channel);
                        source.cancel();
                      },
                    },
                    unreadBodyStrategy,
                  );
              const responseHeaders = new Headers();
              for (const [name, value] of headers) responseHeaders.append(name, value);
              const response = new Response(body, { status, headers: responseHeaders });
              state = body === null ? "done" : "body";
              if (body === null) signal?.removeEventListener("abort", onAbort);
              resolve(response);
            } catch (cause) {
              opened.release(channel);
              finish(cause);
            }
            return;
          }
          if (state === "body" && message.kind === "body") {
            controller?.enqueue(message.chunk);
            if ((controller?.desiredSize ?? 0) < -MAX_UNREAD_BODY_BYTES) {
              opened.release(channel);
              finish(new E2eeTransportError({ origin, reason: "response body not consumed" }));
            }
            return;
          }
          if (state === "body" && message.kind === "end") {
            state = "done";
            signal?.removeEventListener("abort", onAbort);
            return controller?.close();
          }
          if (state === "done") return;
          opened.release(channel);
          finish(new E2eeTransportError({ origin, reason: `unexpected ${message.kind}` }));
        },
        onClose() {
          finish(new E2eeTransportError({ origin, reason: "host closed the request" }));
        },
        onFail: finish,
      });
      const onAbort = () => {
        opened.release(channel);
        finish(abortError(signal!));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
      const pump = async () => {
        opened.send(channel, {
          kind: "open",
          open: {
            t: "http",
            method,
            path: `${url.pathname}${url.search}`,
            headers: headerList(init?.headers ?? request?.headers, url.host, source.contentType),
          },
        });
        for (;;) {
          const chunk = await source.next();
          if (chunk === null) break;
          for (let offset = 0; offset < chunk.byteLength; offset += MAX_TUNNEL_CHUNK_BYTES) {
            await opened.drain();
            opened.send(channel, {
              kind: "body",
              chunk: chunk.subarray(offset, offset + MAX_TUNNEL_CHUNK_BYTES),
            });
          }
        }
        opened.send(channel, { kind: "end" });
      };
      pump().catch((cause: unknown) => {
        if (state === "done") return;
        opened.release(channel);
        finish(cause);
      });
    });
  };

  const openWebSocket: WebSocketFactory = (rawUrl, options) => {
    const socket = new VirtualWebSocket();
    const url = new URL(rawUrl);
    const headers =
      typeof options === "object" && options !== null && !Array.isArray(options)
        ? options.headers
        : undefined;
    link().then(
      (opened) => {
        if (socket.readyState !== STATE.CONNECTING) return;
        let channel: number;
        try {
          channel = opened.openChannel({
            onMessage: (message) => socket.receive(message),
            onClose: () => socket.abort("host closed the socket"),
            onFail: (error) => socket.abort(error.message),
          });
          opened.send(channel, {
            kind: "open",
            open: {
              t: "ws",
              path: `${url.pathname}${url.search}`,
              headers: headerList(headers, url.host, null),
            },
          });
        } catch (cause) {
          return socket.abort(String(cause));
        }
        socket.attach(
          (message) => opened.send(channel, message),
          () => opened.release(channel),
          () => opened.noteLocalClose(),
        );
      },
      (error: unknown) => socket.abort(error instanceof Error ? error.message : String(error)),
    );
    return socket;
  };

  return {
    fetch,
    openWebSocket,
    get handshakeRefused() {
      return refused;
    },
    close() {
      closed = true;
      current?.fail(new E2eeTransportError({ origin, reason: "connection closed" }));
      current = null;
    },
  };
}
