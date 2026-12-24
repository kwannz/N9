// 职责：探测中转站/自定义端点的 `/models`，把发现的模型整理成契约结果。
// 边界：本模块负责 URL 归一化、实例凭据读取与一次 HTTP 探测；不写设置、不启动 Pi。
// 不变量：origin 与实例已存 Base URL 不一致时零 fetch 拒绝；认证头按协议组装且调用方不能覆盖；
// 任何错误 message 都先经密钥脱敏；重定向一律失败。

import {
  type DiscoverProviderModelsInput,
  type DiscoverProviderModelsResult,
  DiscoverProviderModelsError,
  type DiscoveredRelayModel,
  isSecretReference,
  PROVIDER_RELAY_DISCOVERY_MAX_URL_LENGTH,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderRelayDiscoveryProtocol,
  type SecretReference,
  type ServerSettings,
} from "@n9tools/contracts";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Undici from "undici";

import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";

import { loadUndici } from "../outboundHttp.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export const RELAY_MODEL_DISCOVERY_TIMEOUT_MS = 10_000;
export const MAX_DISCOVERY_RESPONSE_BYTES = 4 * 1024 * 1024;
export const ANTHROPIC_VERSION = "2023-06-01";

const MAX_DISCOVERED_RELAY_MODELS = 2_000;
const REDACTED = "[REDACTED]";

/** 已知的端点后缀：粘贴完整地址时剥掉它们，避免拼出 `/v1/models/models`。 */
const KNOWN_ENDPOINT_SUFFIXES = [
  "/models",
  "/chat/completions",
  "/messages",
  "/responses",
] as const;
const VERSION_SEGMENT_IN_PATH = /(?:^|\/)v\d+[a-z]*\d*(?=\/|$)/iu;
const CLOUDFLARE_GATEWAY_HOSTNAME = "gateway.ai.cloudflare.com";
const CLOUDFLARE_GATEWAY_ANTHROPIC_PATH = /^\/v1\/[^/]+\/[^/]+\/anthropic$/iu;

/** 认证头由协议装配；自定义头不能顶替或叠加它们。 */
const RESERVED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "anthropic-version",
  "cookie",
  "proxy-authorization",
]);

const ANTHROPIC_BEARER_FALLBACK_STATUSES: ReadonlySet<number> = new Set([401, 403]);

const N9RelayInstanceSettings = Schema.Struct({
  baseUrl: Schema.optionalKey(Schema.String),
  apiKey: Schema.optionalKey(Schema.Unknown),
});

const decodeN9RelayInstanceSettings = Schema.decodeUnknownOption(N9RelayInstanceSettings);
const decodeJsonBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface RelayModelsEndpoint {
  /** 去掉端点后缀后的 API 根地址。 */
  readonly normalizedBaseUrl: string;
  /** `/models` 探测地址。 */
  readonly endpointUrl: string;
}

const normalizeEndpointPathname = (pathname: string, stripAnthropicVersion: boolean): string => {
  let end = pathname.length;
  const trimTrailingSlashes = () => {
    while (end > 0 && pathname.charCodeAt(end - 1) === 47) end -= 1;
  };
  trimTrailingSlashes();
  if (end === 0) return "/";
  for (;;) {
    let strippedSuffix = false;
    for (const suffix of KNOWN_ENDPOINT_SUFFIXES) {
      if (end < suffix.length) continue;
      if (pathname.slice(end - suffix.length, end).toLowerCase() !== suffix) continue;
      end -= suffix.length;
      trimTrailingSlashes();
      strippedSuffix = true;
      break;
    }
    if (strippedSuffix) continue;
    if (stripAnthropicVersion && end >= 3 && pathname.slice(end - 3, end).toLowerCase() === "/v1") {
      end -= 3;
      if (end === 0) return "/";
      continue;
    }
    break;
  }
  return end === 0 ? "/" : pathname.slice(0, end);
};

const parseIpv4 = (host: string): readonly [number, number, number, number] | undefined => {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const octets: Array<number> = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
};

const isBlockedMetadataIpv4 = (octets: readonly [number, number, number, number]): boolean =>
  // 169.254.0.0/16 覆盖云厂商 link-local 元数据地址（169.254.169.254、169.254.170.2 等）。
  (octets[0] === 169 && octets[1] === 254) ||
  (octets[0] === 100 && octets[1] === 100 && octets[2] === 100 && octets[3] === 200);

const isBlockedIpv4 = (octets: readonly [number, number, number, number]): boolean =>
  octets[0] === 0 || isBlockedMetadataIpv4(octets);

