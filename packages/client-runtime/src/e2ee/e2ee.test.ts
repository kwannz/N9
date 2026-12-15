import { EnvironmentId } from "@n9tools/contracts";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Socket from "effect/socket/Socket";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import {
  BinaryChannelOpcode,
  decodeBinaryChannelFrame,
  encodeBinaryChannelFrame,
} from "@n9tools/shared/remoteE2ee/binaryChannel";
import {
  type E2eeSession,
  acceptClientHello,
  keyPairFromSecretKey,
} from "@n9tools/shared/remoteE2ee/session";
import {
  E2EE_SOCKET_PATH,
  MAX_TUNNEL_CHUNK_BYTES,
  type TunnelOpen,
  decodeTunnelMessage,
  encodeHostKeyParam,
  encodeTunnelMessage,
} from "@n9tools/shared/remoteE2ee/tunnel";

import { BearerConnectionProfile } from "../connection/catalog.ts";
import { e2eeRefusalError } from "../connection/errors.ts";
import {
  CurrentE2eeRouter,
  E2eeHandshakeRefusedError,
  E2eeRouter,
  E2eeTransportError,
  fetchTunnelBytes,
  makeE2eeTransport,
  openRoutedWebSocket,
} from "./router.ts";

const ORIGIN = "http://host.test:3773";
const randomBytes = (length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length));
const hostKeyPair = keyPairFromSecretKey(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const hostKeyParam = encodeHostKeyParam(hostKeyPair.publicKey);

type Listener = (event: Socket.WebSocketEvent) => void;

interface HttpRequest {
  readonly open: Extract<TunnelOpen, { t: "http" }>;
  readonly body: Uint8Array;
  readonly bodyFrames: number;
}

interface HostOptions {
  /** The key pair the host proves; a different one than the pinned key is an impostor. */
  readonly keyPair?: typeof hostKeyPair;
  readonly answer?: (request: HttpRequest) => {
    readonly status: number;
    readonly headers?: ReadonlyArray<readonly [string, string]>;
    readonly body?: Uint8Array;
  };
  /** Rewrites the host's sealed frames as they go out, to tamper, replay or reorder them. */
  readonly outbound?: (frames: ReadonlyArray<Uint8Array>) => ReadonlyArray<Uint8Array>;
  readonly refuseSocket?: boolean;
}

const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

/** A host behind `/ws/e2ee`: answers HTTP with `answer` (default: echo) and echoes sockets. */
function fakeHost(options: HostOptions = {}) {
  const dials: Array<string> = [];
  const httpRequests: Array<HttpRequest> = [];
  const sockets: Array<FakeSocket> = [];
  /** Channels the client released. */
  const released: Array<number> = [];

  class FakeSocket implements Socket.WebSocketLike {
    readyState = 0;
    binaryType = "blob";
    #listeners = new Map<string, Set<Listener>>();
    #session: E2eeSession | null = null;
    #requests = new Map<number, { open: TunnelOpen; body: Array<Uint8Array> }>();

    constructor() {
      queueMicrotask(() => {
        if (options.refuseSocket === true) {
          this.#emit({ type: "error" });
          return this.#closed(1006);
        }
        this.readyState = 1;
        this.#emit({ type: "open" });
      });
    }

    addEventListener(type: string, listener: Listener) {
      const set = this.#listeners.get(type) ?? new Set();
      set.add(listener);
      this.#listeners.set(type, set);
    }

    removeEventListener(type: string, listener: Listener) {
      this.#listeners.get(type)?.delete(listener);
    }

    #emit(event: Socket.WebSocketEvent & { readonly type: string }) {
      for (const listener of this.#listeners.get(event.type) ?? []) listener(event);
    }

    #closed(code: number) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.#emit({ type: "close", code });
    }

    close() {
      queueMicrotask(() => this.#closed(1000));
    }

    /** Host-side: sends raw data to the client. */
    deliver(data: string | ArrayBuffer) {
      queueMicrotask(() => {
        if (this.readyState === 1) this.#emit({ type: "message", data });
      });
    }

    #sendSealed(messages: ReadonlyArray<{ channel: number; payload: Uint8Array; close?: true }>) {
      const session = this.#session!;
      const frames = messages.map(({ channel, payload, close }) =>
        session.seal(
          "binary",
          encodeBinaryChannelFrame({
            opcode: close ? BinaryChannelOpcode.Close : BinaryChannelOpcode.Data,
            channel,
            payload,
          }),
        ),
      );
      for (const frame of options.outbound?.(frames) ?? frames) {
        this.deliver(frame.slice().buffer);
      }
    }

    send(data: string | Uint8Array) {
      if (this.#session === null) {
        const accepted = acceptClientHello({
          hello: JSON.parse(data as string),
          hostKeyPair: options.keyPair ?? hostKeyPair,
          randomBytes,
          supportedCiphers: ["aes-256-gcm", "xsalsa20-poly1305"],
        });
        if (accepted === null) return this.#closed(1008);
        this.#session = accepted.session;
        return this.deliver(JSON.stringify(accepted.ready));
      }
      const frame = decodeBinaryChannelFrame(this.#session.open("binary", data as Uint8Array));
      if (frame === null) throw new Error("bad frame from client");
      if (frame.opcode === BinaryChannelOpcode.Close) {
        released.push(frame.channel);
        return this.#requests.delete(frame.channel);
      }
      const message = decodeTunnelMessage(frame.payload)!;
      const request = this.#requests.get(frame.channel);
      if (message.kind === "open") {
        this.#requests.set(frame.channel, { open: message.open, body: [] });
        return;
      }
      if (request === undefined) return;
      if (request.open.t === "ws") {
        if (message.kind === "ws-close") {
          this.#requests.delete(frame.channel);
          return this.#sendSealed([
            { channel: frame.channel, payload: encodeTunnelMessage(message) },
          ]);
        }
        return this.#sendSealed([
          { channel: frame.channel, payload: encodeTunnelMessage(message) },
        ]);
      }
      if (message.kind === "body") return void request.body.push(message.chunk.slice());
      if (message.kind !== "end") return;
      const received: HttpRequest = {
        open: request.open,
        body: concat(request.body),
        bodyFrames: request.body.length,
      };
      httpRequests.push(received);
      this.#requests.delete(frame.channel);
      const answer = options.answer?.(received) ?? { status: 200, body: received.body };
      const body = answer.body ?? new Uint8Array(0);
      const chunks: Array<Uint8Array> = [];
      for (let offset = 0; offset < body.byteLength; offset += MAX_TUNNEL_CHUNK_BYTES) {
        chunks.push(body.subarray(offset, offset + MAX_TUNNEL_CHUNK_BYTES));
      }
      this.#sendSealed([
        {
          channel: frame.channel,
          payload: encodeTunnelMessage({
            kind: "response-head",
            head: { status: answer.status, headers: answer.headers ?? [] },
          }),
        },
        ...chunks.map((chunk) => ({
          channel: frame.channel,
          payload: encodeTunnelMessage({ kind: "body", chunk }),
        })),
        { channel: frame.channel, payload: encodeTunnelMessage({ kind: "end" }) },
      ]);
    }
  }

  return {
    dials,
    httpRequests,
    released,
    sockets,
    webSocketConstructor: (url: string) => {
      dials.push(url);
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  };
}

