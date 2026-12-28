// 职责：服务 /ws/e2ee：E2EE v2 握手后，把每条二进制通道上的 HTTP 请求或 WebSocket 在进程内交给同一个 HttpRouter。
// 边界：只做握手、加解密、分帧与转交；鉴权与业务都在被转交的原路由里，隧道请求的对端地址与代理头取自外层连接。
// 不变量：明文、解封失败或坏帧都以 1008 关闭整条连接、绝不回落明文；出站封帧串行并等外层套接字排空。
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  BinaryChannelOpcode,
  MAX_OPEN_BINARY_CHANNELS,
  decodeBinaryChannelFrame,
  encodeBinaryChannelFrame,
} from "@n9tools/shared/remoteE2ee/binaryChannel";
import {
  type AesGcmProvider,
  type E2eeKeyPair,
  type E2eeSession,
  acceptClientHello,
} from "@n9tools/shared/remoteE2ee/session";
import {
  E2EE_SOCKET_PATH,
  MAX_TUNNEL_CHUNK_BYTES,
  type TunnelMessage,
  type TunnelOpen,
  decodeTunnelMessage,
  encodeTunnelMessage,
} from "@n9tools/shared/remoteE2ee/tunnel";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  HttpEffect,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Socket from "effect/socket/Socket";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The frame codec calls AES-GCM and randomness synchronously.
import * as NodeCrypto from "node:crypto";
import type * as NodeNet from "node:net";

import { isBrowserOriginAllowed, trustedBrowserOrigins } from "../auth/EnvironmentAuth.ts";
import { isLoopbackClientRequest } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import * as E2eeIdentity from "./E2eeIdentity.ts";

const POLICY_VIOLATION = 1008;
const MESSAGE_TOO_BIG = 1009;
const HANDSHAKE_TIMEOUT = Duration.seconds(10);
const MAX_HELLO_BYTES = 16 * 1024;
// Orca's inbound cap; a full channel frame sealed with either cipher stays under it.
const MAX_INBOUND_MESSAGE_BYTES = 1024 * 1024;
const SEND_HIGH_WATER_BYTES = 1024 * 1024;
// Client payloads a route has not taken yet. A channel past its share is aborted, never waited
// on: one route that does not read must not stall the other channels of the connection.
const CHANNEL_INBOX_BYTES = 4 * 1024 * 1024;
const CONNECTION_INBOX_BYTES = 16 * 1024 * 1024;
const QUEUED_MESSAGE_OVERHEAD_BYTES = 64;
const NO_BYTES = new Uint8Array(0);
// A bare host[:port]; anything else in Host could rewrite the routed path.
const HOST_AUTHORITY = /^(?:\[[0-9a-f:.]+\]|[\w.-]+)(?::\d{1,5})?$/iu;

// Proxies in front of the server set these on the outer connection; inside the tunnel the client could forge them.
const TRANSPORT_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
  "forwarded",
  "cf-ray",
  "cf-connecting-ip",
] as const;
// The browser context belongs to the outer connection, never the tunnel client: a tunneled
// request must be judged by the real Origin and Sec-Fetch of the connection that carried it, not
// by values a page can forge inside the encrypted channel to look same-origin and reach open access.
const OUTER_CONTEXT_HEADERS = [
  "origin",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
] as const;
// Taken from the outer request, replacing whatever the tunnel client sent for them.
const OUTER_FORWARDED_HEADERS = [...TRANSPORT_HEADERS, ...OUTER_CONTEXT_HEADERS] as const;
const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "upgrade",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "proxy-connection",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
]);
const STRIPPED_HEADERS: ReadonlySet<string> = new Set([
  ...OUTER_FORWARDED_HEADERS,
  ...HOP_BY_HOP_HEADERS,
]);

const nodeAesGcm: AesGcmProvider = {
  seal: (key, iv, aad, plaintext) => {
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    cipher.setAAD(aad);
    const head = cipher.update(plaintext);
    const tail = cipher.final();
    const tag = cipher.getAuthTag();
    const out = new Uint8Array(head.length + tail.length + tag.length);
    out.set(head, 0);
    out.set(tail, head.length);
    out.set(tag, head.length + tail.length);
    return out;
  },
  open: (key, iv, aad, sealed) => {
    if (sealed.length < 16) return null;
    try {
      const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
      decipher.setAAD(aad);
      decipher.setAuthTag(sealed.subarray(sealed.length - 16));
      const head = decipher.update(sealed.subarray(0, sealed.length - 16));
      const tail = decipher.final();
      const out = new Uint8Array(head.length + tail.length);
      out.set(head, 0);
      out.set(tail, head.length);
      return out;
    } catch {
      return null;
    }
  },
};

