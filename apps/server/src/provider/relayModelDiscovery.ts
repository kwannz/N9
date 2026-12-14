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
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderRelayDiscoveryProtocol,
  type SecretReference,
  type ServerSettings,
} from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as SecretResolver from "@t4tools/secret-provider-core/server/SecretResolver";

import { ServerSettingsService } from "../serverSettings.ts";

export const RELAY_MODEL_DISCOVERY_TIMEOUT_MS = 10_000;
export const ANTHROPIC_VERSION = "2023-06-01";

const REDACTED = "[REDACTED]";

/** 已知的端点后缀：粘贴完整地址时剥掉它们，避免拼出 `/v1/models/models`。 */
const KNOWN_ENDPOINT_SUFFIXES = [
  "/models",
  "/chat/completions",
  "/messages",
  "/responses",
] as const;
const VERSION_SEGMENT = /(?:^|\/)v\d+[a-z]*\d*$/iu;
const TRAILING_SLASHES = /\/+$/u;

/** 认证头由协议装配；自定义头不能顶替或叠加它们。 */
const RESERVED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "anthropic-version",
  "cookie",
  "proxy-authorization",
]);

const ANTHROPIC_BEARER_FALLBACK_STATUSES: ReadonlySet<number> = new Set([401, 403]);

const T4RelayInstanceSettings = Schema.Struct({
  baseUrl: Schema.optionalKey(Schema.String),
  apiKey: Schema.optionalKey(Schema.Unknown),
});

const decodeT4RelayInstanceSettings = Schema.decodeUnknownOption(T4RelayInstanceSettings);

export interface RelayModelsEndpoint {
  /** 去掉端点后缀后的 API 根地址。 */
  readonly normalizedBaseUrl: string;
  /** `/models` 探测地址。 */
  readonly endpointUrl: string;
}

const stripTrailingSlashes = (pathname: string): string => {
  const stripped = pathname.replace(TRAILING_SLASHES, "");
  return stripped.length === 0 ? "/" : stripped;
};

const endsWithVersionSegment = (pathname: string): boolean => VERSION_SEGMENT.test(pathname);

const stripKnownEndpointSuffix = (pathname: string): string | undefined => {
  const lower = pathname.toLowerCase();
  for (const suffix of KNOWN_ENDPOINT_SUFFIXES) {
    if (!lower.endsWith(suffix)) continue;
    return stripTrailingSlashes(pathname.slice(0, pathname.length - suffix.length));
  }
  return undefined;
};

/**
 * 归一化端点并推导 `/models` 地址；只收无 query 的 http(s) 地址。
 * Anthropic 会自己补 `/v1/messages`，所以其 `normalizedBaseUrl` 剥掉尾部 `/v1`，
 * 与 `normalizeT4HarnessBaseUrl` 保持同一套端点身份，且三种协议均严格幂等。
 */
export function resolveRelayModelsEndpoint(
  baseUrl: string,
  protocol: ProviderRelayDiscoveryProtocol = "openai-chat",
): RelayModelsEndpoint | undefined {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username.length > 0 || url.password.length > 0) return undefined;
  if (url.hostname.length === 0) return undefined;
  // 查询串不是端点身份的一部分：允许它会让同一个端点多出无穷种写法。
  if (url.search.length > 0) return undefined;

  let pathname = stripTrailingSlashes(url.pathname);
  const stripAnthropicVersion = protocol === "anthropic";
  // 反复剥到不动点：既兼容粘贴来的完整端点地址，也保证剥完后的地址再次归一化不变。
  for (;;) {
    const withoutSuffix = stripKnownEndpointSuffix(pathname);
    if (
      withoutSuffix !== undefined &&
      (withoutSuffix === "/" || endsWithVersionSegment(withoutSuffix))
    ) {
      pathname = withoutSuffix;
      continue;
    }
    if (stripAnthropicVersion && /\/v1$/iu.test(pathname)) {
      const stripped = pathname.slice(0, pathname.length - 3);
      pathname = stripped.length === 0 ? "/" : stripped;
      continue;
    }
    break;
  }
  const basePath = endsWithVersionSegment(pathname)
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

/** 实例上可用的凭证来源：t4 读 config，claudeAgent/codex 读环境变量。 */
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
    case "t4": {
      const decoded = decodeT4RelayInstanceSettings(instance.config);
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
    if (!isRecord(entry)) continue;
    const id = firstString(entry, ["id", "name", "model"]);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const label = firstString(entry, ["display_name", "displayName", "label", "title"]);
    const ownedBy = firstString(entry, ["owned_by", "ownedBy"]);
    const contextWindow = firstCount(entry, ["context_length", "context_window", "contextWindow"]);
    const maxTokens = firstCount(entry, ["max_tokens", "max_output_tokens", "maxTokens"]);
    models.push({
      id,
      ...(label === undefined || label === id ? {} : { label }),
      ...(ownedBy === undefined ? {} : { ownedBy }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    });
  }
  return models;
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

  const fetchFn = options.fetch ?? globalThis.fetch;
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

  const performRequest = (
    headers: Readonly<Record<string, string>>,
  ): Effect.Effect<Response, DiscoverProviderModelsError> =>
    Effect.tryPromise({
      try: (signal) =>
        fetchFn(endpoint.endpointUrl, {
          method: "GET",
          headers: { ...headers },
          redirect: "error",
          signal,
        }),
      catch: (cause) =>
        failure("network_error", `Model discovery request failed: ${causeDescription(cause)}`, {
          secret: apiKey,
        }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            failure("network_error", `The endpoint did not answer within ${timeoutMs} ms.`, {
              secret: apiKey,
            }),
          ),
      }),
    );

  let response = yield* performRequest(
    relayDiscoveryRequestHeaders({
      protocol: input.protocol,
      apiKey,
      customHeaders: input.customHeaders,
    }),
  );
  // 有的中转站只认 Bearer：Anthropic 协议在 401/403 时按同一密钥重试一次。
  if (input.protocol === "anthropic" && ANTHROPIC_BEARER_FALLBACK_STATUSES.has(response.status)) {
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
    return yield* statusFailure(response.status, apiKey);
  }

  const body = yield* Effect.tryPromise({
    try: () => response.json() as Promise<unknown>,
    catch: () =>
      failure("invalid_response", "The endpoint answered with a body that is not valid JSON.", {
        secret: apiKey,
      }),
  });
  const models = parseDiscoveredRelayModels(body);
  if (models === undefined) {
    return yield* failure(
      "invalid_response",
      "The endpoint answered without a model list: expected `data` or `models`.",
      { secret: apiKey },
    );
  }
  const result: DiscoverProviderModelsResult = {
    models: [...models],
    normalizedBaseUrl: endpoint.normalizedBaseUrl,
    endpointUrl: endpoint.endpointUrl,
  };
  return result;
});
