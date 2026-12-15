import { E2eeRouter, makeE2eeTransport } from "@t4tools/client-runtime/e2ee";
import {
  BinaryChannelOpcode,
  decodeBinaryChannelFrame,
  encodeBinaryChannelFrame,
} from "@t4tools/shared/remoteE2ee/binaryChannel";
import {
  type E2eeSession,
  acceptClientHello,
  keyPairFromSecretKey,
} from "@t4tools/shared/remoteE2ee/session";
import {
  E2EE_SOCKET_PATH,
  type TunnelMessage,
  type TunnelOpen,
  decodeTunnelMessage,
  encodeHostKeyParam,
  encodeTunnelMessage,
} from "@t4tools/shared/remoteE2ee/tunnel";
import * as fc from "fast-check";
import type * as Socket from "effect/socket/Socket";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";

import { NitroResponse } from "./response.ts";
import { makeConstructor, type NativeSocket } from "./webSocketConnection.ts";

const ORIGIN = "http://host.test:3773";
const randomBytes = (length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length));
const hostKeyPair = keyPairFromSecretKey(Uint8Array.from({ length: 32 }, (_, i) => i + 7));

const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

/** A host behind `/ws/e2ee`, seen through Nitro's listener-based socket: echoes HTTP and sockets. */
class FakeNitroHost implements NativeSocket {
  static dials: Array<string> = [];
  static requests: Array<{ open: Extract<TunnelOpen, { t: "http" }>; body: Uint8Array }> = [];
  readonly #listeners = {
    open: new Set<() => void>(),
    message: new Set<(data: string | ArrayBuffer) => void>(),
    close: new Set<() => void>(),
    error: new Set<(error: Error) => void>(),
  };
  #session: E2eeSession | null = null;
  #channels = new Map<number, { open: TunnelOpen; body: Array<Uint8Array> }>();

  constructor(url: string) {
    FakeNitroHost.dials.push(url);
    queueMicrotask(() => this.#emit("open"));
  }

  #emit(type: "open" | "close"): void;
  #emit(type: "message", data: string | ArrayBuffer): void;
  #emit(type: "open" | "message" | "close", data?: string | ArrayBuffer) {
    if (type === "message") for (const listener of this.#listeners.message) listener(data!);
    else for (const listener of this.#listeners[type]) listener();
  }

  #deliver(data: string | ArrayBuffer) {
    queueMicrotask(() => this.#emit("message", data));
  }

  #reply(channel: number, ...messages: ReadonlyArray<TunnelMessage>) {
    for (const message of messages) {
      const frame = this.#session!.seal(
        "binary",
        encodeBinaryChannelFrame({
          opcode: BinaryChannelOpcode.Data,
          channel,
          payload: encodeTunnelMessage(message),
        }),
      );
      this.#deliver(frame.slice().buffer);
    }
  }

  async send(data: string | ArrayBuffer): Promise<void> {
    if (this.#session === null) {
      const accepted = acceptClientHello({
        hello: JSON.parse(data as string),
        hostKeyPair,
        randomBytes,
        supportedCiphers: ["aes-256-gcm", "xsalsa20-poly1305"],
      });
      if (accepted === null) throw new Error("bad hello");
      this.#session = accepted.session;
      return this.#deliver(JSON.stringify(accepted.ready));
    }
    // Nitro hands binary frames over as ArrayBuffer, never as a view.
    if (!(data instanceof ArrayBuffer)) throw new Error("expected an ArrayBuffer frame");
    const frame = decodeBinaryChannelFrame(this.#session.open("binary", new Uint8Array(data)))!;
    if (frame.opcode === BinaryChannelOpcode.Close)
      return void this.#channels.delete(frame.channel);
    const message = decodeTunnelMessage(frame.payload)!;
    if (message.kind === "open") {
      this.#channels.set(frame.channel, { open: message.open, body: [] });
      return;
    }
    const request = this.#channels.get(frame.channel);
    if (request === undefined) return;
    if (request.open.t === "ws") return this.#reply(frame.channel, message);
    if (message.kind === "body") return void request.body.push(message.chunk.slice());
    if (message.kind !== "end") return;
    const body = concat(request.body);
    FakeNitroHost.requests.push({ open: request.open, body });
    const contentType = request.open.headers.find(([name]) => name === "content-type");
    this.#reply(
      frame.channel,
      {
        kind: "response-head",
        head: { status: 201, headers: contentType === undefined ? [] : [contentType] },
      },
      { kind: "body", chunk: body },
      { kind: "end" },
    );
  }

  close() {
    queueMicrotask(() => this.#emit("close"));
  }
  addOnOpenedListener(listener: () => void) {
    return this.#add(this.#listeners.open, listener);
  }
  addOnMessageReceivedListener(listener: (data: string | ArrayBuffer) => void) {
    return this.#add(this.#listeners.message, listener);
  }
  addOnClosedListener(listener: () => void) {
    return this.#add(this.#listeners.close, listener);
  }
  addOnErrorListener(listener: (error: Error) => void) {
    return this.#add(this.#listeners.error, listener);
  }
  #add<A>(set: Set<A>, listener: A) {
    set.add(listener);
    return { remove: () => void set.delete(listener) };
  }
}