const ipv4FromHextets = (high: number, low: number): string =>
  `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;

const parseIpv6Hextets = (host: string): ReadonlyArray<number> | undefined => {
  if (!host.includes(":")) return undefined;
  const zoneIndex = host.indexOf("%");
  let normalized = zoneIndex === -1 ? host : host.slice(0, zoneIndex);
  const lastColon = normalized.lastIndexOf(":");
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes(".")) {
    const ipv4 = parseIpv4(tail);
    if (ipv4 === undefined) return undefined;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const parsePart = (part: string): ReadonlyArray<number> | undefined => {
    if (part.length === 0) return [];
    const hextets: Array<number> = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/iu.test(group)) return undefined;
      hextets.push(Number.parseInt(group, 16));
    }
    return hextets;
  };
  const compressed = normalized.split("::");
  if (compressed.length > 2) return undefined;
  if (compressed.length === 2) {
    const head = parsePart(compressed[0]!);
    const tailHextets = parsePart(compressed[1]!);
    if (head === undefined || tailHextets === undefined) return undefined;
    if (head.length + tailHextets.length >= 8) return undefined;
    const zeros = new Array<number>(8 - head.length - tailHextets.length).fill(0);
    return [...head, ...zeros, ...tailHextets];
  }
  const hextets = parsePart(normalized);
  return hextets !== undefined && hextets.length === 8 ? hextets : undefined;
};

const ipv4FromEmbeddedIpv6 = (host: string): string | undefined => {
  const hextets = parseIpv6Hextets(host);
  if (hextets === undefined) return undefined;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return ipv4FromHextets(h6, h7);
  }
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return ipv4FromHextets(h6, h7);
  }
  if (
    h0 === 0x0064 &&
    h1 === 0xff9b &&
    ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 1)
  ) {
    return ipv4FromHextets(h6, h7);
  }
  if (h0 === 0x2002) return ipv4FromHextets(h1, h2);
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    !(h6 === 0 && (h7 === 0 || h7 === 1))
  ) {
    return ipv4FromHextets(h6, h7);
  }
  return undefined;
};

const unbracketHostname = (rawHostname: string): string => {
  const lower = rawHostname.trim().toLowerCase();
  return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
};

const AWS_IPV6_METADATA_HEXTETS: ReadonlyArray<number> = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254];

const isAwsIpv6Metadata = (hextets: ReadonlyArray<number>): boolean =>
  hextets.length === AWS_IPV6_METADATA_HEXTETS.length &&
  AWS_IPV6_METADATA_HEXTETS.every((part, index) => hextets[index] === part);

export const isBlockedMetadataHost = (rawHostname: string): boolean => {
  const withoutTrailingDots = unbracketHostname(rawHostname).replace(/\.+$/u, "");
  if (withoutTrailingDots === "metadata.google.internal") return true;
  const ipv4 = ipv4FromEmbeddedIpv6(withoutTrailingDots) ?? withoutTrailingDots;
  const octets = parseIpv4(ipv4);
  if (octets !== undefined && isBlockedIpv4(octets)) return true;
  const hextets = parseIpv6Hextets(withoutTrailingDots);
  if (hextets !== undefined) {
    if (hextets.every((part) => part === 0)) return true;
    // AWS IPv6 元数据按 hextets 判等，非规范缩写/补齐写法都不能绕过。
    if (isAwsIpv6Metadata(hextets)) return true;
    const first = hextets[0] ?? 0;
    // 只封 IPv6 link-local 与未指定地址；普通 ULA、回环 ::1 允许自托管端点使用。
    if ((first & 0xffc0) === 0xfe80) return true;
  }
  return false;
};

export interface ResolvedAddress {
  readonly address: string;
  readonly family: number;
}

const normalizeLookupResult = (result: unknown): ReadonlyArray<ResolvedAddress> => {
  const entries = Array.isArray(result) ? result : [result];
  const addresses: Array<ResolvedAddress> = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as { readonly address?: unknown; readonly family?: unknown };
    if (typeof record.address !== "string" || record.address.length === 0) continue;
    addresses.push({
      address: record.address,
      family:
        typeof record.family === "number" ? record.family : record.address.includes(":") ? 6 : 4,
    });
  }
  return addresses;
};

export type PinnedAddressErrorReason = "lookup_failed" | "no_addresses" | "blocked_address";

// oxlint-disable-next-line effecttsgo/extends-native-error -- 共享给非 Effect 适配边界的解析错误，调用方会映射到各自失败类型。
export class PinnedAddressError extends Error {
  readonly reason: PinnedAddressErrorReason;

  constructor(
    reason: PinnedAddressErrorReason,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = "PinnedAddressError";
    this.reason = reason;
  }
}

export interface ResolvePinnedAddressesInput {
  readonly hostname: string;
  readonly lookup?: typeof NodeDnsPromises.lookup | undefined;
}

/** 解析域名并校验全部答案：任何元数据/链路本地/未指定地址都拒绝，失败抛 PinnedAddressError。 */
export const resolvePinnedAddresses = async (
  input: ResolvePinnedAddressesInput,
): Promise<ReadonlyArray<ResolvedAddress>> => {
  const lookupFn = input.lookup ?? NodeDnsPromises.lookup;
  let raw: unknown;
  try {
    raw = await lookupFn(input.hostname, { all: true, verbatim: true });
  } catch (cause) {
    const detail =
      cause instanceof Error && cause.message.trim().length > 0 ? cause.message : String(cause);
    throw new PinnedAddressError("lookup_failed", detail, { cause });
  }
  const addresses = normalizeLookupResult(raw);
  if (addresses.length === 0) {
    throw new PinnedAddressError("no_addresses", "DNS lookup returned no addresses.");
  }
  if (addresses.some((entry) => isBlockedMetadataHost(entry.address))) {
    throw new PinnedAddressError(
      "blocked_address",
      "The endpoint hostname resolves to a blocked metadata address.",
    );
  }
  return addresses;
};

/** 把已校验的地址钉进连接器：net.connect 只拿这些 IP，不再触发第二次 DNS 解析。 */
const makePinnedAgent = (addresses: ReadonlyArray<ResolvedAddress>): Undici.Agent => {
  const pinnedLookup = ((
    _hostname: string,
    lookupOptions: { readonly all?: boolean } | undefined,
    callback: (...args: unknown[]) => void,
  ) => {
    if (addresses.length === 0) {
      callback(new Error("DNS lookup returned no addresses"));
      return;
    }
    if (lookupOptions?.all === true) {
      callback(
        null,
        addresses.map((entry) => ({ address: entry.address, family: entry.family })),
      );
      return;
    }
    const first = addresses[0]!;
    callback(null, first.address, first.family);
  }) as unknown as NodeNet.LookupFunction;
  return new (loadUndici().Agent)({ connect: { lookup: pinnedLookup } });
};

interface PinnedFetch {
  readonly fetch: typeof globalThis.fetch;
  readonly destroy: () => Promise<void>;
}

/** 构造绑定已校验地址的 undici fetch；调用方负责通过 destroy 释放连接池。 */
const makePinnedFetch = (addresses: ReadonlyArray<ResolvedAddress>): PinnedFetch => {
  const agent = makePinnedAgent(addresses);
  const pinnedFetch = ((
    input: Parameters<typeof Undici.fetch>[0],
    init?: Parameters<typeof Undici.fetch>[1],
  ) =>
    loadUndici().fetch(input, { ...init, dispatcher: agent } as Parameters<
      typeof Undici.fetch
    >[1])) as unknown as typeof globalThis.fetch;
  return {
    fetch: pinnedFetch,
    destroy: async () => {
      await agent.destroy().catch(() => {});
    },
  };
};

/** 在执行期内注入 pinned fetch，并在成功、失败或中断时都释放 Agent。 */
export const withPinnedFetch = <A, E, R>(
  addresses: ReadonlyArray<ResolvedAddress>,
  use: (fetch: typeof globalThis.fetch) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const pinned = makePinnedFetch(addresses);
    return use(pinned.fetch).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          await pinned.destroy();
        }),
      ),
    );
  });

export const isIpLiteralHostname = (rawHostname: string): boolean => {
  const host = unbracketHostname(rawHostname).replace(/\.+$/u, "");
  return parseIpv4(host) !== undefined || parseIpv6Hextets(host) !== undefined;
};

/**
 * 归一化端点并推导 `/models` 地址；只收无 query 的 http(s) 地址。
 * Anthropic 会自己补 `/v1/messages`，所以其 `normalizedBaseUrl` 剥掉尾部 `/v1`，
 * 与 `normalizeN9HarnessBaseUrl` 保持同一套端点身份，且三种协议均严格幂等。
 */
export function resolveRelayModelsEndpoint(
  baseUrl: string,
  protocol: ProviderRelayDiscoveryProtocol = "openai-chat",
): RelayModelsEndpoint | undefined {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0 || trimmed.length > PROVIDER_RELAY_DISCOVERY_MAX_URL_LENGTH) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username.length > 0 || url.password.length > 0) return undefined;
  if (url.hostname.length === 0) return undefined;
  if (isBlockedMetadataHost(url.hostname)) return undefined;
  // 查询串不是端点身份的一部分：允许它会让同一个端点多出无穷种写法。
  if (url.search.length > 0) return undefined;

  const stripAnthropicVersion = protocol === "anthropic";
  // 单次线性扫描剥到不动点：既兼容粘贴来的完整端点地址，也保证剥完后的地址再次归一化不变。
  const pathname = normalizeEndpointPathname(url.pathname, stripAnthropicVersion);
  const cloudflareGatewayAnthropic =
    stripAnthropicVersion &&
    url.hostname.toLowerCase() === CLOUDFLARE_GATEWAY_HOSTNAME &&
    CLOUDFLARE_GATEWAY_ANTHROPIC_PATH.test(pathname);
  // 路径里已有版本段（包括 Cloudflare AI Gateway 的 `/v1/<acct>/<gw>/openai`）时不再追加 `/v1`；
  // CF Gateway 的 `/anthropic` 是提供商段，仍需补上 Anthropic 自身的 `/v1`。
  const basePath =
    VERSION_SEGMENT_IN_PATH.test(pathname) && !cloudflareGatewayAnthropic
      ? pathname
      : `${pathname === "/" ? "" : pathname}/v1`;
  const origin = url.origin;
  const normalizedPath = stripAnthropicVersion ? pathname : basePath;
  return {
    normalizedBaseUrl: `${origin}${normalizedPath === "/" ? "" : normalizedPath}`,
    endpointUrl: `${origin}${basePath}/models`,
  };
}

const originOf = (value: string): string | undefined => {
  try {
    return new URL(value.trim()).origin;
  } catch {
    return undefined;
  }
};

/**
 * 密钥脱敏：先替换已知密钥原文与它的 URL 编码形式，再按常见令牌形态清洗。
 * 认证信息不得出现在错误 message 与日志里，调用方也不需要看到它。
 */
export function redactRelayCredentials(message: string, secret?: string): string {
  let redacted = message;
  if (secret !== undefined && secret.length > 0) {
    redacted = redacted.split(secret).join(REDACTED);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) redacted = redacted.split(encoded).join(REDACTED);
  }
  return redacted
    .replace(
      /\b(bearer|basic)\s+[^\s"',;}]+/giu,
      (_match, scheme: string) => `${scheme} ${REDACTED}`,
    )
    .replace(/\bsk-[A-Za-z0-9._-]+/gu, REDACTED)
    .replace(
      /([?&](?:key|api[_-]?key|access[_-]?token|token)=)[^&#\s"',;})]+/giu,
      (_match, prefix: string) => `${prefix}${REDACTED}`,
    )
    .replace(
      /\b(api[_-]?key|x-api-key|authorization|access[_-]?token|token)(\s*[:=]\s*)(?!["']?(?:bearer|basic)\b)(?!["']?\[REDACTED\])["']?[^\s"',;}]+/giu,
      (_match, name: string) => `${name}: ${REDACTED}`,
    );
}

const failure = (
  reason: DiscoverProviderModelsError["reason"],
  message: string,
  options: { readonly secret?: string | undefined; readonly status?: number | undefined } = {},
) =>
  new DiscoverProviderModelsError({
    reason,
    message: redactRelayCredentials(message, options.secret),
    ...(options.status === undefined ? {} : { status: options.status }),
  });

const causeDescription = (cause: unknown): string => {
  if (cause instanceof Error && cause.message.trim().length > 0) return cause.message;
  return "the request failed before the endpoint answered";
};

/** 实例上可用的凭证来源：n9 读 config，claudeAgent/codex 读环境变量。 */
interface RelayInstanceCredentialSource {
  readonly baseUrl: string | undefined;
  readonly apiKey: string | SecretReference | undefined;
}

const firstDefined = <A>(values: ReadonlyArray<A | undefined>): A | undefined =>
  values.find((value) => value !== undefined);

const envValue = (
  instance: ProviderInstanceConfig,
  names: ReadonlyArray<string>,
): string | SecretReference | undefined => {
  const environment = instance.environment ?? [];
  for (const name of names) {
    const variable = environment.findLast((entry) => entry.name === name);
    if (variable === undefined) continue;
    // 空白值等于没配：不能让它阻断后面的回退候选。
    const value =
      typeof variable.value === "string" ? variable.value.trim() || undefined : variable.value;
    if (value !== undefined) return value;
  }
  return undefined;
};

const envString = (
  instance: ProviderInstanceConfig,
  names: ReadonlyArray<string>,
): string | undefined => {
  const value = envValue(instance, names);
  return typeof value === "string" ? value.trim() || undefined : undefined;
};

/** 只认已保存的凭证字段；未知驱动的实例按“没有密钥”处理，不猜测。 */
export function relayInstanceCredentialSource(
  instance: ProviderInstanceConfig,
): RelayInstanceCredentialSource {
  switch (String(instance.driver)) {
    case "n9": {
      const decoded = decodeN9RelayInstanceSettings(instance.config);
      if (Option.isNone(decoded)) return { baseUrl: undefined, apiKey: undefined };
      const apiKey = decoded.value.apiKey;
      return {
        baseUrl: decoded.value.baseUrl?.trim() || undefined,
        apiKey: isSecretReference(apiKey)
          ? apiKey
          : typeof apiKey === "string"
            ? apiKey
            : undefined,
      };
    }
    case "claudeAgent":
      return {
        baseUrl: envString(instance, ["ANTHROPIC_BASE_URL"]),
        apiKey: firstDefined([
          envValue(instance, ["ANTHROPIC_AUTH_TOKEN"]),
          envValue(instance, ["ANTHROPIC_API_KEY"]),
        ]),
      };
    case "codex":
      return {
        baseUrl: envString(instance, ["OPENAI_BASE_URL"]),
        apiKey: envValue(instance, ["OPENAI_API_KEY"]),
      };
    default:
      return { baseUrl: undefined, apiKey: undefined };
  }
}

const instanceById = (
  settings: Pick<ServerSettings, "providerInstances">,
  instanceId: ProviderInstanceId,
): ProviderInstanceConfig | undefined =>
  Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;

const resolveCredential = Effect.fn("relayModelDiscovery.resolveCredential")(function* (
  value: string | SecretReference | undefined,
) {
  if (value === undefined) return undefined;
  if (!isSecretReference(value)) return value.trim() || undefined;
  const resolver = yield* SecretResolver.SecretResolver;
  const [secret] = yield* resolver.read([value]);
  return secret?.trim() || undefined;
});

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readLabel = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const readCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const firstString = (
  record: Readonly<Record<string, unknown>>,
  keys: ReadonlyArray<string>,
): string | undefined => firstDefined(keys.map((key) => readLabel(record[key])));

const firstCount = (
  record: Readonly<Record<string, unknown>>,
  keys: ReadonlyArray<string>,
): number | undefined => firstDefined(keys.map((key) => readCount(record[key])));

const firstBoolean = (
  record: Readonly<Record<string, unknown>>,
  keys: ReadonlyArray<string>,
): boolean | undefined => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  return undefined;
};

/** 兼容 `{data}` 与 `{models}`，按输入顺序去重；没有列表时返回 undefined。 */
export function parseDiscoveredRelayModels(
  body: unknown,
): ReadonlyArray<DiscoveredRelayModel> | undefined {
  if (!isRecord(body)) return undefined;
  const list = Array.isArray(body["data"])
    ? body["data"]
    : Array.isArray(body["models"])
      ? body["models"]
      : undefined;
  if (list === undefined) return undefined;
  const seen = new Set<string>();
  const models: Array<DiscoveredRelayModel> = [];
  for (const entry of list) {
    if (models.length >= MAX_DISCOVERED_RELAY_MODELS) break;
    if (!isRecord(entry)) continue;
    const id = firstString(entry, ["id", "name", "model"]);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const label = firstString(entry, ["display_name", "displayName", "label", "title"]);
    const ownedBy = firstString(entry, ["owned_by", "ownedBy"]);
    // `max_context_window` only stands in when no current window is declared; an explicit null stays unknown.
    const contextWindow =
      firstCount(entry, ["context_length", "context_window", "contextWindow"]) ??
      (Object.hasOwn(entry, "context_window")
        ? undefined
        : firstCount(entry, ["max_context_window"]));
    const maxTokens = firstCount(entry, ["max_tokens", "max_output_tokens", "maxTokens"]);
    const supportsTextGeneration = firstBoolean(entry, [
      "supportsTextGeneration",
      "supports_text_generation",
    ]);
    models.push({
      id,
      ...(label === undefined || label === id ? {} : { label }),
      ...(ownedBy === undefined ? {} : { ownedBy }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(supportsTextGeneration === undefined ? {} : { supportsTextGeneration }),
    });
  }
  return models;
}

const DEEPSEEK_ANTHROPIC_MODELS: ReadonlyArray<DiscoveredRelayModel> = [
  { id: "deepseek-flash[1m]", contextWindow: 1_000_000 },
  { id: "deepseek-flash" },
  { id: "deepseek-v4-pro" },
];

export function enrichDiscoveredRelayModels(
  models: ReadonlyArray<DiscoveredRelayModel>,
  context: {
    readonly hostname?: string | undefined;
    readonly protocol: ProviderRelayDiscoveryProtocol;
  },
): ReadonlyArray<DiscoveredRelayModel> {
  const hostname = context.hostname?.trim().toLowerCase().replace(/\.+$/u, "");
  if (
    context.protocol !== "anthropic" ||
    !(hostname === "api.deepseek.com" || hostname?.endsWith(".deepseek.com"))
  ) {
    return models;
  }
  const discoveredById = new Map<string, DiscoveredRelayModel>();
  for (const model of models) {
    const key = model.id.toLowerCase();
    if (!discoveredById.has(key)) discoveredById.set(key, model);
  }
  const official = DEEPSEEK_ANTHROPIC_MODELS.map((model) => {
    const discovered = discoveredById.get(model.id.toLowerCase());
    return discovered === undefined ? model : { ...discovered, ...model };
  });
  const seen = new Set(DEEPSEEK_ANTHROPIC_MODELS.map((model) => model.id.toLowerCase()));
  const extras: Array<DiscoveredRelayModel> = [];
  for (const model of models) {
    const key = model.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    extras.push(model);
  }
  return [...official, ...extras].slice(0, MAX_DISCOVERED_RELAY_MODELS);
}

const statusFailureReason = (status: number): DiscoverProviderModelsError["reason"] =>
  status === 401
    ? "unauthorized"
    : status === 403
      ? "forbidden"
      : status === 404
        ? "not_found"
        : status === 429
          ? "rate_limited"
          : "upstream_error";

const statusFailure = (status: number, secret: string): DiscoverProviderModelsError => {
  const reason = statusFailureReason(status);
  const message =
    reason === "unauthorized"
      ? "The endpoint rejected the API key (HTTP 401). Check the key in the instance settings."
      : reason === "forbidden"
        ? "The endpoint refused this key (HTTP 403)."
        : reason === "not_found"
          ? "The endpoint has no /models route (HTTP 404)."
          : reason === "rate_limited"
            ? "The endpoint is rate limiting model discovery (HTTP 429). Try again later."
            : `The endpoint failed model discovery (HTTP ${status}).`;
  return failure(reason, message, { secret, status });
};

/** 认证头永远由协议装配：自定义头只补充非敏感字段。 */
export function relayDiscoveryRequestHeaders(input: {
  readonly protocol: ProviderRelayDiscoveryProtocol;
  readonly apiKey: string;
  readonly customHeaders?: Readonly<Record<string, string>> | undefined;
  readonly bearerFallback?: boolean;
}): Record<string, string> {
  const headers = new Map<string, string>();
  for (const [name, value] of Object.entries(input.customHeaders ?? {})) {
    const key = name.trim().toLowerCase();
    if (key.length === 0 || RESERVED_HEADERS.has(key)) continue;
    headers.set(key, value);
  }
  headers.set("accept", "application/json");
  if (input.protocol === "anthropic" && input.bearerFallback !== true) {
    headers.set("x-api-key", input.apiKey);
    headers.set("anthropic-version", ANTHROPIC_VERSION);
  } else {
    headers.set("authorization", `Bearer ${input.apiKey}`);
    if (input.protocol === "anthropic") headers.set("anthropic-version", ANTHROPIC_VERSION);
  }
  return Object.fromEntries(headers);
}

export interface DiscoverProviderModelsOptions {
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly lookup?: typeof import("node:dns/promises").lookup | undefined;
}

/**
 * 探测一个中转站端点的模型列表。凭证优先级：显式 `apiKey` → 实例已存密钥；
 * 用实例密钥时，origin 必须与该实例保存的 Base URL 一致，否则不发请求。
 */
export const discoverProviderModels = Effect.fn("relayModelDiscovery.discover")(function* (
  input: DiscoverProviderModelsInput,
  options: DiscoverProviderModelsOptions = {},
) {
  const endpoint = resolveRelayModelsEndpoint(input.baseUrl, input.protocol);
  if (endpoint === undefined) {
    return yield* failure(
      "invalid_url",
      "The endpoint URL must be an absolute http(s) URL without embedded credentials or a query string.",
    );
  }

  const useDefaultFetch = options.fetch === undefined;
  const lookupFn = options.lookup ?? NodeDnsPromises.lookup;
  const timeoutMs = options.timeoutMs ?? RELAY_MODEL_DISCOVERY_TIMEOUT_MS;
  const endpointOrigin = originOf(endpoint.endpointUrl);

  let apiKey = input.apiKey?.trim() ?? "";
  if (apiKey.length === 0 && input.instanceId !== undefined) {
    const settings = yield* (yield* ServerSettingsService).getSettings.pipe(
      Effect.mapError(() =>
        failure(
          "missing_credentials",
          "Could not read this environment's provider settings, so the instance's credential is unavailable.",
        ),
      ),
    );
    const instance = instanceById(settings, input.instanceId);
    if (instance !== undefined) {
      const source = relayInstanceCredentialSource(instance);
      const hasStoredCredential =
        isSecretReference(source.apiKey) ||
        (typeof source.apiKey === "string" && source.apiKey.trim().length > 0);
      const savedOrigin = source.baseUrl === undefined ? undefined : originOf(source.baseUrl);
      // fail-closed：只要保存了地址或密钥，就要求两边都能解析出同一个 origin；
      // 缺地址、地址不可解析或跨源都在读取密钥之前拒绝。
      if (
        (source.baseUrl !== undefined || hasStoredCredential) &&
        (savedOrigin === undefined || savedOrigin !== endpointOrigin)
      ) {
        return yield* failure(
          "origin_mismatch",
          "The endpoint URL does not match the origin saved on this instance, so its key was not sent.",
        );
      }
      apiKey = (yield* resolveCredential(source.apiKey)) ?? "";
    }
  }
  if (apiKey.length === 0) {
    return yield* failure(
      "missing_credentials",
      "No API key is available. Provide one, or choose an instance that has a key saved.",
    );
  }

  // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Explicit abort() in Effect.ensuring must cancel the fetch and body stream on timeout, interruption, or failure.
  const controller = new AbortController();

  const cancelResponseBody = (response: Response): Effect.Effect<void> =>
    Effect.promise(async () => {
      await response.body?.cancel().catch(() => {});
    });

  let pinnedFetch: PinnedFetch | undefined;
  const performRequest = (
    headers: Readonly<Record<string, string>>,
  ): Effect.Effect<Response, DiscoverProviderModelsError> =>
    Effect.tryPromise({
      try: () => {
        const init: RequestInit = {
          method: "GET",
          headers: { ...headers },
          redirect: "error",
          signal: controller.signal,
        };
        if (options.fetch !== undefined) return options.fetch(endpoint.endpointUrl, init);
        if (pinnedFetch !== undefined) return pinnedFetch.fetch(endpoint.endpointUrl, init);
        // IP 字面量无需钉解析；其余默认路径由 pinned fetch 堵住校验与连接之间的 DNS rebinding。
        return loadUndici().fetch(
          endpoint.endpointUrl,
          init as unknown as Parameters<typeof Undici.fetch>[1],
        ) as unknown as Promise<Response>;
      },
      catch: (cause) =>
        failure("network_error", `Model discovery request failed: ${causeDescription(cause)}`, {
          secret: apiKey,
        }),
    });

  const readResponseText = Effect.fn("relayModelDiscovery.readResponseText")(function* (
    response: Response,
  ): Effect.fn.Return<string, DiscoverProviderModelsError> {
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null) {
      const declared = Number(contentLength.trim());
      if (Number.isFinite(declared) && declared > MAX_DISCOVERY_RESPONSE_BYTES) {
        yield* cancelResponseBody(response);
        return yield* failure(
          "invalid_response",
          `The endpoint response exceeded the ${MAX_DISCOVERY_RESPONSE_BYTES} byte limit.`,
          { secret: apiKey },
        );
      }
    }
    const body = response.body;
    if (body === null) {
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) =>
          failure(
            "network_error",
            `Failed to read the model discovery response: ${causeDescription(cause)}`,
            { secret: apiKey },
          ),
      });
      if (new TextEncoder().encode(text).byteLength > MAX_DISCOVERY_RESPONSE_BYTES) {
        return yield* failure(
          "invalid_response",
          `The endpoint response exceeded the ${MAX_DISCOVERY_RESPONSE_BYTES} byte limit.`,
          { secret: apiKey },
        );
      }
      return text;
    }
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8");
    const chunks: Array<string> = [];
    let totalBytes = 0;
    const cancelReader = () =>
      Effect.promise(async () => {
        await reader.cancel().catch(() => {});
      });
    const readLoop = Effect.gen(function* () {
      for (;;) {
        const { done, value } = yield* Effect.tryPromise({
          try: () => reader.read(),
          catch: (cause) =>
            failure(
              "network_error",
              `Failed to read the model discovery response: ${causeDescription(cause)}`,
              { secret: apiKey },
            ),
        });
        if (done) break;
        if (value === undefined) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_DISCOVERY_RESPONSE_BYTES) {
          return yield* failure(
            "invalid_response",
            `The endpoint response exceeded the ${MAX_DISCOVERY_RESPONSE_BYTES} byte limit.`,
            { secret: apiKey },
          );
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      return chunks.join("");
    });
    return yield* readLoop.pipe(
      Effect.onError(() => cancelReader()),
      Effect.onInterrupt(() => cancelReader()),
    );
  });

  const endpointHostname = new URL(endpoint.endpointUrl).hostname;
  const shouldResolveHostname =
    (options.lookup !== undefined || useDefaultFetch) && !isIpLiteralHostname(endpointHostname);

  const attempt = Effect.gen(function* () {
    if (shouldResolveHostname) {
      const resolvedAddresses = yield* Effect.tryPromise({
        try: () => resolvePinnedAddresses({ hostname: endpointHostname, lookup: lookupFn }),
        catch: (cause) => {
          if (cause instanceof PinnedAddressError) {
            if (cause.reason === "blocked_address") {
              return failure(
                "invalid_url",
                "The endpoint hostname resolves to a blocked metadata address.",
              );
            }
            if (cause.reason === "no_addresses") {
              return failure("network_error", "Model discovery DNS lookup returned no addresses.", {
                secret: apiKey,
              });
            }
            return failure("network_error", `Model discovery DNS lookup failed: ${cause.message}`, {
              secret: apiKey,
            });
          }
          return failure(
            "network_error",
            `Model discovery DNS lookup failed: ${causeDescription(cause)}`,
            { secret: apiKey },
          );
        },
      });
      if (useDefaultFetch) pinnedFetch = makePinnedFetch(resolvedAddresses);
    }
    let response = yield* performRequest(
      relayDiscoveryRequestHeaders({
        protocol: input.protocol,
        apiKey,
        customHeaders: input.customHeaders,
      }),
    );
    // 有的中转站只认 Bearer：Anthropic 协议在 401/403 时按同一密钥重试一次。
    if (input.protocol === "anthropic" && ANTHROPIC_BEARER_FALLBACK_STATUSES.has(response.status)) {
      yield* cancelResponseBody(response);
      response = yield* performRequest(
        relayDiscoveryRequestHeaders({
          protocol: input.protocol,
          apiKey,
          customHeaders: input.customHeaders,
          bearerFallback: true,
        }),
      );
    }

    if (response.status < 200 || response.status >= 300) {
      yield* cancelResponseBody(response);
      return yield* statusFailure(response.status, apiKey);
    }

    const text = yield* readResponseText(response);
    const decodedBody = decodeJsonBody(text);
    if (Option.isNone(decodedBody)) {
      return yield* failure(
        "invalid_response",
        "The endpoint answered with a body that is not valid JSON.",
        { secret: apiKey },
      );
    }
    const body = decodedBody.value;
    const parsedModels = parseDiscoveredRelayModels(body);
    if (parsedModels === undefined) {
      return yield* failure(
        "invalid_response",
        "The endpoint answered without a model list: expected `data` or `models`.",
        { secret: apiKey },
      );
    }
    const models = enrichDiscoveredRelayModels(parsedModels, {
      hostname: endpointHostname,
      protocol: input.protocol,
    });
    const result: DiscoverProviderModelsResult = {
      models: [...models],
      normalizedBaseUrl: endpoint.normalizedBaseUrl,
      endpointUrl: endpoint.endpointUrl,
    };
    return result;
  });

  return yield* attempt.pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        Effect.fail(
          failure("network_error", `The endpoint did not answer within ${timeoutMs} ms.`, {
            secret: apiKey,
          }),
        ),
    }),
    Effect.ensuring(
      Effect.promise(async () => {
        controller.abort();
        if (pinnedFetch !== undefined) await pinnedFetch.destroy();
      }),
    ),
  );
});
