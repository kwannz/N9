// 职责：BerserkAPI 账号：邮箱验证码注册、登录（含两步验证）后复用或新建名为「N9」的 Key，配置三个 berserk-* 实例（N9 Harness、Codex、Claude Code）；退出只停用；读人民币余额（缓存 60s）。
// 余额为 0 的新账号 /v1/models 被拒时用固定模型表写实例；status 恒给出不带地址登录时实际使用的网关。
// 边界：网关 HTTP 与 CA 文件只在这里；映射与合并规则在 berserkInstances.ts；模型探测复用 relayModelDiscovery。
// 不变量：密码/JWT 只活在本次调用内存、拿到 Key 后总会注销 JWT；只新建、从不删除网关 Key；自签 CA 只加给发往该网关的请求，
// 从不全局关闭 TLS 校验；人机验证拒绝与证书不受信各有专属原因；返回值与日志里从不出现 API Key。
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Parsing a PEM certificate is a synchronous check with no Effect counterpart.
import * as NodeCrypto from "node:crypto";
import * as NodeTls from "node:tls";

import {
  BERSERK_DEFAULT_GATEWAY_ORIGIN,
  BERSERK_LOW_BALANCE_CNY,
  BerserkAccountError,
  type BerserkFailureReason,
  type BerserkKeyState,
  type BerserkLoginInput,
  type BerserkLoginResult,
  type BerserkRegisterInput,
  type BerserkSendCodeInput,
  type BerserkSendCodeResult,
  type BerserkStatusResult,
  berserkSavedGatewayOrigin,
  berserkTopUpUrl,
  isSecretReference,
  normalizeBerserkGatewayOrigin,
  type ProviderInstanceId,
  type ServerSettingsError,
} from "@n9tools/contracts";
import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Undici from "undici";

import * as ServerConfig from "../config.ts";
import { noexpMonthSpend } from "../noexp/noexpInstances.ts";
import {
  discoverProviderModels,
  isBlockedMetadataHost,
  redactRelayCredentials,
  relayInstanceCredentialSource,
} from "../provider/relayModelDiscovery.ts";
import { loadUndici } from "../outboundHttp.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  BERSERK_FALLBACK_MODELS,
  BERSERK_KEY_NAME,
  berserkInstancesToDisable,
  berserkOpenAiBaseUrl,
  berserkSignedIn,
  buildBerserkInstances,
  mergeBerserkInstance,
  shanghaiToday,
} from "./berserkInstances.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const STATUS_TTL_MS = 60_000;

const Envelope = Schema.Struct({
  code: Schema.optionalKey(Schema.Number),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Unknown),
});
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope));

const Tokens = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ email: Schema.optionalKey(Schema.String) })),
  ),
});
const LoginData = Schema.Union([
  Schema.Struct({
    requires_2fa: Schema.Literal(true),
    temp_token: Schema.String,
    user_email_masked: Schema.optionalKey(Schema.String),
  }),
  Tokens,
]);
const SendCodeData = Schema.Struct({ countdown: Schema.optionalKey(Schema.Number) });
const ApiKey = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  status: Schema.optionalKey(Schema.String),
});
const ApiKeyPage = Schema.Struct({ items: Schema.NullOr(Schema.Array(ApiKey)) });

/** `GET /v1/usage`（CC Switch 兼容，非信封格式）里本模块用到的字段。 */
const UsageBody = Schema.Struct({
  isValid: Schema.optionalKey(Schema.Boolean),
  balance: Schema.optionalKey(Schema.Number),
  daily_usage: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.Struct({ date: Schema.String, actual_cost: Schema.Number }))),
  ),
});
const decodeUsage = Schema.decodeUnknownOption(Schema.fromJsonString(UsageBody));

const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const fail = (reason: BerserkFailureReason, message: string) =>
  new BerserkAccountError({ reason, message: redactRelayCredentials(message) });

/** 用户亲手提交的网关步骤：注册与发码、密码登录、两步验证码。 */
type UserStep = "register" | "login" | "totp";

