// 职责：按来源（origin）锁定主机公钥，把发往已锁定来源的 fetch 与 WebSocket 一律改走 E2EE 连接，并接收平台注入的加密原语。
// 边界：位于 HTTP 客户端与 RPC 套接字之下的传输适配层；不读写目录或凭据，锁定集合由连接层同步、引导流程临时租用。
// 不变量：已锁定来源的请求永不交给明文 fetch/WebSocket（未配置或密钥无效时直接失败）；未锁定来源原样透传。

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Socket from "effect/socket/Socket";
import {
  type AesGcmProvider,
  type RandomBytes,
  nobleAesGcm,
} from "@n9tools/shared/remoteE2ee/session";
import { decodeHostKeyParam } from "@n9tools/shared/remoteE2ee/tunnel";

import type { ConnectionRoute } from "../connection/catalog.ts";
import {
  E2eeHandshakeRefusedError,
  E2eeTransportError,
  type E2eeConnection,
  type E2eeTransport,
  type TunnelFetch,
  type WebSocketFactory,
  failedE2eeConnection,
  makeE2eeConnection,
} from "./connection.ts";

export {
  E2eeHandshakeRefusedError,
  E2eeTransportError,
  type E2eeConnection,
  type TunnelFetch,
  type WebSocketFactory,
} from "./connection.ts";
export type { AesGcmProvider, RandomBytes } from "@n9tools/shared/remoteE2ee/session";

/**
 * Platform crypto for the tunnel. Phones pass native randomness and hardware AES-GCM; without
 * them the runtime uses `globalThis.crypto.getRandomValues` and noble's AES-GCM.
 */
export interface E2eePlatformHooks {
  readonly randomBytes?: RandomBytes;
  readonly aesGcm?: AesGcmProvider;
}

export class E2eePlatform extends Context.Reference<E2eePlatformHooks>(
  "@n9tools/client-runtime/e2ee/E2eePlatform",
  { defaultValue: () => ({}) },
) {}

const defaultRandomBytes: RandomBytes = (length) =>
  globalThis.crypto.getRandomValues(new Uint8Array(length));

export function makeE2eeTransport(
  webSocketConstructor: WebSocketFactory,
  platform: E2eePlatformHooks,
): E2eeTransport {
  return {
    webSocketConstructor,
    randomBytes: platform.randomBytes ?? defaultRandomBytes,
    aesGcm: platform.aesGcm ?? nobleAesGcm,
  };
}

/** `http(s)` origin of an HTTP or WebSocket URL; null when it is neither. */
function e2eeOrigin(url: string | URL): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "ws:") parsed.protocol = "http:";
    else if (parsed.protocol === "wss:") parsed.protocol = "https:";
    else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export interface RouteE2eePin {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly hostE2eeKey: string;
}

/** The pinned key param and base URLs of a saved route, when it has one. */
export function routeE2eePin(route: Pick<ConnectionRoute, "profile">): RouteE2eePin | null {
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" && profile.hostE2eeKey !== undefined
    ? {
        httpBaseUrl: profile.httpBaseUrl,
        wsBaseUrl: profile.wsBaseUrl,
        hostE2eeKey: profile.hostE2eeKey,
      }
    : null;
}

/** Origins a pinned route sends anything to: its HTTP origin and, if different, its socket's. */
const pinOrigins = (pin: RouteE2eePin): ReadonlyArray<string> => [
  ...new Set(
    [e2eeOrigin(pin.httpBaseUrl), e2eeOrigin(pin.wsBaseUrl)].filter(
      (origin): origin is string => origin !== null,
    ),
  ),
];

/** Why a pinned origin cannot carry requests right now; null when it can, or is not pinned. */
export type E2eePinFailure = "invalid-key" | "refused" | "unconfigured";

/** A tunneled response read to the end, for platform caches and previews. */
export interface E2eeTunnelBytes {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
}

interface Pin {
  readonly keyParam: string;
  connection: E2eeConnection | null;
}

const requestUrl = (input: RequestInfo | URL): string =>
  typeof Request !== "undefined" && input instanceof Request ? input.url : String(input);

