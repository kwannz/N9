// 职责：E2EE 连接内“虚拟套接字”的消息编解码：每条二进制通道承载一个 HTTP 请求或一个 WebSocket，主机在进程内转交现有路由。
// 边界：纯函数；只定义通道载荷格式，通道帧头见 binaryChannel.ts，加密见 session.ts；鉴权仍由隧道内的原始 HTTP/WS 请求自带。
// 不变量：通道首个 Data 载荷必为 open；HTTP 先 head 后 body* 再 end；任何格式错误都返回 null，接收方须 Close 该通道。

import { decodeCanonicalBase64, encodeBase64, fromUtf8, utf8 } from "./bytes.ts";

/** Client → host, first payload on a fresh channel. `path` includes the query string. */
export type TunnelOpen =
  | {
      readonly t: "http";
      readonly method: string;
      readonly path: string;
      readonly headers: ReadonlyArray<readonly [string, string]>;
    }
  | {
      readonly t: "ws";
      readonly path: string;
      readonly headers: ReadonlyArray<readonly [string, string]>;
    };

/** Host → client, first payload of an HTTP response. */
export interface TunnelResponseHead {
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
}

export type TunnelMessage =
  | { readonly kind: "open"; readonly open: TunnelOpen }
  | { readonly kind: "response-head"; readonly head: TunnelResponseHead }
  | { readonly kind: "body"; readonly chunk: Uint8Array }
  | { readonly kind: "end" }
  | { readonly kind: "ws-text"; readonly text: string }
  | { readonly kind: "ws-binary"; readonly data: Uint8Array }
  | { readonly kind: "ws-close"; readonly code: number; readonly reason: string };

const TAG = {
  open: 0x01,
  "response-head": 0x02,
  body: 0x03,
  end: 0x04,
  "ws-text": 0x05,
  "ws-binary": 0x06,
  "ws-close": 0x07,
} as const;

/** Largest body chunk or WS message a sender puts in one channel frame (Orca's 1 MiB inbound cap less overhead). */
export const MAX_TUNNEL_CHUNK_BYTES = 960 * 1024;

const withTag = (tag: number, body: Uint8Array): Uint8Array => {
  const out = new Uint8Array(1 + body.length);
  out[0] = tag;
  out.set(body, 1);
  return out;
};

const json = (value: unknown): Uint8Array => utf8(JSON.stringify(value));

export function encodeTunnelMessage(message: TunnelMessage): Uint8Array {
  switch (message.kind) {
    case "open":
      return withTag(TAG.open, json(message.open));
    case "response-head":
      return withTag(TAG["response-head"], json(message.head));
    case "body":
      return withTag(TAG.body, message.chunk);
    case "end":
      return Uint8Array.of(TAG.end);
    case "ws-text":
      return withTag(TAG["ws-text"], utf8(message.text));
    case "ws-binary":
      return withTag(TAG["ws-binary"], message.data);
    case "ws-close":
      return withTag(TAG["ws-close"], json({ code: message.code, reason: message.reason }));
  }
}

const isHeaderList = (value: unknown): value is ReadonlyArray<readonly [string, string]> =>
  Array.isArray(value) &&
  value.every(
    (entry) =>
      Array.isArray(entry) &&
      entry.length === 2 &&
      typeof entry[0] === "string" &&
      typeof entry[1] === "string",
  );

const isPath = (value: unknown): value is string =>
  typeof value === "string" &&
  value.startsWith("/") &&
  !value.startsWith("//") &&
  value.length <= 8192;

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(fromUtf8(bytes));
  } catch {
    return undefined;
  }
}

function parseOpen(value: unknown): TunnelOpen | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (!isPath(record.path) || !isHeaderList(record.headers)) return null;
  if (record.t === "ws") return { t: "ws", path: record.path, headers: record.headers };
  if (
    record.t === "http" &&
    typeof record.method === "string" &&
    /^[A-Z]{1,16}$/.test(record.method)
  ) {
    return { t: "http", method: record.method, path: record.path, headers: record.headers };
  }
  return null;
}

export function decodeTunnelMessage(bytes: Uint8Array): TunnelMessage | null {
  if (bytes.length === 0) return null;
  const body = bytes.subarray(1);
  switch (bytes[0]) {
    case TAG.open: {
      const open = parseOpen(parseJson(body));
      return open ? { kind: "open", open } : null;
    }
    case TAG["response-head"]: {
      const head = parseJson(body) as Record<string, unknown> | undefined;
      if (
        typeof head !== "object" ||
        head === null ||
        typeof head.status !== "number" ||
        !Number.isInteger(head.status) ||
        head.status < 100 ||
        head.status > 599 ||
        !isHeaderList(head.headers)
      ) {
        return null;
      }
      return { kind: "response-head", head: { status: head.status, headers: head.headers } };
    }
    case TAG.body:
      return { kind: "body", chunk: body };
    case TAG.end:
      return body.length === 0 ? { kind: "end" } : null;
    case TAG["ws-text"]:
      try {
        return { kind: "ws-text", text: fromUtf8(body) };
      } catch {
        return null;
      }
    case TAG["ws-binary"]:
      return { kind: "ws-binary", data: body };
    case TAG["ws-close"]: {
      const close = parseJson(body) as Record<string, unknown> | undefined;
      if (
        typeof close !== "object" ||
        close === null ||
        typeof close.code !== "number" ||
        typeof close.reason !== "string"
      ) {
        return null;
      }
      return { kind: "ws-close", code: close.code, reason: close.reason };
    }
    default:
      return null;
  }
}

/** Pairing-URL fragment value for the host's X25519 key: unpadded base64url, so it survives URL handling. */
export function encodeHostKeyParam(publicKey: Uint8Array): string {
  return encodeBase64(publicKey).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeHostKeyParam(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  return decodeCanonicalBase64(`${value.replace(/-/g, "+").replace(/_/g, "/")}=`, 32);
}

/** The path the host answers E2EE handshakes on. Under `/ws` so the dev proxy forwards it unchanged. */
export const E2EE_SOCKET_PATH = "/ws/e2ee";