function pinnedRouter(host: ReturnType<typeof fakeHost>, keyParam = hostKeyParam) {
  const router = new E2eeRouter();
  router.configure(makeE2eeTransport(host.webSocketConstructor, {}));
  router.pin(ORIGIN, keyParam);
  return router;
}

const plainFetch = vi.fn<typeof globalThis.fetch>();
const plainSocket = vi.fn<(url: string) => Socket.WebSocketLike>();

afterEach(() => {
  plainFetch.mockReset();
  plainSocket.mockReset();
  vi.useRealTimers();
});

const readSocket = (socket: Socket.WebSocketLike) => {
  const events: Array<Socket.WebSocketEvent> = [];
  for (const type of ["open", "message", "error", "close"] as const) {
    socket.addEventListener(type, (event) => events.push({ ...event, type } as never));
  }
  return events;
};

const next = (socket: Socket.WebSocketLike, type: "open" | "message" | "close") =>
  new Promise<Socket.WebSocketEvent>((resolve) =>
    socket.addEventListener(type, resolve, { once: true }),
  );

describe("E2EE tunnel", () => {
  it("round-trips HTTP requests and responses of any method, path and body", async () => {
    const host = fakeHost();
    const router = pinnedRouter(host);
    const fetch = router.fetch(plainFetch);
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("GET", "POST", "PUT", "PATCH", "DELETE"),
        // A path starting `//` is not one the tunnel spec accepts.
        fc
          .webPath()
          .map((path) => `${ORIGIN}/${path.replace(/^\/+/, "")}`)
          .filter((url) => !new URL(url).pathname.startsWith("//")),
        fc.uint8Array({ maxLength: 4096 }),
        async (method, url, body) => {
          const sent = method === "GET" ? undefined : body;
          const response = await fetch(`${url}?q=1`, {
            method,
            ...(sent === undefined ? {} : { body: sent }),
          });
          const request = host.httpRequests.at(-1)!;
          expect(request.open.method).toBe(method);
          expect(request.open.path.endsWith("?q=1")).toBe(true);
          expect(request.open.headers).toContainEqual(["host", "host.test:3773"]);
          expect(new Uint8Array(await response.arrayBuffer())).toEqual(sent ?? new Uint8Array(0));
        },
      ),
      { numRuns: 40 },
    );
    expect(host.dials).toEqual([`ws://host.test:3773${E2EE_SOCKET_PATH}`]);
    expect(plainFetch).not.toHaveBeenCalled();
  });

  it("splits and reassembles payloads larger than one tunnel frame in both directions", async () => {
    const host = fakeHost();
    const router = pinnedRouter(host);
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: MAX_TUNNEL_CHUNK_BYTES - 2, max: 2 * MAX_TUNNEL_CHUNK_BYTES + 7 }),
        fc.integer({ min: 0, max: 255 }),
        async (size, seed) => {
          const body = Uint8Array.from({ length: size }, (_, i) => (i * 31 + seed) & 0xff);
          const bytes = await router.fetchBytes(`${ORIGIN}/upload`, { method: "POST", body });
          expect(host.httpRequests.at(-1)!.bodyFrames).toBe(
            Math.ceil(size / MAX_TUNNEL_CHUNK_BYTES),
          );
          expect(bytes.status).toBe(200);
          expect(bytes.bytes).toEqual(body);
        },
      ),
      { numRuns: 3 },
    );
  });

  it("round-trips WebSocket text and binary messages over one shared link", async () => {
    const host = fakeHost();
    const router = pinnedRouter(host);
    const factory = router.webSocketConstructor(plainSocket);
    const socket = factory(`ws://host.test:3773/ws?token=1`);
    await next(socket, "open");
    const events = readSocket(socket);
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.string({ maxLength: 512 }), fc.uint8Array({ maxLength: 512 })),
        async (message) => {
          const echo = next(socket, "message");
          socket.send(
            typeof message === "string" ? message : (message.slice() as Uint8Array<ArrayBuffer>),
          );
          const echoed = (await echo).data;
          expect(
            typeof message === "string" ? echoed : new Uint8Array(echoed as ArrayBuffer),
          ).toEqual(message);
        },
      ),
      { numRuns: 30 },
    );
    await router.fetchBytes(`${ORIGIN}/api`);
    expect(host.dials).toHaveLength(1);
    expect(plainSocket).not.toHaveBeenCalled();
    socket.close(1000, "done");
    expect(events.at(-1)).toMatchObject({ type: "close", code: 1000 });
  });

  it("rejects any tampered, replayed or reordered host frame and kills the link", async () => {
    type Attack = "tamper" | "replay" | "reorder";
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<Attack>("tamper", "replay", "reorder"),
        fc.nat(),
        fc.integer({ min: 0, max: 7 }),
        async (attack, position, bit) => {
          const host = fakeHost({
            answer: () => ({ status: 200, body: new Uint8Array(32).fill(7) }),
            outbound: (frames) => {
              if (attack === "replay") return [frames[0]!, ...frames];
              if (attack === "reorder") return [frames[1]!, frames[0]!, ...frames.slice(2)];
              const index = position % frames.length;
              return frames.map((frame, i) => {
                if (i !== index) return frame;
                const copy = frame.slice();
                copy[position % copy.length]! ^= 1 << bit;
                return copy;
              });
            },
          });
          const router = pinnedRouter(host);
          const outcome = await router
            .fetchBytes(`${ORIGIN}/x`)
            .then(() => "accepted" as const)
            .catch((error: unknown) => error);
          expect(outcome).toBeInstanceOf(E2eeTransportError);
          // The dead link is never reused, and nothing goes out in the clear.
          expect(router.pinFailure(ORIGIN)).toBeNull();
          expect(plainFetch).not.toHaveBeenCalled();
        },
      ),
      { numRuns: 30 },
    );
  });

  it("refuses a host that cannot prove the pinned key, and blocks the route", async () => {
    const impostor = keyPairFromSecretKey(new Uint8Array(32).fill(9));
    const host = fakeHost({ keyPair: impostor });
    const router = pinnedRouter(host);
    await expect(router.fetch(plainFetch)(`${ORIGIN}/api`)).rejects.toBeInstanceOf(
      E2eeHandshakeRefusedError,
    );
    expect(router.pinFailure(ORIGIN)).toBe("refused");
    expect(e2eeRefusalError(router, { httpBaseUrl: ORIGIN })).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      hop: "server",
    });
    const socket = router.webSocketConstructor(plainSocket)(`ws://host.test:3773/ws`);
    const events = readSocket(socket);
    await next(socket, "close");
    expect(events.map((event) => (event as { type?: string }).type)).toEqual(["error", "close"]);
    expect(plainFetch).not.toHaveBeenCalled();
    expect(plainSocket).not.toHaveBeenCalled();
  });

  it("closes the link on a plaintext frame after the handshake", async () => {
    const host = fakeHost({ answer: () => ({ status: 200 }) });
    const router = pinnedRouter(host);
    await router.fetchBytes(`${ORIGIN}/a`);
    const pending = router.fetchBytes(`${ORIGIN}/b`);
    host.sockets[0]!.deliver('{"plaintext":true}');
    await expect(pending).rejects.toBeInstanceOf(E2eeTransportError);
  });
});

