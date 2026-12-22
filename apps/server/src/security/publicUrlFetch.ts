// 职责：公网只读 HTTP 抓取的 SSRF 校验、Referer 候选与逐跳安全重定向封装。
// 边界：仅用于公网只读抓取，禁止替换允许本机/Tailnet 同源地址的 `McpServerIcons.ts`。
// 依赖：复用 `@n9tools/shared/hostClassification`；经注入的 `HttpClient` 与解析器执行，不直连全局 `fetch`。
// 不变量：仅放行 `http:`/`https:` 且无 userinfo，每一跳均校全部解析 IP；任一非公网或协议降级立即 fail-closed。
// oxlint-disable-next-line effecttsgo/node-builtin-import -- SSRF DNS validation requires Node's all-record resolver.
import * as NodeDnsPromises from "node:dns/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- IP classification relies on NodeNet.isIP and BlockList subnet matching.
import * as NodeNet from "node:net";

import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
  normalizeHostname,
} from "@n9tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { parse } from "tldts";

export const PublicUrlFetchErrorReason = Schema.Literals([
  "invalid_url",
  "blocked_host",
  "blocked_ip",
  "dns_failed",
  "too_many_redirects",
  "protocol_downgrade",
  "http_status",
  "content_type",
  "body_too_large",
  "network",
]);

export type PublicUrlFetchErrorReason = typeof PublicUrlFetchErrorReason.Type;