const randomBytes = (length: number): Uint8Array => new Uint8Array(NodeCrypto.randomBytes(length));

// Tunneled requests are recognized by their source object, which nothing outside this module can create.
const tunneledSources = new WeakSet<object>();

const isE2eeTunneledRequest = (request: HttpServerRequest.HttpServerRequest): boolean =>
  tunneledSources.has(request.source);

const closeError = (code: number, closeReason?: string) =>
  new Socket.SocketError({ reason: new Socket.SocketCloseError({ code, closeReason }) });

const writeError = (cause: unknown) =>
  new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) });

// The codes NodeHttpServer closes an upgraded socket with when its handler ends.
const closeCodeFor = (exit: Exit.Exit<unknown, unknown>): number =>
  Exit.isSuccess(exit) ? 1000 : Cause.hasInterruptsOnly(exit.cause) ? 1001 : 1011;

const drained = (transport: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (transport.writableLength <= SEND_HIGH_WATER_BYTES || transport.destroyed) {
      return resume(Effect.void);
    }
    const stopWaiting = () => transport.off("drain", done).off("close", done);
    const done = () => {
      stopWaiting();
      resume(Effect.void);
    };
    transport.on("drain", done).on("close", done);
    return Effect.sync(stopWaiting);
  });

const encodeReady = (ready: object): string => JSON.stringify(ready);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface Outer {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly transport: NodeNet.Socket;
}

/**
 * The request a tunneled channel stands for. Its transport identity (peer address, proxy headers)
 * is the outer connection's, so auth, open access and rate limits judge it exactly as the
 * plaintext request that carried the tunnel; Host, cookies and credentials are the client's.
 */
function makeTunneledRequest(
  open: TunnelOpen,
  outer: Outer,
  body: ReadableStream<Uint8Array> | undefined,
): HttpServerRequest.HttpServerRequest | undefined {
  const headers: Array<[string, string]> = [];
  for (const [name, value] of open.headers) {
    const lower = name.toLowerCase();
    if (!STRIPPED_HEADERS.has(lower)) headers.push([lower, value]);
  }
  for (const name of OUTER_FORWARDED_HEADERS) {
    const value = outer.request.headers[name];
    if (value !== undefined) headers.push([name, value]);
  }
  const hosts = headers.filter(([name]) => name === "host");
  if (hosts.length > 1) return undefined;
  const host = hosts[0]?.[1] ?? outer.request.headers.host ?? "localhost";
  if (!HOST_AUTHORITY.test(host)) return undefined;
  if (hosts.length === 0) headers.push(["host", host]);
  if (open.t === "ws") headers.push(["connection", "Upgrade"], ["upgrade", "websocket"]);
  let source: Request;
  try {
    const url = new URL(`http://${host}${open.path}`);
    const routed = new URL(`http://localhost${open.path}`);
    if (url.pathname !== routed.pathname || url.search !== routed.search) return undefined;
    source = new Request(url, {
      method: open.t === "http" ? open.method : "GET",
      headers,
      ...(body === undefined ? {} : { body, duplex: "half" }),
    } as RequestInit);
  } catch {
    return undefined;
  }
  // The parts of a Node IncomingMessage that server code reads besides the web request.
  Object.defineProperties(source, {
    socket: { value: outer.transport },
    // An upgraded connection has no HTTP request timeout to extend.
    setTimeout: { value: () => source },
    once: {
      value: (event: string, listener: () => void) => {
        outer.transport.once(event, listener);
        return source;
      },
    },
  });
  tunneledSources.add(source);
  return HttpServerRequest.fromWeb(source).modify({
    remoteAddress: outer.request.remoteAddress,
    peerAddress: outer.request.peerAddress,
  });
}