describe("unread response bodies", () => {
  it("fails a response whose body is never read once it buffers past the bound", async () => {
    const big = new Uint8Array(17 * 1024 * 1024);
    const host = fakeHost({
      answer: (request) => ({
        status: 200,
        body: request.open.path === "/big" ? big : Uint8Array.of(1),
      }),
    });
    const router = pinnedRouter(host);
    const response = await router.tunnelFetch(`${ORIGIN}/big`);
    await vi.waitFor(() => expect(host.released).toHaveLength(1));
    await expect(response.arrayBuffer()).rejects.toBeInstanceOf(E2eeTransportError);
    // Only that request failed; the shared link still carries others.
    expect((await router.fetchBytes(`${ORIGIN}/small`)).bytes).toEqual(Uint8Array.of(1));
    expect(host.dials).toHaveLength(1);
  });
});

describe("pinned routes never fall back to plaintext", () => {
  it("sends nothing in the clear for any pinned URL, whatever the transport state", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("refused", "invalid-key", "unconfigured", "socket-down"),
        fc.webPath(),
        async (state, path) => {
          const host = fakeHost({ refuseSocket: state === "socket-down" });
          const router = new E2eeRouter();
          if (state !== "unconfigured") {
            router.configure(makeE2eeTransport(host.webSocketConstructor, {}));
          }
          const key =
            state === "invalid-key"
              ? "not-a-key"
              : state === "refused"
                ? encodeHostKeyParam(new Uint8Array(32).fill(3))
                : hostKeyParam;
          router.pin(ORIGIN, key);
          const url = `${ORIGIN}/${path.replace(/^\/+/, "")}`;
          await expect(router.fetch(plainFetch)(url)).rejects.toBeInstanceOf(Error);
          const socket = router.webSocketConstructor(plainSocket)(url.replace(/^http/, "ws"));
          if (socket.readyState !== 3) await next(socket, "close");
          expect(plainFetch).not.toHaveBeenCalled();
          expect(plainSocket).not.toHaveBeenCalled();
          const blocked = e2eeRefusalError(router, { httpBaseUrl: ORIGIN });
          if (state === "socket-down") expect(blocked).toBeNull();
          else expect(blocked?._tag).toBe("ConnectionBlockedError");
        },
      ),
      { numRuns: 20 },
    );
  });

  it("blocks a route whose separate socket origin fails to prove the key", async () => {
    const socketOrigin = "ws://sockets.test:3773";
    const host = fakeHost();
    const impostor = fakeHost({ keyPair: keyPairFromSecretKey(new Uint8Array(32).fill(9)) });
    const router = new E2eeRouter();
    router.configure(
      makeE2eeTransport(
        (url) =>
          url.startsWith(socketOrigin)
            ? impostor.webSocketConstructor(url)
            : host.webSocketConstructor(url),
        {},
      ),
    );
    const pin = { httpBaseUrl: ORIGIN, wsBaseUrl: `${socketOrigin}/`, hostE2eeKey: hostKeyParam };
    router.pin(pin.httpBaseUrl, pin.hostE2eeKey);
    router.pin(pin.wsBaseUrl, pin.hostE2eeKey);
    await router.fetchBytes(`${ORIGIN}/api`);
    const socket = router.webSocketConstructor(plainSocket)(`${socketOrigin}/ws`);
    await next(socket, "close");
    expect(e2eeRefusalError(router, { httpBaseUrl: ORIGIN })).toBeNull();
    expect(e2eeRefusalError(router, pin)).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
    });
    expect(plainSocket).not.toHaveBeenCalled();
  });

  it("routes the runtime's own browser sockets and fetches for pinned URLs", async () => {
    const host = fakeHost({ answer: () => ({ status: 200, body: Uint8Array.of(7) }) });
    const router = pinnedRouter(host);
    const plain = vi.fn<(url: string) => WebSocket>();
    vi.stubGlobal("WebSocket", plain);
    try {
      const socket = openRoutedWebSocket(`ws://host.test:3773/ws`, router);
      await next(socket, "open");
      expect(plain).not.toHaveBeenCalled();
      expect(host.dials).toEqual([`ws://host.test:3773${E2EE_SOCKET_PATH}`]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("passes unpinned origins through untouched", async () => {
    const router = new E2eeRouter();
    router.pin(ORIGIN, hostKeyParam);
    plainFetch.mockResolvedValue(new Response("plain"));
    await router.fetch(plainFetch)("http://other.test/x");
    expect(plainFetch).toHaveBeenCalledOnce();
    await expect(router.tunnelFetch("http://other.test/x")).rejects.toBeInstanceOf(
      E2eeTransportError,
    );
  });

  it("pins a route's socket origin with its HTTP origin and keeps leases over saved pins", () => {
    const router = new E2eeRouter();
    const route = {
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId: "c",
          environmentId: EnvironmentId.make("environment-1"),
          label: "Host",
          httpBaseUrl: ORIGIN,
          wsBaseUrl: "wss://sockets.host.test/",
          hostE2eeKey: hostKeyParam,
        }),
      ),
    };
    router.syncSaved([route]);
    expect(router.isPinned(ORIGIN)).toBe(true);
    expect(router.isPinned("wss://sockets.host.test/ws")).toBe(true);
    const release = router.lease("http://pairing.test", hostKeyParam);
    router.syncSaved([route]);
    expect(router.isPinned("http://pairing.test")).toBe(true);
    release();
    expect(router.isPinned("http://pairing.test")).toBe(false);
    router.syncSaved([]);
    expect(router.isPinned(ORIGIN)).toBe(false);
  });
});