export class PublicUrlFetchError extends Schema.TaggedError<PublicUrlFetchError>()(
  "PublicUrlFetchError",
  {
    reason: PublicUrlFetchErrorReason,
    url: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.reason} (${this.url}): ${this.detail}`;
  }
}

export type AddressResolver = (
  hostname: string,
) => Effect.Effect<ReadonlyArray<string>, PublicUrlFetchError>;

export interface FetchPublicWithHopValidationOptions {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly maxRedirects?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly allowedContentTypePrefixes?: ReadonlyArray<string> | undefined;
  readonly resolveAddresses?: AddressResolver | undefined;
}

export interface FetchPublicResult {
  readonly url: string;
  readonly status: number;
  readonly contentType: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly redirectCount: number;
}

export const DEFAULT_MAX_REDIRECTS = 3;
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
export const SENSITIVE_REDIRECT_HEADERS = [
  "authorization",
  "cookie",
  "proxy-authorization",
] as const;

const SENSITIVE_HEADER_SET: ReadonlySet<string> = new Set(SENSITIVE_REDIRECT_HEADERS);
const BLOCKED_INTERNAL_SUFFIXES = [".internal", ".localdomain"] as const;

// Covers RFC 1122/1918/2544/3927/5737/5771/6598/6890/7526 and 240.0.0.0/4 (incl. broadcast).
const BLOCKED_IPV4 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  BLOCKED_IPV4.addSubnet(network, prefix, "ipv4");
}

const IPV4_MAPPED_IPV6 = new NodeNet.BlockList();
IPV4_MAPPED_IPV6.addSubnet("::ffff:0:0", 96, "ipv6");

const NAT64_IPV6 = new NodeNet.BlockList();
NAT64_IPV6.addSubnet("64:ff9b::", 96, "ipv6");

const GLOBAL_UNICAST_IPV6 = new NodeNet.BlockList();
GLOBAL_UNICAST_IPV6.addSubnet("2000::", 3, "ipv6");

const BLOCKED_IPV6 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["::", 96],
  ["::ffff:0:0:0", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 32],
  ["2001:2::", 48],
  ["2001:10::", 28],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED_IPV6.addSubnet(network, prefix, "ipv6");
}

const embeddedIpv4FromTrailing32Bits = (address: string): string | undefined => {
  const dotted = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(address);
  if (dotted?.[1] !== undefined) {
    return NodeNet.isIPv4(dotted[1]) ? dotted[1] : undefined;
  }
  const halves = address.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    return undefined;
  }
  const groups = [...head, ...Array.from({ length: missing }, () => "0"), ...tail].map((part) =>
    Number.parseInt(part, 16),
  );
  const high = groups[6];
  const low = groups[7];
  if (high === undefined || low === undefined || Number.isNaN(high) || Number.isNaN(low)) {
    return undefined;
  }
  return `${(high >>> 8) & 0xff}.${high & 0xff}.${(low >>> 8) & 0xff}.${low & 0xff}`;
};

export const isBlockedPublicIp = (ip: string): boolean => {
  const normalized = normalizeHostname(ip.trim());
  // Zone identifiers (e.g. fe80::1%eth0) select local interfaces and are never public targets.
  if (normalized.length === 0 || normalized.includes("%")) return true;
  if (
    isLocalLoopbackHost(normalized) ||
    isSharedAddressSpaceHost(normalized) ||
    isTailnetHost(normalized) ||
    isPrivateNetworkHost(normalized)
  ) {
    return true;
  }
  const family = NodeNet.isIP(normalized);
  if (family === 0) return true;
  if (family === 4) return BLOCKED_IPV4.check(normalized, "ipv4");
  if (IPV4_MAPPED_IPV6.check(normalized, "ipv6")) {
    return BLOCKED_IPV4.check(normalized, "ipv6");
  }
  if (NAT64_IPV6.check(normalized, "ipv6")) {
    const embedded = embeddedIpv4FromTrailing32Bits(normalized);
    return embedded === undefined || BLOCKED_IPV4.check(embedded, "ipv4");
  }
  return !GLOBAL_UNICAST_IPV6.check(normalized, "ipv6") || BLOCKED_IPV6.check(normalized, "ipv6");
};

const isBlockedInternalHostname = (hostname: string): boolean =>
  isLocalLoopbackHost(hostname) ||
  isTailnetHost(hostname) ||
  isPrivateNetworkHost(hostname) ||
  hostname === "metadata.google.internal" ||
  hostname === "host.docker.internal" ||
  BLOCKED_INTERNAL_SUFFIXES.some(
    (suffix) => hostname === suffix.slice(1) || hostname.endsWith(suffix),
  );

const defaultResolveAddresses = Effect.fn("publicUrlFetch.resolveAddresses")(function* (
  hostname: string,
) {
  const entries = yield* Effect.tryPromise({
    try: () => NodeDnsPromises.lookup(hostname, { all: true, verbatim: true }),
    catch: (cause) =>
      new PublicUrlFetchError({
        reason: "dns_failed",
        url: hostname,
        detail: `Failed to resolve host "${hostname}".`,
        cause,
      }),
  });
  return entries.map((entry) => entry.address);
});

export const assertPublicUrl = Effect.fn("publicUrlFetch.assertPublicUrl")(function* (
  rawUrl: string,
  resolveAddresses?: AddressResolver | undefined,
) {
  if (!URL.canParse(rawUrl)) {
    return yield* new PublicUrlFetchError({
      reason: "invalid_url",
      url: rawUrl,
      detail: "URL could not be parsed.",
    });
  }
  const url = new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return yield* new PublicUrlFetchError({
      reason: "invalid_url",
      url: url.href,
      detail: `Unsupported protocol "${url.protocol}".`,
    });
  }
  if (url.username !== "" || url.password !== "") {
    return yield* new PublicUrlFetchError({
      reason: "invalid_url",
      url: url.href,
      detail: "URLs with embedded credentials are not allowed.",
    });
  }
  const rawHostname = url.hostname;
  if (rawHostname.endsWith("..")) {
    return yield* new PublicUrlFetchError({
      reason: "blocked_host",
      url: url.href,
      detail: `Host "${rawHostname}" is not allowed.`,
    });
  }
  const hostname = normalizeHostname(rawHostname);
  if (hostname.length === 0 || hostname.includes("%")) {
    return yield* new PublicUrlFetchError({
      reason: "blocked_host",
      url: url.href,
      detail: `Host "${rawHostname}" is not allowed.`,
    });
  }
  if (NodeNet.isIP(hostname) !== 0) {
    if (isBlockedPublicIp(hostname)) {
      return yield* new PublicUrlFetchError({
        reason: "blocked_ip",
        url: url.href,
        detail: `IP address "${hostname}" is not publicly routable.`,
      });
    }
    return url;
  }
  if (isBlockedInternalHostname(hostname)) {
    return yield* new PublicUrlFetchError({
      reason: "blocked_host",
      url: url.href,
      detail: `Internal host "${hostname}" is not allowed.`,
    });
  }
  const resolver = resolveAddresses ?? defaultResolveAddresses;
  const addresses = yield* resolver(hostname);
  if (addresses.length === 0) {
    return yield* new PublicUrlFetchError({
      reason: "dns_failed",
      url: url.href,
      detail: `Host "${hostname}" resolved to no addresses.`,
    });
  }
  for (const address of addresses) {
    if (isBlockedPublicIp(address)) {
      return yield* new PublicUrlFetchError({
        reason: "blocked_ip",
        url: url.href,
        detail: `Host "${hostname}" resolved to blocked address "${address}".`,
      });
    }
  }
  return url;
});

export const buildImageRefererCandidates = (rawUrl: string): ReadonlyArray<string> => {
  if (!URL.canParse(rawUrl)) return [];
  const url = new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") return [];
  const candidates = [`${url.origin}/`];
  const { domain, isIcann, isPrivate } = parse(url.hostname, { allowPrivateDomains: true });
  if (
    domain !== null &&
    (isIcann || isPrivate) &&
    normalizeHostname(domain) !== normalizeHostname(url.hostname)
  ) {
    candidates.push(`${url.protocol}//${domain}/`);
  }
  candidates.push("");
  return [...new Set(candidates)];
};