export class E2eeRouter {
  #pins = new Map<string, Pin>();
  #saved = new Map<string, string>();
  #leases = new Map<string, { readonly keyParam: string; count: number }>();
  #transport: E2eeTransport | null = null;

  /** Sets the raw socket and crypto; open connections keep the transport they were built with. */
  configure(transport: E2eeTransport): void {
    this.#transport = transport;
    for (const pin of this.#pins.values()) {
      pin.connection?.close();
      pin.connection = null;
    }
  }

  isPinned(url: string | URL): boolean {
    const origin = e2eeOrigin(url);
    return origin !== null && this.#pins.has(origin);
  }

  pinFailure(url: string | URL): E2eePinFailure | null {
    const origin = e2eeOrigin(url);
    const pin = origin === null ? undefined : this.#pins.get(origin);
    if (pin === undefined) return null;
    if (decodeHostKeyParam(pin.keyParam) === null) return "invalid-key";
    if (pin.connection?.handshakeRefused === true) return "refused";
    return this.#transport === null ? "unconfigured" : null;
  }

  /**
   * Pins a saved route's host key; the resolver and driver call this before any request on the
   * route, so a pin never waits on `syncSaved` catching up with a new registration.
   */
  pin(httpBaseUrl: string, keyParam: string): void {
    const origin = e2eeOrigin(httpBaseUrl);
    if (origin === null) return;
    this.#saved.set(origin, keyParam);
    // An onboarding lease names the key being paired right now and outranks a saved one.
    this.#set(origin, this.#leases.get(origin)?.keyParam ?? keyParam);
  }

  pinRoute(route: Pick<ConnectionRoute, "profile">): void {
    const pin = routeE2eePin(route);
    if (pin === null) return;
    for (const origin of pinOrigins(pin)) this.pin(origin, pin.hostE2eeKey);
  }

  /** Replaces the saved pins: origins no route keeps any more are unpinned unless leased. */
  syncSaved(routes: Iterable<Pick<ConnectionRoute, "profile">>): void {
    const saved = new Map<string, string>();
    for (const route of routes) {
      const pin = routeE2eePin(route);
      if (pin === null) continue;
      for (const origin of pinOrigins(pin)) saved.set(origin, pin.hostE2eeKey);
    }
    this.#saved = saved;
    for (const origin of this.#pins.keys()) {
      if (!saved.has(origin) && !this.#leases.has(origin)) this.#unset(origin);
    }
    for (const [origin, keyParam] of saved) {
      if (!this.#leases.has(origin)) this.#set(origin, keyParam);
    }
  }

  /** Pins a key while a pairing runs; the returned release falls back to the saved pin. */
  lease(httpBaseUrl: string, keyParam: string): () => void {
    const origin = e2eeOrigin(httpBaseUrl);
    if (origin === null) return () => undefined;
    const existing = this.#leases.get(origin);
    if (existing !== undefined && existing.keyParam === keyParam) existing.count += 1;
    else this.#leases.set(origin, { keyParam, count: 1 });
    this.#set(origin, keyParam);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const lease = this.#leases.get(origin);
      if (lease === undefined || lease.keyParam !== keyParam) return;
      if (--lease.count > 0) return;
      this.#leases.delete(origin);
      const saved = this.#saved.get(origin);
      if (saved === undefined) this.#unset(origin);
      else this.#set(origin, saved);
    };
  }

  #set(origin: string, keyParam: string) {
    const existing = this.#pins.get(origin);
    if (existing?.keyParam === keyParam) return;
    existing?.connection?.close();
    this.#pins.set(origin, { keyParam, connection: null });
  }