function nitroRouter() {
  FakeNitroHost.dials = [];
  FakeNitroHost.requests = [];
  const router = new E2eeRouter();
  router.configure(
    makeE2eeTransport(
      makeConstructor((url) => new FakeNitroHost(url)),
      { randomBytes },
    ),
  );
  router.pin(ORIGIN, encodeHostKeyParam(hostKeyPair.publicKey));
  return router;
}

const plainFetch = vi.fn<typeof globalThis.fetch>();

afterEach(() => {
  plainFetch.mockReset();
  vi.unstubAllGlobals();
});

describe("E2EE over the Nitro runtime", () => {
  // Nitro has no Response constructor; the tunnel must work with the app's own.
  const nitroGlobals = () => vi.stubGlobal("Response", NitroResponse);

  it("round-trips HTTP through the Nitro socket adapter, never via the plain fetch", async () => {
    nitroGlobals();
    const router = nitroRouter();
    const fetch = router.fetch(plainFetch);
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("POST", "PUT", "PATCH"),
        fc.oneof(
          fc.uint8Array({ maxLength: 2048 }),
          fc.string().map((text) => new TextEncoder().encode(text)),
        ),
        async (method, body) => {
          const response = await fetch(`${ORIGIN}/api/echo`, { method, body });
          expect(response).toBeInstanceOf(NitroResponse);
          expect(response.status).toBe(201);
          expect(FakeNitroHost.requests.at(-1)!.open.method).toBe(method);
          expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
        },
      ),
      { numRuns: 30 },
    );
    expect(FakeNitroHost.dials).toEqual([`ws://host.test:3773${E2EE_SOCKET_PATH}`]);
    expect(plainFetch).not.toHaveBeenCalled();
  });

  it("serializes text and URLSearchParams bodies with the Nitro Response", async () => {
    nitroGlobals();
    const router = nitroRouter();
    const form = await router.tunnelFetch(`${ORIGIN}/form`, {
      method: "POST",
      body: new URLSearchParams([["a", "1 2"]]),
    });
    expect(await form.text()).toBe("a=1+2");
    expect(form.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded;charset=UTF-8",
    );
    const text = await router.fetchBytes(`${ORIGIN}/text`, { method: "POST", body: "héllo" });
    expect(new TextDecoder().decode(text.bytes)).toBe("héllo");
  });

  it("carries a tunneled WebSocket over the same Nitro link", async () => {
    nitroGlobals();
    const router = nitroRouter();
    const plainSocket = vi.fn<(url: string) => Socket.WebSocketLike>();
    const socket = router.webSocketConstructor(plainSocket)("ws://host.test:3773/ws");
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    const echoed = new Promise<Socket.WebSocketEvent>((resolve) =>
      socket.addEventListener("message", resolve, { once: true }),
    );
    socket.send("ping");
    expect((await echoed) as { data?: unknown }).toMatchObject({ data: "ping" });
    socket.close();
    expect(plainSocket).not.toHaveBeenCalled();
    expect(FakeNitroHost.dials).toHaveLength(1);
  });
});