const stripSensitiveHeaders = (
  headers: Readonly<Record<string, string>>,
): Record<string, string> => {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_HEADER_SET.has(key.toLowerCase())) {
      next[key] = value;
    }
  }
  return next;
};

const readCapped = <E>(body: Stream.Stream<Uint8Array, E>, limit: number) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        if (size <= limit) chunks.push(chunk);
        return size <= limit;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (size > limit) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      }),
    );
  });

export const fetchPublicWithHopValidation = Effect.fn(
  "publicUrlFetch.fetchPublicWithHopValidation",
)(function* (options: FetchPublicWithHopValidationOptions) {
  const http = yield* HttpClient.HttpClient;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_MAX_BYTES);
  let currentUrl = yield* assertPublicUrl(options.url, options.resolveAddresses);
  let currentHeaders: Record<string, string> = { ...(options.headers ?? {}) };

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = yield* http
      .execute(HttpClientRequest.get(currentUrl.toString(), { headers: currentHeaders }))
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.mapError(
          (cause) =>
            new PublicUrlFetchError({
              reason: "network",
              url: currentUrl.href,
              detail: `HTTP request failed for "${currentUrl.href}".`,
              cause,
            }),
        ),
      );
    const discard = readCapped(response.stream, 0).pipe(Effect.ignore);
    const location = response.headers.location;
    if (response.status >= 300 && response.status < 400 && location !== undefined && location !== "") {
      yield* discard;
      if (hop >= maxRedirects) {
        return yield* new PublicUrlFetchError({
          reason: "too_many_redirects",
          url: currentUrl.href,
          detail: `Exceeded maximum redirect count (${maxRedirects}).`,
        });
      }
      if (!URL.canParse(location, currentUrl.href)) {
        return yield* new PublicUrlFetchError({
          reason: "invalid_url",
          url: location,
          detail: `Invalid redirect location "${location}" from "${currentUrl.href}".`,
        });
      }
      const candidate = new URL(location, currentUrl.href);
      if (currentUrl.protocol === "https:" && candidate.protocol === "http:") {
        return yield* new PublicUrlFetchError({
          reason: "protocol_downgrade",
          url: candidate.href,
          detail: `Refused protocol downgrade from "${currentUrl.href}" to "${candidate.href}".`,
        });
      }
      const nextUrl = yield* assertPublicUrl(candidate.href, options.resolveAddresses);
      if (nextUrl.origin !== currentUrl.origin) {
        currentHeaders = stripSensitiveHeaders(currentHeaders);
      }
      currentUrl = nextUrl;
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      yield* discard;
      return yield* new PublicUrlFetchError({
        reason: "http_status",
        url: currentUrl.href,
        detail: `Unexpected HTTP status ${response.status}.`,
      });
    }

    const rawContentType = response.headers["content-type"] ?? "";
    const contentType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
    const allowedPrefixes = options.allowedContentTypePrefixes;
    if (
      allowedPrefixes !== undefined &&
      allowedPrefixes.length > 0 &&
      !allowedPrefixes.some((prefix) => contentType.startsWith(prefix.toLowerCase()))
    ) {
      yield* discard;
      return yield* new PublicUrlFetchError({
        reason: "content_type",
        url: currentUrl.href,
        detail: `Disallowed content type "${contentType || "(missing)"}".`,
      });
    }

    const declaredLength = response.headers["content-length"];
    if (declaredLength !== undefined) {
      const parsedLength = Number(declaredLength.trim());
      if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
        yield* discard;
        return yield* new PublicUrlFetchError({
          reason: "body_too_large",
          url: currentUrl.href,
          detail: `Response content-length ${parsedLength} exceeded limit ${maxBytes}.`,
        });
      }
    }

    const bytes = yield* readCapped(response.stream, maxBytes).pipe(
      Effect.mapError(
        (cause) =>
          new PublicUrlFetchError({
            reason: "network",
            url: currentUrl.href,
            detail: `Failed to read response body from "${currentUrl.href}".`,
            cause,
          }),
      ),
    );
    if (bytes === undefined) {
      return yield* new PublicUrlFetchError({
        reason: "body_too_large",
        url: currentUrl.href,
        detail: `Response body exceeded limit ${maxBytes}.`,
      });
    }

    return {
      url: currentUrl.href,
      status: response.status,
      contentType,
      headers: { ...response.headers },
      body: bytes,
      redirectCount: hop,
    } satisfies FetchPublicResult;
  }

  return yield* new PublicUrlFetchError({
    reason: "too_many_redirects",
    url: currentUrl.href,
    detail: `Exceeded maximum redirect count (${maxRedirects}).`,
  });
});