  #unset(origin: string) {
    this.#pins.get(origin)?.connection?.close();
    this.#pins.delete(origin);
  }

  #connection(origin: string, pin: Pin): E2eeConnection {
    if (pin.connection !== null) return pin.connection;
    const hostKey = decodeHostKeyParam(pin.keyParam);
    const transport = this.#transport;
    if (hostKey === null || transport === null) {
      const error =
        hostKey === null
          ? new E2eeHandshakeRefusedError({ origin, reason: "the saved host key is invalid" })
          : new E2eeTransportError({ origin, reason: "the encrypted transport is not set up" });
      // Not cached, so a later `configure` takes effect.
      return failedE2eeConnection(error, hostKey === null);
    }
    pin.connection = makeE2eeConnection({ httpBaseUrl: origin, hostKey, transport });
    return pin.connection;
  }

  /** The E2EE connection for a pinned URL, or null when its origin is not pinned. */
  connectionFor(url: string | URL): E2eeConnection | null {
    const origin = e2eeOrigin(url);
    const pin = origin === null ? undefined : this.#pins.get(origin);
    return pin === undefined || origin === null ? null : this.#connection(origin, pin);
  }

  fetch(plain: TunnelFetch): TunnelFetch {
    return (input, init) => {
      const connection = this.connectionFor(requestUrl(input));
      return connection === null ? plain(input, init) : connection.fetch(input, init);
    };
  }

  webSocketConstructor(plain: WebSocketFactory): WebSocketFactory {
    return (url, options) => {
      const connection = this.connectionFor(url);
      return connection === null ? plain(url, options) : connection.openWebSocket(url, options);
    };
  }

  /** Fetches only through the tunnel: rejects with `E2eeTransportError` for an unpinned origin. */
  tunnelFetch: TunnelFetch = (input, init) => {
    const url = requestUrl(input);
    const connection = this.connectionFor(url);
    return connection === null
      ? Promise.reject(
          new E2eeTransportError({
            origin: e2eeOrigin(url) ?? url,
            reason: "origin is not pinned",
          }),
        )
      : connection.fetch(input, init);
  };

  /** `tunnelFetch` read to the end. A non-2xx status is returned, not thrown. */
  async fetchBytes(input: RequestInfo | URL, init?: RequestInit): Promise<E2eeTunnelBytes> {
    const response = await this.tunnelFetch(input, init);
    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  }
}

/** Process-wide, so every HTTP client and socket factory a runtime builds sees the same pins. */
export const defaultE2eeRouter = new E2eeRouter();

/** The global `fetch` for code outside the Effect runtime, except pinned origins use their tunnel. */
export const routedFetch: TunnelFetch = (input, init) =>
  // oxlint-disable-next-line effecttsgo/global-fetch -- For browser streams that run without an Effect runtime.
  defaultE2eeRouter.fetch((plainInput, plainInit) => globalThis.fetch(plainInput, plainInit))(
    input,
    init,
  );

/** The global WebSocket, binary as ArrayBuffer, except a pinned URL goes through its tunnel. */
export function openRoutedWebSocket(
  url: string,
  router: E2eeRouter = defaultE2eeRouter,
): Socket.WebSocketLike {
  return router.webSocketConstructor((plainUrl) => {
    const socket = new globalThis.WebSocket(plainUrl);
    socket.binaryType = "arraybuffer";
    return socket;
  })(url);
}

export class CurrentE2eeRouter extends Context.Reference<E2eeRouter>(
  "@n9tools/client-runtime/e2ee/CurrentE2eeRouter",
  { defaultValue: () => defaultE2eeRouter },
) {}

type E2eeError = E2eeTransportError | E2eeHandshakeRefusedError;

const isE2eeError = Schema.is(Schema.Union([E2eeTransportError, E2eeHandshakeRefusedError]));

const toE2eeError = (url: string, cause: unknown): E2eeError =>
  isE2eeError(cause)
    ? cause
    : new E2eeTransportError({ origin: e2eeOrigin(url) ?? url, reason: String(cause) });

/** Fetches a URL on a pinned origin through its tunnel, as bytes; interruption aborts it. */
export const fetchTunnelBytes = Effect.fn("clientRuntime.e2ee.fetchTunnelBytes")(function* (
  url: string,
  init?: Omit<RequestInit, "signal">,
) {
  const router = yield* CurrentE2eeRouter;
  return yield* Effect.tryPromise({
    try: (signal) => router.fetchBytes(url, { ...init, signal }),
    catch: (cause): E2eeError => toE2eeError(url, cause),
  });
});