/**
 * v2 在启用 Turnstile/腾讯/阿里云人机验证时，发码与登录都要求验证凭证；N9 无法完成验证，
 * 只能如实说明，不能把它当作可重试的普通拒绝。
 */
const CAPTCHA_REASONS: ReadonlySet<string> = new Set([
  "TURNSTILE_VERIFICATION_FAILED",
  "TENCENT_CAPTCHA_VERIFICATION_FAILED",
  "ALIYUN_CAPTCHA_VERIFICATION_FAILED",
]);
const CAPTCHA_MESSAGE =
  "BerserkAPI asks for a captcha, which N9 can't complete. Signing in and signing up from N9 work only while the gateway's captcha is off.";

/**
 * 网关拒绝的归类：只有用户步骤里的 4xx（429 除外）算用户侧原因，其余一律 `gateway_error`。
 * 人机验证失败归 `captcha_required`；登录只有 401（v2 的 INVALID_CREDENTIALS）是密码错误；账号停用、
 * 参数校验等其他 4xx 归 `rejected`，界面原样展示网关原话。两步验证只有 TOTP_INVALID_CODE 保留该步，会话过期须从密码重来。
 */
function classifyGatewayFailure(
  step: UserStep | undefined,
  status: number,
  reason: string | undefined,
): BerserkFailureReason {
  if (step === undefined || status < 400 || status >= 500 || status === 429) return "gateway_error";
  if (step !== "totp" && reason !== undefined && CAPTCHA_REASONS.has(reason)) {
    return "captcha_required";
  }
  switch (step) {
    case "register":
      return "rejected";
    case "login":
      return status === 401 ? "invalid_credentials" : "rejected";
    case "totp":
      return reason === "TOTP_INVALID_CODE" ? "invalid_totp" : "gateway_error";
  }
}