/** Routes see `upgrade` succeed with the virtual socket, as a real WebSocket upgrade would. */
function withVirtualUpgrade(
  request: HttpServerRequest.HttpServerRequest,
  upgrade: Effect.Effect<Socket.Socket, HttpServerError.HttpServerError>,
): HttpServerRequest.HttpServerRequest {
  return Object.create(request, {
    upgrade: { value: upgrade },
    upgradeWith: { value: () => upgrade },
    modify: {
      value: (options: Parameters<HttpServerRequest.HttpServerRequest["modify"]>[0]) =>
        withVirtualUpgrade(request.modify(options), upgrade),
    },
  });
}

interface Inbox<A, E> {
  readonly queue: Queue.Queue<A, E>;
  /** False when the payload would overrun the channel's or the connection's budget. */
  readonly offer: (item: A) => boolean;
  readonly taken: (item: A) => A;
  readonly takeAll: Effect.Effect<Arr.NonEmptyReadonlyArray<A>, E>;
}

const queuedBytes = (item: string | Uint8Array): number =>
  (typeof item === "string" ? item.length * 3 : item.byteLength) + QUEUED_MESSAGE_OVERHEAD_BYTES;

type SendPayload = (payload: Uint8Array) => Effect.Effect<void, Socket.SocketError>;

/**
 * A WebSocket inside one channel, shaped like the socket NodeHttpServer hands an upgraded route:
 * one reader acquisition, and releasing it closes the socket with the handler's exit code.
 */
function makeVirtualSocket(
  inbox: Inbox<string | Uint8Array, Socket.SocketError>,
  send: SendPayload,
) {
  let acquired = false;
  let closed = false;
  const close = (code: number, reason: string) =>
    Effect.suspend(() => {
      if (closed) return Effect.void;
      closed = true;
      return Queue.fail(inbox.queue, closeError(code, reason)).pipe(
        Effect.andThen(send(encodeTunnelMessage({ kind: "ws-close", code, reason }))),
        Effect.ignore,
      );
    });
  const sendMessage = (chunk: string | Uint8Array): Effect.Effect<void, Socket.SocketError> =>
    Effect.suspend(() => {
      if (closed) return Effect.fail(writeError(new Error("The tunneled WebSocket is closed.")));
      const payload = encodeTunnelMessage(
        typeof chunk === "string"
          ? { kind: "ws-text", text: chunk }
          : { kind: "ws-binary", data: chunk },
      );
      if (payload.length - 1 > MAX_TUNNEL_CHUNK_BYTES) {
        return close(MESSAGE_TOO_BIG, "Message too big").pipe(
          Effect.andThen(Effect.fail(writeError(new Error("Message exceeds a tunnel frame.")))),
        );
      }
      return send(payload);
    });
  const socket = Socket.make({
    reader: Effect.gen(function* () {
      if (acquired) return yield* closeError(1006);
      acquired = true;
      yield* Effect.addFinalizer((exit) => close(closeCodeFor(exit), ""));
      return {
        pull: inbox.takeAll,
        upgrade: Socket.SocketUpgradeError.unsupported,
      } satisfies Socket.Reader;
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Socket.isCloseEvent(chunk) ? close(chunk.code, chunk.reason ?? "") : sendMessage(chunk),
      writeAll: (chunks) => Effect.forEach(chunks, sendMessage, { discard: true }),
    }),
  });
  return { socket, close };
}

interface Channel {
  /** Handles a client payload after the open. */
  inbound: (message: TunnelMessage) => Effect.Effect<void>;
  fiber: Fiber.Fiber<void> | undefined;
  /** The client closed it, so the host must not answer with its own Close. */
  closedByClient: boolean;
}