describe("retry ownership", () => {
  it("never redials on its own: one dial per request, none while idle", async () => {
    vi.useFakeTimers();
    const host = fakeHost({ refuseSocket: true });
    const router = pinnedRouter(host);
    const failed = router.fetchBytes(`${ORIGIN}/x`).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await failed).toBeInstanceOf(E2eeTransportError);
    expect(host.dials).toHaveLength(1);
    // The supervisor's next attempt dials again; the tunnel itself never does.
    const again = router.fetchBytes(`${ORIGIN}/x`).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await again).toBeInstanceOf(E2eeTransportError);
    expect(host.dials).toHaveLength(2);
  });

  it("drops a silent link when a socket on it gives up, so the next attempt dials fresh", async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const router = pinnedRouter(host);
    const factory = router.webSocketConstructor(plainSocket);
    const first = factory(`ws://host.test:3773/ws`);
    await vi.advanceTimersByTimeAsync(10);
    expect(first.readyState).toBe(1);
    // The RPC socket gives up after PING_TIMEOUT (15 s) without a Pong.
    await vi.advanceTimersByTimeAsync(15_000);
    first.close(1000);
    const second = factory(`ws://host.test:3773/ws`);
    await vi.advanceTimersByTimeAsync(10);
    expect(second.readyState).toBe(1);
    expect(host.dials).toHaveLength(2);
  });

  it("keeps a live link when a socket on it closes", async () => {
    const host = fakeHost();
    const router = pinnedRouter(host);
    const factory = router.webSocketConstructor(plainSocket);
    const first = factory(`ws://host.test:3773/ws`);
    await next(first, "open");
    first.close(1000);
    const second = factory(`ws://host.test:3773/ws`);
    await next(second, "open");
    expect(host.dials).toHaveLength(1);
  });
});

describe("fetchTunnelBytes", () => {
  it.effect("reads a pinned URL through the tunnel and fails typed for an unpinned one", () =>
    Effect.gen(function* () {
      const host = fakeHost({
        answer: () => ({
          status: 200,
          headers: [["content-type", "image/png"]],
          body: Uint8Array.of(1, 2, 3),
        }),
      });
      const router = pinnedRouter(host);
      const result = yield* fetchTunnelBytes(`${ORIGIN}/media/a.png`).pipe(
        Effect.provideService(CurrentE2eeRouter, router),
      );
      expect(result.bytes).toEqual(Uint8Array.of(1, 2, 3));
      expect(result.headers.get("content-type")).toBe("image/png");
      const error = yield* fetchTunnelBytes("http://other.test/a.png").pipe(
        Effect.provideService(CurrentE2eeRouter, router),
        Effect.flip,
      );
      expect(error._tag).toBe("E2eeTransportError");
    }),
  );
});