/** Node/undici 在证书链不受信、过期或主机名不符时给出的 TLS 错误码。 */
const UNTRUSTED_CERTIFICATE_CODES: ReadonlySet<string> = new Set([
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_UNTRUSTED",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** 沿 `cause` 链（undici 把 TLS 错误包在 TypeError("fetch failed") 里）找证书类错误码；有界防环。 */
function untrustedCertificateCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth += 1) {
    const code = (current as { readonly code?: unknown }).code;
    if (typeof code === "string" && UNTRUSTED_CERTIFICATE_CODES.has(code)) return code;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

const unreachable = (cause: unknown): BerserkAccountError => {
  const code = untrustedCertificateCode(cause);
  if (code !== undefined) {
    return fail(
      "untrusted_certificate",
      `This host doesn't trust BerserkAPI's TLS certificate (${code}). Sign in from the desktop or web app with the gateway's CA certificate.`,
    );
  }
  return fail(
    "network_error",
    `Could not reach BerserkAPI: ${cause instanceof Error ? (cause.cause instanceof Error ? cause.cause.message : cause.message) : String(cause)}`,
  );
};

interface Gateway {
  readonly origin: string;
  readonly caPem: string | undefined;
  readonly fetch: typeof globalThis.fetch;
}

interface KeyReading {
  readonly state: BerserkKeyState;
  readonly balance: number | null;
  readonly monthSpend: number | null;
}

export interface BerserkAccountOptions {
  /** 自签 CA 落盘位置；实例的 NODE_EXTRA_CA_CERTS / CODEX_CA_CERTIFICATE 指向它。 */
  readonly caFilePath: string;
  readonly defaultOrigin?: string;
  /** 测试注入；生产按是否有 CA 选 undici fetch。 */
  readonly fetch?: typeof globalThis.fetch;
}

export class BerserkAccount extends Context.Service<
  BerserkAccount,
  {
    readonly sendCode: (
      input: BerserkSendCodeInput,
    ) => Effect.Effect<BerserkSendCodeResult, BerserkAccountError | ServerSettingsError>;
    readonly register: (
      input: BerserkRegisterInput,
    ) => Effect.Effect<BerserkLoginResult, BerserkAccountError | ServerSettingsError>;
    readonly login: (
      input: BerserkLoginInput,
    ) => Effect.Effect<BerserkLoginResult, BerserkAccountError | ServerSettingsError>;
    readonly logout: Effect.Effect<
      { readonly disabled: ReadonlyArray<ProviderInstanceId> },
      ServerSettingsError
    >;
    /** 人民币余额、本月花费与 Key 状态；60s 内同一网关与 Key 复用上次结果。 */
    readonly status: Effect.Effect<BerserkStatusResult, ServerSettingsError>;
  }
>()("n9/berserk/BerserkAccount") {}

/** 只给该网关的连接额外信任 `caPem`，系统根证书照常生效；同一证书复用一个连接池。 */
const caAgents = new Map<string, Undici.Agent>();
const caFetch = (caPem: string): typeof globalThis.fetch => {
  const undici = loadUndici();
  let agent = caAgents.get(caPem);
  if (agent === undefined) {
    for (const stale of caAgents.values()) void stale.close().catch(() => {});
    caAgents.clear();
    agent = new undici.Agent({ connect: { ca: [...NodeTls.rootCertificates, caPem] } });
    caAgents.set(caPem, agent);
  }
  const dispatcher = agent;
  return ((input: Parameters<typeof Undici.fetch>[0], init?: Parameters<typeof Undici.fetch>[1]) =>
    undici.fetch(input, { ...init, dispatcher } as Parameters<
      typeof Undici.fetch
    >[1])) as unknown as typeof globalThis.fetch;
};

// A pasted leaf certificate anchors nothing in a trust store, so it is refused up front.
const isCaPem = (pem: string): boolean => {
  try {
    return new NodeCrypto.X509Certificate(pem).ca;
  } catch {
    return false;
  }
};

export const make = Effect.fn("BerserkAccount.make")(function* (options: BerserkAccountOptions) {
  const settings = yield* ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const discoveryContext = yield* Effect.context<
    ServerSettingsService | SecretResolver.SecretResolver
  >();
  const defaultOrigin = options.defaultOrigin ?? BERSERK_DEFAULT_GATEWAY_ORIGIN;
  const fetchFor = (caPem: string | undefined): typeof globalThis.fetch =>
    options.fetch ?? (caPem === undefined ? globalThis.fetch : caFetch(caPem));

  const gatewayOf = Effect.fn("BerserkAccount.gatewayOf")(function* (input: {
    readonly gatewayOrigin?: string;
    readonly caCertificate?: string;
  }) {
    const saved = berserkSavedGatewayOrigin((yield* settings.getSettings).providerInstances);
    const origin = normalizeBerserkGatewayOrigin(input.gatewayOrigin ?? saved ?? defaultOrigin);
    if (origin === undefined || isBlockedMetadataHost(new URL(origin).hostname)) {
      return yield* fail(
        "rejected",
        "The gateway address must be an https:// origin without a path.",
      );
    }
    // Omitted keeps the saved CA while the gateway stays the same; an empty string clears it.
    const trimmed =
      input.caCertificate === undefined
        ? origin === saved
          ? (yield* storedCa)?.trim()
          : undefined
        : input.caCertificate.trim();
    const caPem = trimmed === undefined || trimmed === "" ? undefined : `${trimmed}\n`;
    if (caPem !== undefined && !isCaPem(caPem)) {
      return yield* fail("rejected", "The CA certificate is not a valid PEM CA certificate.");
    }
    return { origin, caPem, fetch: fetchFor(caPem) } satisfies Gateway;
  });

  /** 4xx（429 除外）在用户步骤里按 `step` 归类、保留网关原话；其余都是网关故障。 */
  const call = Effect.fn("BerserkAccount.call")(
    function* <A>(
      gateway: Gateway,
      schema: Schema.Decoder<A>,
      path: string,
      init: { readonly method?: string; readonly token?: string; readonly body?: unknown },
      step?: UserStep,
    ) {
      const body =
        init.body === undefined ? undefined : yield* encodeJson(init.body).pipe(Effect.orDie);
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          gateway.fetch(`${gateway.origin}${path}`, {
            method: init.method ?? "GET",
            redirect: "error",
            signal,
            headers: {
              accept: "application/json",
              ...(init.body === undefined ? {} : { "content-type": "application/json" }),
              ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
            },
            ...(body === undefined ? {} : { body }),
          }),
        catch: unreachable,
      });
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () => fail("network_error", "BerserkAPI closed the connection before answering."),
      });
      const envelope = decodeEnvelope(text);
      const message =
        envelope._tag === "Some" && envelope.value.message
          ? envelope.value.message
          : `BerserkAPI answered HTTP ${response.status}.`;
      if (!response.ok || (envelope._tag === "Some" && (envelope.value.code ?? 0) !== 0)) {
        const reason = classifyGatewayFailure(
          step,
          response.status,
          envelope._tag === "Some" ? envelope.value.reason : undefined,
        );
        return yield* fail(reason, reason === "captcha_required" ? CAPTCHA_MESSAGE : message);
      }
      if (envelope._tag === "None") {
        return yield* fail("gateway_error", "BerserkAPI answered with a body that is not JSON.");
      }
      return yield* Schema.decodeUnknownEffect(schema)(envelope.value.data).pipe(
        Effect.mapError(() =>
          fail("gateway_error", `BerserkAPI answered ${path} in an unknown shape.`),
        ),
      );
    },
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT_MS,
      orElse: () => Effect.fail(fail("network_error", "BerserkAPI did not answer in time.")),
    }),
  );

  /** 复用最新的、仍启用的「N9」Key；没有就新建一把。 */
  const keyFor = Effect.fn("BerserkAccount.keyFor")(function* (gateway: Gateway, token: string) {
    const page = yield* call(
      gateway,
      ApiKeyPage,
      `/api/v1/keys?page=1&page_size=100&search=${encodeURIComponent(BERSERK_KEY_NAME)}`,
      { token },
    );
    const existing = (page.items ?? []).find(
      (key) =>
        key.name === BERSERK_KEY_NAME &&
        (key.status ?? "active") === "active" &&
        key.key.length > 0,
    );
    if (existing !== undefined) return existing.key;
    const created = yield* call(gateway, ApiKey, "/api/v1/keys", {
      method: "POST",
      token,
      body: { name: BERSERK_KEY_NAME },
    });
    return created.key;
  });

  const writeCa = Effect.fn("BerserkAccount.writeCa")(
    function* (caPem: string | undefined) {
      if (caPem === undefined) {
        yield* fs.remove(options.caFilePath, { force: true });
        return undefined;
      }
      yield* fs.makeDirectory(path.dirname(options.caFilePath), { recursive: true });
      yield* fs.writeFileString(options.caFilePath, caPem, { mode: 0o600 });
      return options.caFilePath;
    },
    Effect.mapError((cause) =>
      fail("gateway_error", `Could not save the gateway CA certificate: ${cause.message}`),
    ),
  );

  const statusCache = yield* Ref.make<
    | { readonly fingerprint: string; readonly at: number; readonly value: BerserkStatusResult }
    | undefined
  >(undefined);

  const configure = Effect.fn("BerserkAccount.configure")(function* (
    gateway: Gateway,
    tokens: typeof Tokens.Type,
    fallbackEmail: string,
  ) {
    const revoke = call(gateway, Schema.Unknown, "/api/v1/auth/logout", {
      method: "POST",
      token: tokens.access_token,
      body: tokens.refresh_token === undefined ? {} : { refresh_token: tokens.refresh_token },
    }).pipe(Effect.ignore);
    const apiKey = yield* keyFor(gateway, tokens.access_token).pipe(Effect.ensuring(revoke));
    const discovered = yield* discoverProviderModels(
      { protocol: "openai-chat", baseUrl: berserkOpenAiBaseUrl(gateway.origin), apiKey },
      options.fetch !== undefined || gateway.caPem !== undefined ? { fetch: gateway.fetch } : {},
    ).pipe(
      Effect.provideContext(discoveryContext),
      // v2 refuses /v1/models with 403 while the wallet is at or below zero (every new account).
      Effect.catchIf(
        (error) => error.reason === "forbidden",
        () => Effect.succeed({ models: BERSERK_FALLBACK_MODELS }),
      ),
      Effect.mapError((error) =>
        fail(error.reason === "network_error" ? "network_error" : "no_models", error.message),
      ),
    );
    if (discovered.models.length === 0) {
      return yield* fail("no_models", "BerserkAPI listed no models for this key.");
    }
    const caFilePath = yield* writeCa(gateway.caPem);
    const plan = buildBerserkInstances({
      origin: gateway.origin,
      apiKey,
      models: discovered.models,
      caFilePath,
    });
    for (const [instanceId, instance] of plan) {
      const current = (yield* settings.getSettings).providerInstances[instanceId];
      yield* settings.updateProviderInstance(
        { operation: "upsert", instanceId, instance: mergeBerserkInstance(current, instance) },
        { n9HarnessEnabled: true },
      );
    }
    yield* Ref.set(statusCache, undefined);
    return {
      _tag: "done",
      email: tokens.user?.email ?? fallbackEmail,
      gatewayOrigin: gateway.origin,
      models: discovered.models.map((model) => model.id),
      instances: plan.map(([instanceId, instance]) => ({ instanceId, driver: instance.driver })),
    } as const;
  });

  const sendCode = Effect.fn("BerserkAccount.sendCode")(function* (input: BerserkSendCodeInput) {
    const gateway = yield* gatewayOf(input);
    const sent = yield* call(
      gateway,
      SendCodeData,
      "/api/v1/auth/send-verify-code",
      { method: "POST", body: { email: input.email } },
      "register",
    );
    return { countdown: sent.countdown ?? 60 };
  });

  const register = Effect.fn("BerserkAccount.register")(function* (input: BerserkRegisterInput) {
    const gateway = yield* gatewayOf(input);
    const tokens = yield* call(
      gateway,
      Tokens,
      "/api/v1/auth/register",
      {
        method: "POST",
        body: {
          email: input.email,
          password: Redacted.value(input.password),
          verify_code: input.verifyCode,
        },
      },
      "register",
    );
    return yield* configure(gateway, tokens, input.email);
  });

  const login = Effect.fn("BerserkAccount.login")(function* (input: BerserkLoginInput) {
    const gateway = yield* gatewayOf(input);
    const auth =
      input.tempToken !== undefined && input.totpCode !== undefined
        ? yield* call(
            gateway,
            LoginData,
            "/api/v1/auth/login/2fa",
            { method: "POST", body: { temp_token: input.tempToken, totp_code: input.totpCode } },
            "totp",
          )
        : yield* call(
            gateway,
            LoginData,
            "/api/v1/auth/login",
            {
              method: "POST",
              body: { email: input.email, password: Redacted.value(input.password) },
            },
            "login",
          );
    if ("requires_2fa" in auth) {
      return {
        _tag: "needs_2fa",
        tempToken: auth.temp_token,
        emailMasked: auth.user_email_masked ?? "",
      } as const;
    }
    return yield* configure(gateway, auth, input.email);
  });

  const logout = Effect.gen(function* () {
    const ids = berserkInstancesToDisable((yield* settings.getSettings).providerInstances);
    for (const instanceId of ids) {
      const instance = (yield* settings.getSettings).providerInstances[instanceId];
      if (instance === undefined) continue;
      yield* settings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: { ...instance, enabled: false },
      });
    }
    yield* Ref.set(statusCache, undefined);
    return { disabled: ids };
  }).pipe(Effect.withSpan("BerserkAccount.logout"));

  const storedKey = Effect.fn("BerserkAccount.storedKey")(function* (
    harness: Parameters<typeof relayInstanceCredentialSource>[0],
  ) {
    const stored = relayInstanceCredentialSource(harness).apiKey;
    if (stored === undefined) return undefined;
    if (!isSecretReference(stored)) return stored.trim() === "" ? undefined : stored.trim();
    const [value] = yield* secrets.read([stored]).pipe(Effect.orElseSucceed(() => [undefined]));
    return value === undefined || value.trim() === "" ? undefined : value.trim();
  });

  const storedCa = fs.readFileString(options.caFilePath).pipe(
    Effect.map((pem) => (pem.trim() === "" ? undefined : pem)),
    Effect.orElseSucceed(() => undefined),
  );

  const readUsage = Effect.fn("BerserkAccount.readUsage")(
    function* (origin: string, apiKey: string, now: DateTime.Utc) {
      const fetchFn = fetchFor(yield* storedCa);
      const today = shanghaiToday(now);
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await fetchFn(
            `${origin}/v1/usage?days=${today.day}&timezone=Asia%2FShanghai`,
            {
              method: "GET",
              redirect: "error",
              signal,
              headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
            },
          );
          return { status: response.status, ok: response.ok, text: await response.text() };
        },
        catch: () => "unreachable" as const,
      }).pipe(
        Effect.timeoutOrElse({
          duration: REQUEST_TIMEOUT_MS,
          orElse: () => Effect.fail("unreachable" as const),
        }),
        Effect.map((response): KeyReading => {
          if (response.status === 401 || response.status === 403) {
            return { state: "invalid", balance: null, monthSpend: null };
          }
          const body = response.ok ? decodeUsage(response.text) : undefined;
          if (body === undefined || body._tag === "None") {
            return { state: "unavailable", balance: null, monthSpend: null };
          }
          const usage = body.value;
          return {
            state: usage.isValid === false ? "invalid" : "active",
            balance:
              usage.balance === undefined || !Number.isFinite(usage.balance) ? null : usage.balance,
            monthSpend: noexpMonthSpend(usage.daily_usage ?? undefined, today.month),
          };
        }),
      );
    },
    Effect.orElseSucceed((): KeyReading => ({
      state: "unavailable",
      balance: null,
      monthSpend: null,
    })),
  );

  const statusLock = yield* Semaphore.make(1);

  const status = Effect.gen(function* () {
    const instances = (yield* settings.getSettings).providerInstances;
    const signedIn = berserkSignedIn(instances);
    if (signedIn === undefined) {
      return {
        gatewayOrigin: berserkSavedGatewayOrigin(instances) ?? defaultOrigin,
        account: null,
      };
    }
    const apiKey = yield* storedKey(signedIn.harness);
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    // Held in memory only, so a re-login with another key or gateway misses the cache.
    const fingerprint = `${signedIn.origin}\n${apiKey ?? ""}`;
    const cached = yield* Ref.get(statusCache);
    if (cached?.fingerprint === fingerprint && nowMs - cached.at < STATUS_TTL_MS) {
      return cached.value;
    }
    const reading: KeyReading =
      apiKey === undefined
        ? { state: "invalid", balance: null, monthSpend: null }
        : yield* readUsage(signedIn.origin, apiKey, now);
    const value: BerserkStatusResult = {
      gatewayOrigin: signedIn.origin,
      account: {
        gatewayOrigin: signedIn.origin,
        topUpUrl: berserkTopUpUrl(signedIn.origin),
        balance: reading.balance,
        lowBalance: reading.balance !== null && reading.balance < BERSERK_LOW_BALANCE_CNY,
        monthSpend: reading.monthSpend,
        keyState: reading.state,
        instanceIds: signedIn.instanceIds,
        fetchedAt: DateTime.formatIso(now),
      },
    };
    yield* Ref.set(statusCache, { fingerprint, at: nowMs, value });
    return value;
  }).pipe(statusLock.withPermits(1), Effect.withSpan("BerserkAccount.status"));

  return BerserkAccount.of({ sendCode, register, login, logout, status });
});

export const layer = Layer.effect(
  BerserkAccount,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* make({ caFilePath: path.join(config.stateDir, "berserk-gateway-ca.pem") });
  }),
);