const serveConnection = Effect.fnUntraced(function* (input: {
  readonly socket: Socket.Socket;
  readonly outer: Outer;
  readonly keyPair: E2eeKeyPair;
  readonly app: () => Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    unknown,
    HttpServerRequest.HttpServerRequest | Scope
  >;
}) {
  const reader = yield* input.socket.reader;
  const writer = yield* input.socket.writer;
  const refuse = writer.write(new Socket.CloseEvent(POLICY_VIOLATION)).pipe(Effect.ignore);
  let batch: ReadonlyArray<string | Uint8Array> = [];
  let index = 0;
  const next = Effect.suspend(() =>
    index < batch.length
      ? Effect.succeed(batch[index++]!)
      : Effect.map(reader.pull, (pulled) => {
          batch = pulled;
          index = 1;
          return pulled[0];
        }),
  );

  const hello = yield* next.pipe(Effect.timeoutOption(HANDSHAKE_TIMEOUT));
  const accepted =
    Option.isSome(hello) && typeof hello.value === "string" && hello.value.length <= MAX_HELLO_BYTES
      ? acceptClientHello({
          hello: parseJson(hello.value),
          hostKeyPair: input.keyPair,
          randomBytes,
          supportedCiphers: ["aes-256-gcm", "xsalsa20-poly1305"],
          aesGcm: nodeAesGcm,
        })
      : null;
  if (accepted === null) return yield* refuse;
  yield* writer.write(encodeReady(accepted.ready));
  const session: E2eeSession = accepted.session;

  let open = true;
  const lock = yield* Semaphore.make(1);
  const sendFrame = (opcode: BinaryChannelOpcode, channel: number, payload: Uint8Array) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        if (!open) return Effect.fail(writeError(new Error("The E2EE connection is closed.")));
        let sealed: Uint8Array;
        try {
          sealed = session.seal("binary", encodeBinaryChannelFrame({ opcode, channel, payload }));
        } catch (cause) {
          return Effect.fail(writeError(cause));
        }
        return writer.write(sealed).pipe(Effect.andThen(drained(input.outer.transport)));
      }),
    );
  const sendData =
    (channel: number): SendPayload =>
    (payload) =>
      sendFrame(BinaryChannelOpcode.Data, channel, payload);

  const channels = new Map<number, Channel>();
  const scope = yield* Effect.scope;

  let connectionQueued = 0;
  // Its unread bytes return to the connection when the channel's scope closes.
  const makeInbox = Effect.fn("E2eeTunnel.makeInbox")(function* <
    A extends string | Uint8Array,
    E,
  >() {
    const queue = yield* Queue.unbounded<A, E>();
    let queued = 0;
    const release = (bytes: number) => {
      queued -= bytes;
      connectionQueued -= bytes;
    };
    yield* Effect.addFinalizer(() => Effect.sync(() => release(queued)));
    const taken = (item: A): A => {
      release(Math.min(queued, queuedBytes(item)));
      return item;
    };
    return {
      queue,
      offer: (item) => {
        const bytes = queuedBytes(item);
        if (queued + bytes > CHANNEL_INBOX_BYTES) return false;
        if (connectionQueued + bytes > CONNECTION_INBOX_BYTES) return false;
        if (!Queue.offerUnsafe(queue, item)) return true;
        queued += bytes;
        connectionQueued += bytes;
        return true;
      },
      taken,
      takeAll: Effect.map(Queue.takeAll(queue), Arr.map(taken)),
    } satisfies Inbox<A, E>;
  });

  const dispatch = (
    request: HttpServerRequest.HttpServerRequest,
    respond: (
      request: HttpServerRequest.HttpServerRequest,
      response: HttpServerResponse.HttpServerResponse,
    ) => Effect.Effect<unknown>,
  ) =>
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- see routerApp.
    HttpEffect.toHandled(input.app(), respond).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    );

  const streamResponse = Effect.fn("E2eeTunnel.streamResponse")(
    function* (
      channel: number,
      request: HttpServerRequest.HttpServerRequest,
      response: HttpServerResponse.HttpServerResponse,
    ) {
      const send = sendData(channel);
      const context = yield* Effect.context<never>();
      const web = (() => {
        try {
          return HttpServerResponse.toWeb(response, {
            withoutBody: request.method === "HEAD",
            context,
          });
        } catch {
          return new Response(null, { status: 500 });
        }
      })();
      yield* send(
        encodeTunnelMessage({
          kind: "response-head",
          head: { status: web.status, headers: [...web.headers] },
        }),
      );
      if (web.body !== null) {
        const body = web.body.getReader();
        yield* Effect.gen(function* () {
          for (;;) {
            const read = yield* Effect.tryPromise({
              try: () => body.read(),
              catch: (cause) => writeError(cause),
            });
            if (read.done) return;
            for (let offset = 0; offset < read.value.length; offset += MAX_TUNNEL_CHUNK_BYTES) {
              const chunk = read.value.subarray(offset, offset + MAX_TUNNEL_CHUNK_BYTES);
              yield* send(encodeTunnelMessage({ kind: "body", chunk }));
            }
          }
        }).pipe(
          Effect.interruptible,
          Effect.ensuring(Effect.sync(() => void body.cancel().catch(() => undefined))),
        );
      }
      yield* send(encodeTunnelMessage({ kind: "end" }));
    },
    (effect) => Effect.ignore(effect),
  );

  const runHttp = Effect.fn("E2eeTunnel.runHttp")(function* (
    id: number,
    open_: Extract<TunnelOpen, { t: "http" }>,
    state: Channel,
  ) {
    const hasBody = open_.method !== "GET" && open_.method !== "HEAD";
    const body = yield* makeInbox<Uint8Array, Cause.Done>();
    let ended = !hasBody;
    state.inbound = (message) => {
      if (ended) return message.kind === "body" || message.kind === "end" ? Effect.void : abort(id);
      if (message.kind === "body") return body.offer(message.chunk) ? Effect.void : abort(id);
      if (message.kind === "end") {
        ended = true;
        return Queue.end(body.queue).pipe(Effect.asVoid);
      }
      return abort(id);
    };
    const context = yield* Effect.context<never>();
    const request = makeTunneledRequest(
      open_,
      input.outer,
      hasBody
        ? Stream.toReadableStreamWith(
            Stream.fromQueue(body.queue).pipe(Stream.map(body.taken)),
            context,
          )
        : undefined,
    );
    if (request === undefined) {
      return yield* streamResponse(
        id,
        HttpServerRequest.fromWeb(new Request("http://localhost/")),
        HttpServerResponse.empty({ status: 400 }),
      );
    }
    yield* dispatch(request, (handled, response) => streamResponse(id, handled, response)).pipe(
      Effect.ensuring(Queue.shutdown(body.queue)),
    );
  });

  const runWs = Effect.fn("E2eeTunnel.runWs")(function* (
    id: number,
    open_: Extract<TunnelOpen, { t: "ws" }>,
    state: Channel,
  ) {
    const inbox = yield* makeInbox<string | Uint8Array, Socket.SocketError>();
    const virtual = makeVirtualSocket(inbox, sendData(id));
    state.inbound = (message) => {
      switch (message.kind) {
        case "ws-text":
          return inbox.offer(message.text) ? Effect.void : abort(id);
        case "ws-binary":
          return inbox.offer(message.data) ? Effect.void : abort(id);
        case "ws-close":
          return Queue.fail(inbox.queue, closeError(message.code, message.reason)).pipe(
            Effect.asVoid,
          );
        default:
          return abort(id);
      }
    };
    let upgraded = false;
    const request = makeTunneledRequest(open_, input.outer, undefined);
    if (request === undefined) return yield* virtual.close(1006, "");
    const upgrade = Effect.sync(() => {
      upgraded = true;
      return virtual.socket;
    });
    // A refused upgrade reads to clients as an abnormal close before open, as in a browser.
    yield* dispatch(withVirtualUpgrade(request, upgrade), () =>
      upgraded ? Effect.void : virtual.close(1006, ""),
    ).pipe(Effect.ensuring(virtual.close(1006, "")));
  });

  const abort = (id: number) =>
    Effect.sync(() => {
      channels.get(id)?.fiber?.interruptUnsafe();
    });

  const openChannel = Effect.fn("E2eeTunnel.openChannel")(function* (
    id: number,
    tunnelOpen: TunnelOpen,
  ) {
    if (channels.size >= MAX_OPEN_BINARY_CHANNELS) {
      return yield* sendFrame(BinaryChannelOpcode.Close, id, NO_BYTES).pipe(Effect.ignore);
    }
    const state: Channel = {
      inbound: () => Effect.void,
      fiber: undefined,
      closedByClient: false,
    };
    channels.set(id, state);
    const run =
      tunnelOpen.t === "http" ? runHttp(id, tunnelOpen, state) : runWs(id, tunnelOpen, state);
    state.fiber = yield* run.pipe(
      Effect.scoped,
      Effect.ignoreCause,
      Effect.ensuring(
        Effect.suspend(() => {
          if (channels.get(id) === state) channels.delete(id);
          return state.closedByClient
            ? Effect.void
            : sendFrame(BinaryChannelOpcode.Close, id, NO_BYTES).pipe(Effect.ignore);
        }),
      ),
      Effect.forkIn(scope, { startImmediately: true }),
    );
  });

  const receive = (message: string | Uint8Array): Effect.Effect<boolean> => {
    if (typeof message === "string" || message.byteLength > MAX_INBOUND_MESSAGE_BYTES) {
      return Effect.succeed(false);
    }
    let frame: ReturnType<typeof decodeBinaryChannelFrame>;
    try {
      frame = decodeBinaryChannelFrame(session.open("binary", message));
    } catch {
      return Effect.succeed(false);
    }
    if (frame === null) return Effect.succeed(false);
    const channel = channels.get(frame.channel);
    if (frame.opcode === BinaryChannelOpcode.Close) {
      if (channel === undefined) return Effect.succeed(true);
      channel.closedByClient = true;
      channels.delete(frame.channel);
      return abort(frame.channel).pipe(
        Effect.andThen(Effect.sync(() => channel.fiber?.interruptUnsafe())),
        Effect.as(true),
      );
    }
    const decoded = decodeTunnelMessage(frame.payload);
    if (channel === undefined) {
      // Anything but an open is a straggler for a channel the host already closed.
      return decoded?.kind === "open"
        ? openChannel(frame.channel, decoded.open).pipe(Effect.as(true))
        : Effect.succeed(true);
    }
    return (
      decoded === null || decoded.kind === "open" ? abort(frame.channel) : channel.inbound(decoded)
    ).pipe(Effect.as(true));
  };

  yield* Effect.gen(function* () {
    for (;;) {
      if (!(yield* receive(yield* next))) return yield* refuse;
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        open = false;
      }),
    ),
  );
});

type Scope = import("effect/Scope").Scope;

const UPGRADE_REQUIRED_PATHS = /^\/(?:ws|api|oauth)(?:[/?]|$)/u;

/** Paths whose plaintext requests from other machines `requireE2ee` refuses. */
const requiresE2ee = (url: string): boolean =>
  UPGRADE_REQUIRED_PATHS.test(url) && !url.startsWith(E2EE_SOCKET_PATH) && !/^\/ws\//u.test(url);

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const identity = yield* E2eeIdentity.E2eeIdentity;
    const config = yield* ServerConfig.ServerConfig;
    const trustedOrigins = trustedBrowserOrigins(config);
    // Built on first use: every route and global middleware has registered by then.
    let app: ReturnType<HttpRouter.HttpRouter["asHttpEffect"]> | undefined;
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the router's error type is unknown by design; toHandled renders it.
    const routerApp = () => (app ??= router.asHttpEffect());

    if (config.requireE2ee) {
      yield* router.addGlobalMiddleware((httpEffect) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
          requiresE2ee(request.url) &&
          !isE2eeTunneledRequest(request) &&
          !isLoopbackClientRequest(request)
            ? Effect.succeed(
                HttpServerResponse.jsonUnsafe(
                  {
                    code: "e2ee_required",
                    message:
                      "This server only accepts end-to-end encrypted connections from other devices.",
                  },
                  { status: 426, headers: { upgrade: "orca-mobile-e2ee" } },
                ),
              )
            : httpEffect,
        ),
      );
    }

    yield* router.add(
      "GET",
      E2EE_SOCKET_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (
          isE2eeTunneledRequest(request) ||
          request.headers.upgrade?.toLowerCase() !== "websocket"
        ) {
          return HttpServerResponse.text("Bad Request", { status: 400 });
        }
        // A browser page cannot open this tunnel cross-origin: the outer connection's own Origin
        // is checked like any other route, so a foreign origin cannot reach the loopback session.
        if (!isBrowserOriginAllowed(request, trustedOrigins)) {
          return HttpServerResponse.text("Forbidden", { status: 403 });
        }
        const incoming = NodeHttpServerRequest.toIncomingMessage(request);
        // Sealed frames do not compress, and deflate would hide queued bytes from `drained`.
        delete incoming.headers["sec-websocket-extensions"];
        const transport = incoming.socket as NodeNet.Socket;
        const socket = yield* request.upgrade;
        yield* serveConnection({
          socket,
          outer: { request, transport },
          keyPair: identity.keyPair,
          app: routerApp,
        }).pipe(Effect.scoped, Effect.catchTags({ SocketError: () => Effect.void }));
        return HttpServerResponse.empty();
      }),
    );
  }),
);
