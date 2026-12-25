// 职责：NOEXP 与 Berserk 两个网关账号的密码登录、邮箱注册、浏览器设备授权或粘贴密钥配置 `<网关>-*` 实例、退出停用、读余额、重列模型。
// 边界：网关 HTTP 只在这里；NOEXP 说 sub2api（多分组、明文密钥复用），Berserk 说 rust/controlplane（唯一隐式分组、密钥轮换）；映射与合并规则在 gatewayInstances.ts。
// 不变量：密码/会话令牌只活在本次调用内存、结束必注销；NOEXP 只复用或新建、从不删密钥；Berserk 先建新钥、落盘成功后才删同名旧钥
// （落盘失败撤销新钥），只删本机名下的钥；新钥只进设置的密钥字段，返回值与日志里从不出现 API 密钥。
import {
  CustomModelSetting,
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  DEFAULT_TEXT_GENERATION_MODEL,
  GATEWAY_ACCOUNT_IDS,
  berserkSiteOrigin,
  GATEWAY_ACCOUNTS,
  GATEWAY_API_KEY_GROUP_ID,
  type GatewayAccountId,
  type GatewayDevicePollInput,
  type GatewayDevicePollResult,
  type GatewayDeviceStartInput,
  type GatewayDeviceStartResult,
  type GatewayRegisterInput,
  type GatewayRegisterOptions,
  type GatewayRegisterOptionsInput,
  type GatewaySendVerifyCodeInput,
  type GatewaySendVerifyCodeResult,
  isSecretReference,
  type GatewayGroupStatus,
  type GatewayKeyLoginInput,
  type GatewayKeyState,
  type GatewayLoginInput,
  GatewayLoginError,
  type GatewayLoginFailureReason,
  type GatewayConfiguredGroup,
  type GatewayLoginResult,
  type GatewaySetCustomModelsInput,
  type GatewaySkippedGroup,
  type GatewayStatusResult,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderRelayDiscoveryProtocol,
  REQUIRED_GATEWAY_ACCOUNT,
  type ServerSettingsError,
} from "@n9tools/contracts";
import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import { resolveServerBackgroundActivitySettings } from "@n9tools/shared/backgroundActivitySettings";
import * as NodeOS from "node:os";

import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import {
  discoverProviderModels,
  redactRelayCredentials,
  relayInstanceCredentialSource,
} from "../provider/relayModelDiscovery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  buildGatewayInstances,
  GATEWAY_ACCOUNT_EMAIL_KEY,
  gatewayAccountEmailOf,
  maskEmail,
  GATEWAY_CUSTOM_MODELS_KEY,
  gatewayCustomModelsOf,
  gatewayOriginOf,
  keyPlatformOf,
  mergeGatewayCustomModels,
  noexpMonthSpend,
  gatewayGroupsOf,
  gatewayKeyName,
  staleGatewayKeyIds,
  oldestGatewayKeyId,
  sameCustomModels,
  withCustomModels,
  type GatewayGroupInstances,
  mergeGatewayInstance,
  gatewayBaseUrl,
  gatewayInstancesToDisable,
  gatewayPlatformPlan,
  type GatewayGroupAccess,
} from "./gatewayInstances.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const API_KEY_GROUP_NAME = "API key";

const Envelope = Schema.Struct({
  code: Schema.optionalKey(Schema.Number),
  message: Schema.optionalKey(Schema.String),
  /** sub2api（NOEXP）把机器可读原因放在顶层。 */
  reason: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Unknown),
});
/** 控制面（Berserk）错误信封把机器可读原因放在 `data.reason`。 */
const ErrorData = Schema.Struct({
  reason: Schema.optionalKey(Schema.String),
  /** 429 `RATE_LIMITED` / `VERIFY_CODE_RATE_LIMITED`、503 `AUTH_BUSY` 的剩余秒数。 */
  countdown: Schema.optionalKey(Schema.Number),
});
const decodeErrorData = Schema.decodeUnknownOption(ErrorData);
const SessionUser = Schema.optionalKey(Schema.Struct({ email: Schema.optionalKey(Schema.String) }));
/** 控制面 `session_mode: "bearer"` 的登录/注册响应：令牌只在响应体出现一次。 */
const BearerSession = Schema.Struct({ token: Schema.String, user: SessionUser });
const Sub2apiSession = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
  user: SessionUser,
});
/** sub2api 开了 TOTP 时先回一个临时令牌，第二步走 `/auth/login/2fa`。 */
const Sub2apiAuth = Schema.Union([
  Schema.Struct({
    requires_2fa: Schema.Literal(true),
    temp_token: Schema.String,
    user_email_masked: Schema.optionalKey(Schema.String),
  }),
  Sub2apiSession,
]);
/** 两种协议的会话收成一个形状：令牌、可选的刷新令牌（注销时带上）与邮箱。 */
interface GatewaySession {
  readonly token: string;
  readonly refreshToken?: string;
  readonly email?: string;
}
const fromBearer = (session: typeof BearerSession.Type): GatewaySession => ({
  token: session.token,
  ...(session.user?.email === undefined ? {} : { email: session.user.email }),
});
const fromSub2api = (session: typeof Sub2apiSession.Type): GatewaySession => ({
  token: session.access_token,
  ...(session.refresh_token === undefined ? {} : { refreshToken: session.refresh_token }),
  ...(session.user?.email === undefined ? {} : { email: session.user.email }),
});
/**
 * 控制面登录的 `data.reason` 归类：TOTP 缺码/错码走第二步（没有临时令牌，带同一组口令加 `totp_code` 重登）；
 * 人机校验失败（`TURNSTILE_REQUIRED=true` 时 N9 交不出令牌）与账号冻结都不是口令错误。
 */
const LOGIN_REASONS = {
  TOTP_REQUIRED: "invalid_totp",
  TOTP_INVALID: "invalid_totp",
  TURNSTILE_FAILED: "captcha_required",
  ACCOUNT_DISABLED: "account_disabled",
} as const satisfies Readonly<Record<string, GatewayLoginFailureReason>>;
/** 控制面在任何认证步骤都可能回的限流 / 繁忙原因：重试前要等 `data.countdown` 秒。 */
const RATE_LIMIT_REASONS: ReadonlySet<string> = new Set([
  "RATE_LIMITED",
  "VERIFY_CODE_RATE_LIMITED",
  "AUTH_BUSY",
]);
/** 控制面注册（`auth.rs register`）的用户可纠正错误。 */
const REGISTER_REASONS = {
  TURNSTILE_FAILED: "register_unavailable",
  EMAIL_TAKEN: "email_taken",
  VERIFY_CODE_INVALID: "verify_code_invalid",
  VERIFY_CODE_EXPIRED: "verify_code_expired",
  VERIFY_CODE_REQUIRED: "verify_code_required",
} as const satisfies Readonly<Record<string, GatewayLoginFailureReason>>;
/** 公开设置读到后才开了人机校验：注册同样交给网关自己的页面。 */
const CAPTCHA_SIGN_UP_REASONS = { TURNSTILE_FAILED: "register_unavailable" } as const;
/** Device authorization (`/api/v1/auth/device/*`); both gateways answer 404 until it ships. */
const DeviceCode = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  verification_uri_complete: Schema.optionalKey(Schema.String),
  expires_in: Schema.Number,
  interval: Schema.optionalKey(Schema.Number),
});
const DeviceToken = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["pending", "slow_down"]),
    interval: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({ status: Schema.Literals(["denied", "expired"]) }),
  Schema.Struct({
    status: Schema.Literal("approved"),
    token: Schema.optionalKey(Schema.String),
    access_token: Schema.optionalKey(Schema.String),
    refresh_token: Schema.optionalKey(Schema.String),
    user: SessionUser,
  }),
]);
const DEFAULT_DEVICE_INTERVAL_SECONDS = 5;
const deviceIntervalOf = (interval: number | undefined) =>
  Math.max(1, Math.round(interval ?? DEFAULT_DEVICE_INTERVAL_SECONDS));
/** 控制面密钥列表项（`GET /api/v1/keys`，不分页、每人至多 50 把）：只有元数据，没有明文（库里只存 SHA-256）。 */
const ApiKeySummary = Schema.Struct({ id: Schema.Number, name: Schema.String });
const ApiKeyPage = Schema.Struct({ items: Schema.NullOr(Schema.Array(ApiKeySummary)) });
/** 创建时唯一一次回显的明文密钥。 */
const CreatedApiKey = Schema.Struct({ id: Schema.Number, key: Schema.String });
/** berserkserver 没有分组：唯一隐式 OpenAI 兼容分组，只提供 deepseek-v4.1-flash。 */
const IMPLICIT_GROUP = { id: 1, name: "DeepSeek", platform: "deepseek" } as const;
/** sub2api 的分组（`GET /api/v1/groups/available`）。 */
const Groups = Schema.Array(
  Schema.Struct({ id: Schema.Number, name: Schema.String, platform: Schema.String }),
);
/** The sub2api list echoes each key in plaintext, so a sign-in reuses the stable-named one. */
const Sub2apiKey = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  group_id: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  status: Schema.optionalKey(Schema.String),
});
const Sub2apiKeyPage = Schema.Struct({ items: Schema.NullOr(Schema.Array(Sub2apiKey)) });
/** NOEXP 每个分组一把复用的密钥：`N9 · <分组名>`。 */
const SUB2API_KEY_PREFIX = "N9 · ";
/**
 * `GET /api/v1/settings/public` fields the sign-up form depends on; absent means off. sub2api
 * (NOEXP) and the controlplane (Berserk) name them differently. A controlplane without the route
 * (404) means open sign-up; `turnstile_site_key` is not read, since N9 cannot show the widget.
 */
const PublicSettings = Schema.Struct({
  registration_enabled: Schema.optionalKey(Schema.Boolean),
  email_verify_enabled: Schema.optionalKey(Schema.Boolean),
  invitation_code_enabled: Schema.optionalKey(Schema.Boolean),
  turnstile_enabled: Schema.optionalKey(Schema.Boolean),
  tencent_captcha_enabled: Schema.optionalKey(Schema.Boolean),
  aliyun_captcha_enabled: Schema.optionalKey(Schema.Boolean),
  email_verification_required: Schema.optionalKey(Schema.Boolean),
  turnstile_required: Schema.optionalKey(Schema.Boolean),
});
const SentVerifyCode = Schema.Struct({ countdown: Schema.optionalKey(Schema.Number) });

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope));

/**
 * `GET /v1/usage`（CC Switch 兼容，非信封格式）里本模块用到的字段；没有这条路由时（404）
 * 视为 `unavailable`、余额为空。逐日花费只有 NOEXP 给。
 */
const UsageBody = Schema.Struct({
  isValid: Schema.optionalKey(Schema.Boolean),
  /** JSON 数字或十进制字符串，读法见 `parseUsageBalance`。 */
  balance: Schema.optionalKey(Schema.Unknown),
  /** Berserk v11: the account's debt (`users.debt_balance`), same number forms as `balance`. */
  debt: Schema.optionalKey(Schema.Unknown),
  daily_usage: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.Struct({ date: Schema.String, actual_cost: Schema.Number }))),
  ),
});
const decodeUsage = Schema.decodeUnknownOption(Schema.fromJsonString(UsageBody));

const STATUS_TTL_MS = 60_000;

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u;

/** `/v1/usage` 的余额：有限的 JSON 数字或纯十进制字符串（如 "12.5000000000"）；其他一律视为没有。 */
export const parseUsageBalance = (value: unknown): number | undefined => {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && DECIMAL.test(value.trim())
        ? Number(value.trim())
        : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
};

/**
 * 显示用余额 = `balance − debt`：欠款账户读成负数；没有 `debt`（NOEXP、v11 之前的 Berserk）照旧只读 `balance`。
 * 读不出的 `debt` 不当作 0：宁可不显示余额，也不把欠款账户显示成有钱。差值截到 10 位小数（契约精度）。
 */
export const netUsageBalance = (balance: unknown, debt: unknown): number | undefined => {
  const gross = parseUsageBalance(balance);
  if (gross === undefined || debt === undefined || debt === null) return gross;
  const owed = parseUsageBalance(debt);
  if (owed === undefined) return undefined;
  return owed === 0 ? gross : Number((gross - owed).toFixed(10));
};

/** `call` 的 `recover` 用：控制面 `KEY_LIMIT`（每人至多 50 把密钥）。 */
const KEY_LIMIT = { _tag: "key_limit" } as const;
const isKeyLimit = (value: unknown): value is typeof KEY_LIMIT => value === KEY_LIMIT;

interface KeyReading {
  readonly state: GatewayKeyState;
  readonly balance?: number;
  readonly monthSpend: number | null;
  readonly todaySpend?: number;
}

/** 一次登录打交道的网关：哪个账号、哪个地址。 */
interface Target {
  readonly gateway: GatewayAccountId;
  /** Where model requests go: the address the user chose. */
  readonly origin: string;
  /** Where the sign-in API and pages live; differs from `origin` only for Berserk's API-only host. */
  readonly site: string;
  readonly label: string;
}

const ProtocolConfig = Schema.Struct({
  protocol: Schema.Literals(["anthropic", "openai-responses", "openai-chat"]),
});
const decodeProtocol = Schema.decodeUnknownOption(ProtocolConfig);
const decodeCustomModels = Schema.decodeUnknownOption(
  Schema.Struct({ customModels: Schema.Array(CustomModelSetting) }),
);

export interface GatewayAccountOptions {
  /** 测试用：替换所有网关的默认地址。 */
  readonly origin?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export class GatewayAccount extends Context.Service<
  GatewayAccount,
  {
    readonly login: (
      input: GatewayLoginInput,
    ) => Effect.Effect<GatewayLoginResult, GatewayLoginError | ServerSettingsError>;
    /** 粘贴一把网关 API 密钥：列出它的模型，配置保留分组 0 的实例。 */
    readonly keyLogin: (
      input: GatewayKeyLoginInput,
    ) => Effect.Effect<GatewayLoginResult, GatewayLoginError | ServerSettingsError>;
    /** Starts a browser sign-in; `unsupported` when the gateway has no device authorization. */
    readonly deviceStart: (
      input: GatewayDeviceStartInput,
    ) => Effect.Effect<GatewayDeviceStartResult, GatewayLoginError>;
    /** One poll; once the user approves, configures the account exactly as a password sign-in. */
    readonly devicePoll: (
      input: GatewayDevicePollInput,
    ) => Effect.Effect<GatewayDevicePollResult, GatewayLoginError | ServerSettingsError>;
    /** Reads the gateway's public settings: whether sign-up is open and what its form needs. */
    readonly registerOptions: (
      input: GatewayRegisterOptionsInput,
    ) => Effect.Effect<GatewayRegisterOptions, GatewayLoginError>;
    readonly sendVerifyCode: (
      input: GatewaySendVerifyCodeInput,
    ) => Effect.Effect<GatewaySendVerifyCodeResult, GatewayLoginError>;
    /** Creates the account, then configures it exactly as a password sign-in. */
    readonly register: (
      input: GatewayRegisterInput,
    ) => Effect.Effect<GatewayLoginResult, GatewayLoginError | ServerSettingsError>;
    readonly logout: (
      gateway?: GatewayAccountId,
    ) => Effect.Effect<
      { readonly disabled: ReadonlyArray<ProviderInstanceId> },
      ServerSettingsError
    >;
    /** 余额、当月花费与各分组密钥状态；60s 内同一组密钥复用上次结果。 */
    readonly status: (
      gateway?: GatewayAccountId,
    ) => Effect.Effect<GatewayStatusResult, ServerSettingsError>;
    /** 重新列出每个网关每个启用分组的模型，集合变了才改写实例；返回被改写的实例。 */
    readonly refreshModels: Effect.Effect<ReadonlyArray<ProviderInstanceId>, ServerSettingsError>;
    /** 替换一个分组里用户自加的模型 id；返回被改写的实例。 */
    readonly setCustomModels: (
      input: GatewaySetCustomModelsInput,
    ) => Effect.Effect<
      { readonly updated: ReadonlyArray<ProviderInstanceId> },
      ServerSettingsError
    >;
  }
>()("n9/gateway/GatewayAccount") {}

/** A request without `gateway` comes from a client built before Berserk joined: it meant NOEXP. */
const DEFAULT_GATEWAY: GatewayAccountId = "noexp";
const isControlplane = (gateway: GatewayAccountId) =>
  GATEWAY_ACCOUNTS[gateway].protocol === "controlplane";

const fail = (reason: GatewayLoginFailureReason, message: string, retryAfterSeconds?: number) =>
  new GatewayLoginError({
    reason,
    message: redactRelayCredentials(message),
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  });

const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const make = Effect.fn("GatewayAccount.make")(function* (
  options: GatewayAccountOptions = {},
) {
  const settings = yield* ServerSettingsService;
  const discoveryContext = yield* Effect.context<
    ServerSettingsService | SecretResolver.SecretResolver
  >();
  const random = yield* SecureRandom.SecureRandom;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const discoveryOptions = options.fetch === undefined ? {} : { fetch: options.fetch };

  const defaultOrigin = (gateway: GatewayAccountId) =>
    options.origin ?? GATEWAY_ACCOUNTS[gateway].origin;

  const targetOf = (input: {
    readonly gateway?: GatewayAccountId;
    readonly origin?: string;
  }): Target => {
    const gateway = input.gateway ?? DEFAULT_GATEWAY;
    const origin = input.origin ?? defaultOrigin(gateway);
    return {
      gateway,
      origin,
      site: berserkSiteOrigin(origin),
      label: GATEWAY_ACCOUNTS[gateway].label,
    };
  };

  /** 4xx（429 除外）在登录步骤里是用户输错，用 `rejected` 归类；其余都是网关故障。 */
  const call = Effect.fn("GatewayAccount.call")(
    function* <A, B = never>(
      target: Target,
      schema: Schema.Decoder<A>,
      path: string,
      init: {
        readonly method?: string;
        readonly token?: string;
        readonly body?: unknown;
        /** Returned as is when the gateway has no such route (HTTP 404/405). */
        readonly missing?: A;
        /** Failure reason when the gateway has no such route (HTTP 404/405). */
        readonly missingReason?: GatewayLoginFailureReason;
        /** Failure reason per controlplane `data.reason`, ahead of `rejected`. */
        readonly reasons?: Readonly<Record<string, GatewayLoginFailureReason>>;
        /** Returned instead of failing when the controlplane answers with this `data.reason`. */
        readonly recover?: Readonly<Record<string, B>>;
        /** HTTP 5xx/429 is a passing outage worth retrying: fail as `network_error`. */
        readonly transient?: boolean;
      },
      rejected?: GatewayLoginFailureReason,
    ) {
      const body =
        init.body === undefined ? undefined : yield* encodeJson(init.body).pipe(Effect.orDie);
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetchFn(`${target.site}${path}`, {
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
        catch: (cause) =>
          fail(
            "network_error",
            `Could not reach ${target.label}: ${cause instanceof Error ? cause.message : String(cause)}`,
          ),
      });
      if ((response.status === 404 || response.status === 405) && init.missing !== undefined) {
        return init.missing;
      }
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () =>
          fail("network_error", `${target.label} closed the connection before answering.`),
      });
      const envelope = decodeJson(text);
      const message =
        envelope._tag === "Some" && envelope.value.message
          ? envelope.value.message
          : `${target.label} answered HTTP ${response.status}.`;
      if (!response.ok || (envelope._tag === "Some" && (envelope.value.code ?? 0) !== 0)) {
        if ((response.status === 404 || response.status === 405) && init.missingReason) {
          return yield* fail(init.missingReason, message);
        }
        const userError =
          response.status >= 400 && response.status < 500 && response.status !== 429;
        const data = envelope._tag === "Some" ? decodeErrorData(envelope.value.data) : undefined;
        const reason =
          (data?._tag === "Some" ? data.value.reason : undefined) ??
          (envelope._tag === "Some" ? envelope.value.reason : undefined);
        const countdown = data?._tag === "Some" ? data.value.countdown : undefined;
        if (
          reason !== undefined &&
          init.recover !== undefined &&
          Object.hasOwn(init.recover, reason)
        ) {
          return init.recover[reason]!;
        }
        if (init.transient && (response.status >= 500 || response.status === 429)) {
          return yield* fail("network_error", message);
        }
        if (reason !== undefined && RATE_LIMIT_REASONS.has(reason)) {
          return yield* fail(
            "rate_limited",
            message,
            countdown !== undefined && Number.isFinite(countdown) && countdown > 0
              ? Math.ceil(countdown)
              : undefined,
          );
        }
        const mapped = reason === undefined ? undefined : init.reasons?.[reason];
        // sub2api: only a wrong code keeps the 2FA step; an expired 2FA session restarts from the password.
        const expired2fa = rejected === "invalid_totp" && reason !== "TOTP_INVALID_CODE";
        return yield* fail(
          mapped ?? (userError && rejected && !expired2fa ? rejected : "gateway_error"),
          message,
        );
      }
      if (envelope._tag === "None") {
        return yield* fail(
          "gateway_error",
          `${target.label} answered with a body that is not JSON.`,
        );
      }
      return yield* Schema.decodeUnknownEffect(schema)(envelope.value.data).pipe(
        Effect.mapError(() =>
          fail("gateway_error", `${target.label} answered ${path} in an unknown shape.`),
        ),
      );
    },
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT_MS,
      orElse: () => Effect.fail(fail("network_error", "The gateway did not answer in time.")),
    }),
  );

  const deleteKey = (target: Target, token: string, id: number) =>
    call(target, Schema.Unknown, `/api/v1/keys/${id}`, { method: "DELETE", token });

  /**
   * 轮换本机密钥：控制面不回显已存密钥，所以先建一把新的；同名旧钥由调用方在新钥落盘后再删。
   * 碰到 `KEY_LIMIT` 只删本机同名旧钥里最老的一把再重试一次，别的名字（用户自建）的密钥从不碰。
   */
  const rotateKey = Effect.fn("GatewayAccount.rotateKey")(function* (
    target: Target,
    token: string,
  ) {
    const name = gatewayKeyName(NodeOS.hostname());
    const items = (yield* call(target, ApiKeyPage, "/api/v1/keys", { token })).items ?? [];
    const create = call(target, CreatedApiKey, "/api/v1/keys", {
      method: "POST",
      token,
      body: { name },
      recover: { KEY_LIMIT },
    });
    const full = () =>
      fail(
        "gateway_error",
        `${target.label} allows no more API keys. Delete one you no longer use, then sign in again.`,
      );
    let created = yield* create;
    let freed: number | undefined;
    if (isKeyLimit(created)) {
      freed = oldestGatewayKeyId(items, name);
      if (freed === undefined) return yield* full();
      yield* deleteKey(target, token, freed);
      created = yield* create;
      if (isKeyLimit(created)) return yield* full();
    }
    if (created.key.trim() === "") {
      yield* deleteKey(target, token, created.id).pipe(Effect.ignore);
      return yield* fail("gateway_error", `${target.label} created a key without echoing it.`);
    }
    return {
      key: created.key,
      id: created.id,
      stale: staleGatewayKeyIds(items, name, created.id).filter((id) => id !== freed),
    };
  });

  const disable = Effect.fn("GatewayAccount.disable")(function* (
    ids: ReadonlyArray<ProviderInstanceId>,
  ) {
    for (const instanceId of ids) {
      const instance = (yield* settings.getSettings).providerInstances[instanceId];
      if (instance === undefined) continue;
      yield* settings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: { ...instance, enabled: false },
      });
    }
    return ids;
  });

  /**
   * 写入并启用这次的实例，再停用同一来源里不再出现的：账号登录只管真实分组，
   * 粘贴密钥只管保留分组，两者互不顶掉。
   */
  const persist = Effect.fn("GatewayAccount.persist")(function* (
    target: Target,
    groups: ReadonlyArray<GatewayGroupAccess>,
    source: "account" | "key",
    email?: string,
  ) {
    const plan = buildGatewayInstances(target.gateway, target.origin, groups);
    const current = (yield* settings.getSettings).providerInstances;
    const hasN9 = plan.instances.some(([, instance]) => instance.driver === "n9");
    const masked = email === undefined || email === "" ? undefined : maskEmail(email);
    for (const [instanceId, instance] of plan.instances) {
      const next =
        masked === undefined
          ? instance
          : {
              ...instance,
              config: {
                ...(typeof instance.config === "object" && instance.config !== null
                  ? instance.config
                  : {}),
                [GATEWAY_ACCOUNT_EMAIL_KEY]: masked,
              },
            };
      yield* settings.updateProviderInstance(
        {
          operation: "upsert",
          instanceId,
          instance: mergeGatewayInstance(current[instanceId], next),
        },
        hasN9 ? { n9HarnessEnabled: true } : {},
      );
    }
    yield* disable(
      gatewayInstancesToDisable(
        target.gateway,
        current,
        new Set(plan.instances.map(([id]) => id)),
        source === "key"
          ? (groupId) => groupId === GATEWAY_API_KEY_GROUP_ID
          : (groupId) => groupId !== GATEWAY_API_KEY_GROUP_ID,
      ),
    );
    if (target.gateway === REQUIRED_GATEWAY_ACCOUNT) {
      yield* seedRoleModels(plan.configured);
    }
    return plan.configured;
  });

  /** The gateway's cheap text model (e.g. "deepseek-v4.1-flash") wherever a group offers it. */
  const textGenerationSelection = (configured: ReadonlyArray<GatewayConfiguredGroup>) => {
    const wanted = GATEWAY_ACCOUNTS[REQUIRED_GATEWAY_ACCOUNT].textGenerationModel;
    if (wanted === undefined) return undefined;
    const normalize = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/gu, "");
    for (const group of configured) {
      const model = group.models.find((id) => normalize(id) === normalize(wanted));
      const instance =
        group.instances.find((candidate) => candidate.driver !== "n9") ?? group.instances[0];
      if (model !== undefined && instance !== undefined) {
        return { instanceId: instance.instanceId, model };
      }
    }
    return undefined;
  };

  /** The required gateway's first group and model fill the default and role models left unset. */
  const seedRoleModels = Effect.fn("GatewayAccount.seedRoleModels")(function* (
    configured: ReadonlyArray<GatewayConfiguredGroup>,
  ) {
    const group = configured.find((candidate) => candidate.models.length > 0);
    // A CLI instance runs without Pi installed, so it is preferred over the N9 Harness one.
    const instance =
      group?.instances.find((candidate) => candidate.driver !== "n9") ?? group?.instances[0];
    const model = group?.models[0];
    if (instance === undefined || model === undefined) return;
    const selection = { instanceId: instance.instanceId, model };
    const textGeneration = textGenerationSelection(configured) ?? selection;
    const current = yield* settings.getSettings;
    // Text generation is never null; its built-in default (Codex) counts as unset.
    const textGenerationUnset =
      current.textGenerationModelSelection.instanceId === "codex" &&
      current.textGenerationModelSelection.model === DEFAULT_TEXT_GENERATION_MODEL;
    yield* settings.updateSettings({
      ...(current.defaultModelSelection === null ? { defaultModelSelection: selection } : {}),
      ...(textGenerationUnset ? { textGenerationModelSelection: textGeneration } : {}),
      ...(current.requirementsModelSelection === null
        ? { requirementsModelSelection: selection }
        : {}),
      ...(current.builderModelSelection === null ? { builderModelSelection: selection } : {}),
      ...(current.interrogateModelSelection === null
        ? { interrogateModelSelection: selection }
        : {}),
    });
  });

  /** Lists one group's models with its key; a group without models is skipped, not an error. */
  const discoverGroup = Effect.fn("GatewayAccount.discoverGroup")(function* (
    target: Target,
    group: { readonly id: number; readonly name: string; readonly platform: string },
    apiKey: string,
    skipped: GatewaySkippedGroup[],
  ) {
    const plan = gatewayPlatformPlan(group.platform);
    if (plan === undefined) return [];
    const discovered = yield* discoverProviderModels(
      { protocol: plan.protocol, baseUrl: gatewayBaseUrl(target.origin, plan.protocol), apiKey },
      discoveryOptions,
    ).pipe(Effect.provideContext(discoveryContext), Effect.option);
    if (discovered._tag === "None" || discovered.value.models.length === 0) {
      skipped.push({
        groupName: group.name,
        platform: group.platform,
        reason: discovered._tag === "None" ? "model_discovery_failed" : "no_models",
      });
      return [];
    }
    return [
      {
        groupId: group.id,
        groupName: group.name,
        platform: group.platform,
        apiKey,
        models: discovered.value.models,
      } satisfies GatewayGroupAccess,
    ];
  });

  /** NOEXP: the group's `N9 · <group>` key when the gateway still lists it, else a new one. */
  const sub2apiKeyFor = Effect.fn("GatewayAccount.sub2apiKeyFor")(function* (
    target: Target,
    token: string,
    group: { readonly id: number; readonly name: string },
  ) {
    const name = `${SUB2API_KEY_PREFIX}${group.name}`;
    const page = yield* call(
      target,
      Sub2apiKeyPage,
      `/api/v1/keys?page=1&page_size=100&group_id=${group.id}`,
      { token },
    );
    const existing = (page.items ?? []).find(
      (key) =>
        key.name === name &&
        key.group_id === group.id &&
        (key.status ?? "active") === "active" &&
        key.key.length > 0,
    );
    if (existing !== undefined) return existing.key;
    const created = yield* call(target, Sub2apiKey, "/api/v1/keys", {
      method: "POST",
      token,
      body: { name, group_id: group.id },
    });
    return created.key;
  });

  /** NOEXP: every available group with a supported platform, each with its reused key. */
  const configureSub2api = Effect.fn("GatewayAccount.configureSub2api")(function* (
    target: Target,
    token: string,
  ) {
    const groups = yield* call(target, Groups, "/api/v1/groups/available", { token });
    const skipped: GatewaySkippedGroup[] = [];
    const accesses = yield* Effect.forEach(
      groups,
      (group) =>
        Effect.gen(function* () {
          if (gatewayPlatformPlan(group.platform) === undefined) {
            skipped.push({
              groupName: group.name,
              platform: group.platform,
              reason: "unsupported_platform",
            });
            return [];
          }
          const apiKey = yield* sub2apiKeyFor(target, token, group);
          return yield* discoverGroup(target, group, apiKey, skipped);
        }),
      { concurrency: 4 },
    );
    return { accesses: accesses.flat(), skipped, rotated: undefined };
  });

  /** Berserk: the one implicit group with a freshly rotated key. */
  const configureControlplane = Effect.fn("GatewayAccount.configureControlplane")(function* (
    target: Target,
    token: string,
  ) {
    const skipped: GatewaySkippedGroup[] = [];
    const rotated = yield* rotateKey(target, token);
    const accesses = yield* discoverGroup(target, IMPLICIT_GROUP, rotated.key, skipped);
    return { accesses, skipped, rotated };
  });

  const configure = (target: Target, token: string) =>
    isControlplane(target.gateway)
      ? configureControlplane(target, token)
      : configureSub2api(target, token);

  /**
   * NOEXP (sub2api) answers a TOTP account with a temp token for `/auth/login/2fa`. The
   * controlplane has none: it answers 401 `TOTP_REQUIRED` and the second step signs in again with
   * the same credentials plus `totp_code`, so the `tempToken` sent to clients is an opaque marker.
   */
  const login = Effect.fn("GatewayAccount.login")(function* (input: GatewayLoginInput) {
    const target = targetOf(input);
    if (!isControlplane(target.gateway)) {
      const auth =
        input.tempToken !== undefined && input.totpCode !== undefined
          ? yield* call(
              target,
              Sub2apiAuth,
              "/api/v1/auth/login/2fa",
              { method: "POST", body: { temp_token: input.tempToken, totp_code: input.totpCode } },
              "invalid_totp",
            )
          : yield* call(
              target,
              Sub2apiAuth,
              "/api/v1/auth/login",
              {
                method: "POST",
                body: { email: input.email, password: Redacted.value(input.password) },
              },
              "invalid_credentials",
            );
      if ("requires_2fa" in auth) {
        return {
          _tag: "needs_2fa",
          tempToken: auth.temp_token,
          emailMasked: auth.user_email_masked ?? "",
        } as const;
      }
      return yield* signedIn(target, fromSub2api(auth), input.email);
    }
    const totpCode = input.tempToken === undefined ? undefined : input.totpCode;
    const session = yield* call(
      target,
      BearerSession,
      "/api/v1/auth/login",
      {
        method: "POST",
        body: {
          email: input.email,
          password: Redacted.value(input.password),
          session_mode: "bearer",
          ...(totpCode === undefined ? {} : { totp_code: totpCode }),
        },
        reasons: LOGIN_REASONS,
      },
      "invalid_credentials",
    ).pipe(Effect.result);
    if (session._tag === "Success") {
      return yield* signedIn(target, fromBearer(session.success), input.email);
    }
    if (totpCode === undefined && session.failure.reason === "invalid_totp") {
      return {
        _tag: "needs_2fa",
        tempToken: yield* random.uuidV4(),
        emailMasked: maskEmail(input.email),
      } as const;
    }
    return yield* session.failure;
  });

  /** A gateway session from any sign-in: configure the groups, then always end the session. */
  const signedIn = Effect.fn("GatewayAccount.signedIn")(function* (
    target: Target,
    session: GatewaySession,
    fallbackEmail: string,
  ) {
    const revoke = call(target, Schema.Unknown, "/api/v1/auth/logout", {
      method: "POST",
      token: session.token,
      ...(isControlplane(target.gateway)
        ? {}
        : {
            body: session.refreshToken === undefined ? {} : { refresh_token: session.refreshToken },
          }),
    }).pipe(Effect.ignore);
    const email = session.email ?? fallbackEmail;
    const { configured, skipped } = yield* Effect.gen(function* () {
      const { accesses, skipped, rotated } = yield* configure(target, session.token);
      // Fail closed: a Berserk key that never reached settings (secret store refused it) is
      // revoked again, and the old keys stay until a new one is saved.
      const configured = yield* persist(target, accesses, "account", email).pipe(
        Effect.tapError(() =>
          rotated === undefined
            ? Effect.void
            : deleteKey(target, session.token, rotated.id).pipe(Effect.ignore),
        ),
      );
      for (const id of rotated?.stale ?? []) {
        yield* deleteKey(target, session.token, id).pipe(Effect.ignore);
      }
      return { configured, skipped };
    }).pipe(Effect.ensuring(revoke));
    return {
      _tag: "done",
      email,
      configured,
      skipped,
    } as const;
  });

  const deviceStart = Effect.fn("GatewayAccount.deviceStart")(function* (
    input: GatewayDeviceStartInput,
  ) {
    const target = targetOf(input);
    const code = yield* call(target, DeviceCode, "/api/v1/auth/device/code", {
      method: "POST",
      body: { client_id: "n9", client_name: `N9 · ${NodeOS.hostname()}`.slice(0, 64) },
      // Only a gateway without the route lacks browser sign-in; a refusal is not a reason to ask for a password.
      missingReason: "unsupported",
    });
    const verificationUrl = code.verification_uri_complete ?? code.verification_uri;
    // Clients open this URL as is, so it must stay on the gateway the user chose.
    if (!sameOrigin(verificationUrl, target.site)) {
      return yield* fail(
        "gateway_error",
        `${target.label} sent a sign-in page outside ${target.site}.`,
      );
    }
    return {
      deviceCode: code.device_code,
      userCode: code.user_code,
      verificationUrl,
      expiresInSeconds: Math.max(0, Math.round(code.expires_in)),
      intervalSeconds: deviceIntervalOf(code.interval),
    };
  });

  const devicePoll = Effect.fn("GatewayAccount.devicePoll")(function* (
    input: GatewayDevicePollInput,
  ) {
    const target = targetOf(input);
    // Before approval a code survives outages, so clients keep polling on `network_error`.
    const token = yield* call(target, DeviceToken, "/api/v1/auth/device/token", {
      method: "POST",
      body: { device_code: input.deviceCode },
      transient: true,
    });
    if (token.status === "pending" || token.status === "slow_down") {
      return { _tag: "pending", intervalSeconds: deviceIntervalOf(token.interval) } as const;
    }
    if (token.status !== "approved") {
      return token.status === "denied"
        ? ({ _tag: "denied" } as const)
        : ({ _tag: "expired" } as const);
    }
    const sessionToken = token.token ?? token.access_token;
    if (sessionToken === undefined) {
      return yield* fail(
        "gateway_error",
        `${target.label} approved the sign-in without a session.`,
      );
    }
    // The code is spent once approved, so a later outage must not read as "poll again".
    return yield* signedIn(
      target,
      {
        token: sessionToken,
        ...(token.refresh_token === undefined ? {} : { refreshToken: token.refresh_token }),
        ...(token.user?.email === undefined ? {} : { email: token.user.email }),
      },
      "",
    ).pipe(
      Effect.catchIf(
        (error) => error._tag === "NoexpLoginError" && error.reason === "network_error",
        (error) => Effect.fail(fail("gateway_error", error.message)),
      ),
    );
  });

  const registerOptions = Effect.fn("GatewayAccount.registerOptions")(function* (
    input: GatewayRegisterOptionsInput,
  ) {
    const target = targetOf(input);
    const registerUrl = `${target.site}/register`;
    if (isControlplane(target.gateway)) {
      const settings = yield* call(target, PublicSettings, "/api/v1/settings/public", {
        missing: { registration_enabled: true },
      });
      return {
        registrationEnabled: settings.registration_enabled === true,
        emailVerifyRequired: settings.email_verification_required === true,
        // The controlplane has no invitation codes.
        invitationCodeRequired: false,
        captchaRequired: settings.turnstile_required === true,
        registerUrl,
      } satisfies GatewayRegisterOptions;
    }
    const settings = yield* call(target, PublicSettings, "/api/v1/settings/public", {});
    return {
      registrationEnabled: settings.registration_enabled === true,
      emailVerifyRequired: settings.email_verify_enabled === true,
      invitationCodeRequired: settings.invitation_code_enabled === true,
      captchaRequired:
        settings.turnstile_enabled === true ||
        settings.tencent_captcha_enabled === true ||
        settings.aliyun_captcha_enabled === true,
      registerUrl,
    } satisfies GatewayRegisterOptions;
  });

  /** Closed or captcha-guarded sign-up fails before N9 sends anything the gateway would refuse. */
  const requireOpenRegistration = Effect.fn("GatewayAccount.requireOpenRegistration")(function* (
    input: GatewayRegisterOptionsInput,
  ) {
    const options = yield* registerOptions(input);
    if (!options.registrationEnabled || options.captchaRequired) {
      return yield* fail(
        "register_unavailable",
        options.registrationEnabled
          ? `${targetOf(input).label} asks for a captcha to sign up. Create the account on its page.`
          : `${targetOf(input).label} is not accepting new accounts.`,
      );
    }
    return options;
  });

  const sendVerifyCode = Effect.fn("GatewayAccount.sendVerifyCode")(function* (
    input: GatewaySendVerifyCodeInput,
  ) {
    yield* requireOpenRegistration(input);
    const sent = yield* call(targetOf(input), SentVerifyCode, "/api/v1/auth/send-verify-code", {
      method: "POST",
      body: { email: input.email },
      reasons: CAPTCHA_SIGN_UP_REASONS,
    });
    return { countdownSeconds: Math.max(0, Math.round(sent.countdown ?? 60)) };
  });

  const register = Effect.fn("GatewayAccount.register")(function* (input: GatewayRegisterInput) {
    yield* requireOpenRegistration(input);
    const target = targetOf(input);
    const body = {
      email: input.email,
      password: Redacted.value(input.password),
      ...(input.verifyCode === undefined ? {} : { verify_code: input.verifyCode }),
      ...(input.invitationCode === undefined ? {} : { invitation_code: input.invitationCode }),
    };
    const session = isControlplane(target.gateway)
      ? fromBearer(
          yield* call(target, BearerSession, "/api/v1/auth/register", {
            method: "POST",
            body: { ...body, session_mode: "bearer" },
            reasons: REGISTER_REASONS,
          }),
        )
      : fromSub2api(
          yield* call(target, Sub2apiSession, "/api/v1/auth/register", { method: "POST", body }),
        );
    return yield* signedIn(target, session, input.email);
  });

  /** 一次 `/models` 定不了协议：先按 OpenAI 列，网关不认再按 Anthropic 列。 */
  const listKeyModels = Effect.fn("GatewayAccount.listKeyModels")(function* (
    target: Target,
    apiKey: string,
  ) {
    const attempt = (protocol: ProviderRelayDiscoveryProtocol) =>
      discoverProviderModels(
        { protocol, baseUrl: gatewayBaseUrl(target.origin, protocol), apiKey },
        discoveryOptions,
      ).pipe(Effect.provideContext(discoveryContext));
    return yield* attempt("openai-chat").pipe(
      Effect.catchIf(
        (first) => first.reason !== "network_error",
        () => attempt("anthropic"),
      ),
      Effect.map((result) => result.models),
      Effect.mapError((error) =>
        error.reason === "unauthorized" || error.reason === "forbidden"
          ? fail("invalid_credentials", `${target.label} rejected this API key.`)
          : error.reason === "network_error"
            ? fail("network_error", `Could not reach ${target.label}: ${error.message}`)
            : fail("gateway_error", error.message),
      ),
    );
  });

  const keyLogin = Effect.fn("GatewayAccount.keyLogin")(function* (input: GatewayKeyLoginInput) {
    const target = targetOf(input);
    const apiKey = Redacted.value(input.apiKey).trim();
    if (apiKey === "") return yield* fail("invalid_credentials", "The API key is empty.");
    const models = yield* listKeyModels(target, apiKey);
    if (models.length === 0) {
      return yield* fail("gateway_error", `${target.label} lists no models for this API key.`);
    }
    // The dataplane serves `/v1/models` without a key, so only `/v1/usage` can refuse one.
    if (isControlplane(target.gateway)) {
      const reading = yield* readUsage(target.gateway, target.origin, apiKey, yield* DateTime.now);
      if (reading.state === "invalid") {
        return yield* fail("invalid_credentials", `${target.label} rejected this API key.`);
      }
    }
    const configured = yield* persist(
      target,
      [
        {
          groupId: GATEWAY_API_KEY_GROUP_ID,
          groupName: API_KEY_GROUP_NAME,
          platform: keyPlatformOf(models),
          apiKey,
          models,
        },
      ],
      "key",
    );
    return { _tag: "done", email: "", configured, skipped: [] } as const;
  });

  const logout = Effect.fn("GatewayAccount.logout")(function* (
    gateway: GatewayAccountId = DEFAULT_GATEWAY,
  ) {
    const current = (yield* settings.getSettings).providerInstances;
    return { disabled: yield* disable(gatewayInstancesToDisable(gateway, current)) };
  });

  const secrets = yield* SecretResolver.SecretResolver;

  /** 分组里第一个存了密钥的实例的密钥；读不到的引用视为没有。 */
  const groupKey = Effect.fn("GatewayAccount.groupKey")(function* (group: GatewayGroupInstances) {
    for (const [, instance] of group.instances) {
      const stored = relayInstanceCredentialSource(instance).apiKey;
      if (stored === undefined) continue;
      if (!isSecretReference(stored)) {
        if (stored.trim() !== "") return stored.trim();
        continue;
      }
      const [value] = yield* secrets.read([stored]).pipe(Effect.orElseSucceed(() => [undefined]));
      if (value !== undefined && value.trim() !== "") return value.trim();
    }
    return undefined;
  });

  /** 分组落盘时的网关地址：取自它 Harness 实例的 Base URL。 */
  const groupOrigin = (gateway: GatewayAccountId, group: GatewayGroupInstances): string => {
    const harness = group.instances.find(([id]) => id === group.harnessId)?.[1];
    return (
      gatewayOriginOf(
        harness === undefined ? undefined : relayInstanceCredentialSource(harness).baseUrl,
      ) ?? defaultOrigin(gateway)
    );
  };

  /**
   * 用这把密钥读账号余额（`GET /v1/usage`）；401/403 视为密钥失效，其余失败视为暂不可读。
   * NOEXP 另按本月天数要逐日花费；Berserk 只读余额。
   */
  const readUsage = (
    gateway: GatewayAccountId,
    origin: string,
    apiKey: string,
    now: DateTime.Utc,
  ): Effect.Effect<KeyReading> => {
    const today = DateTime.formatIso(now);
    const spends = !GATEWAY_ACCOUNTS[gateway].balanceOnly;
    const query = spends ? `?days=${Number(today.slice(8, 10))}&timezone=UTC` : "";
    return Effect.tryPromise({
      try: async (signal) => {
        const response = await fetchFn(`${origin}/v1/usage${query}`, {
          method: "GET",
          redirect: "error",
          signal,
          headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
        });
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
          return { state: "invalid", monthSpend: null };
        }
        const body = response.ok ? decodeUsage(response.text) : undefined;
        if (body === undefined || body._tag === "None") {
          return { state: "unavailable", monthSpend: null };
        }
        const usage = body.value;
        const balance = netUsageBalance(usage.balance, usage.debt);
        const daily = spends ? (usage.daily_usage ?? undefined) : undefined;
        return {
          state: usage.isValid === false ? "invalid" : "active",
          ...(balance === undefined ? {} : { balance }),
          monthSpend: noexpMonthSpend(daily, today.slice(0, 7)),
          ...(daily === undefined
            ? {}
            : { todaySpend: noexpMonthSpend(daily, today.slice(0, 10)) ?? 0 }),
        };
      }),
      Effect.orElseSucceed((): KeyReading => ({ state: "unavailable", monthSpend: null })),
    );
  };

  const statusCache = yield* Ref.make<
    ReadonlyMap<
      GatewayAccountId,
      { readonly fingerprint: string; readonly at: number; readonly value: GatewayStatusResult }
    >
  >(new Map());
  const statusLock = yield* Semaphore.make(1);

  const status = Effect.fn("GatewayAccount.status")(function* (
    gateway: GatewayAccountId = DEFAULT_GATEWAY,
  ) {
    const groups = gatewayGroupsOf(gateway, (yield* settings.getSettings).providerInstances).filter(
      (group) => group.enabled,
    );
    if (groups.length === 0) return { account: null };
    const keys = yield* Effect.forEach(groups, groupKey);
    const origins = groups.map((group) => groupOrigin(gateway, group));
    const readingKey = (index: number) => {
      const key = keys[index];
      return key === undefined ? undefined : `${origins[index]}\n${key}`;
    };
    // Held in memory only, so a re-login with new keys or another group list misses the cache.
    const fingerprint = groups
      .map((group, index) => `${group.groupId}:${readingKey(index) ?? ""}`)
      .join("\n");
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const cached = (yield* Ref.get(statusCache)).get(gateway);
    if (cached?.fingerprint === fingerprint && nowMs - cached.at < STATUS_TTL_MS) {
      return cached.value;
    }
    const distinct = new Map<string, { readonly origin: string; readonly key: string }>();
    groups.forEach((_, index) => {
      const id = readingKey(index);
      const key = keys[index];
      if (id !== undefined && key !== undefined) {
        distinct.set(id, { origin: origins[index]!, key });
      }
    });
    const readings = new Map(
      yield* Effect.forEach(
        [...distinct.entries()],
        ([id, { origin, key }]) =>
          Effect.map(readUsage(gateway, origin, key, now), (reading) => [id, reading] as const),
        { concurrency: 4 },
      ),
    );
    const withBalance = [...readings.values()].find((reading) => reading.balance !== undefined);
    const balance = withBalance?.balance ?? null;
    const spends = [...readings.values()].flatMap((reading) =>
      reading.monthSpend === null ? [] : [reading.monthSpend],
    );
    const todaySpends = [...readings.values()].flatMap((reading) =>
      reading.todaySpend === undefined ? [] : [reading.todaySpend],
    );
    const { currency, lowBalance } = GATEWAY_ACCOUNTS[gateway];
    const accountEmail = groups
      .filter((group) => group.groupId !== GATEWAY_API_KEY_GROUP_ID)
      .flatMap((group) => group.instances)
      .map(([, instance]) => gatewayAccountEmailOf(instance.config))
      .find((value) => value !== undefined);
    const value: GatewayStatusResult = {
      account: {
        balance,
        currency,
        lowBalance: lowBalance !== null && balance !== null && balance < lowBalance,
        monthSpend: spends.length === 0 ? null : spends.reduce((sum, spend) => sum + spend, 0),
        ...(todaySpends.length === 0
          ? {}
          : { todaySpend: todaySpends.reduce((sum, spend) => sum + spend, 0) }),
        ...(accountEmail === undefined ? {} : { email: accountEmail }),
        groups: groups.map((group, index): GatewayGroupStatus => {
          const id = readingKey(index);
          const reading = id === undefined ? undefined : readings.get(id);
          const harness = (
            group.instances.find(([id]) => id === group.harnessId) ?? group.instances[0]
          )?.[1];
          const stored = harness === undefined ? undefined : storedModels(harness.config);
          return {
            groupId: group.groupId,
            label: group.label,
            instanceIds: group.instances.map(([instanceId]) => instanceId),
            state: reading?.state ?? "invalid",
            monthSpend: reading?.monthSpend ?? null,
            models: (stored ?? []).map((model) => (typeof model === "string" ? model : model.slug)),
            customModels: gatewayCustomModelsOf(harness?.config),
          };
        }),
        origin:
          origins[groups.findIndex((group) => group.groupId !== GATEWAY_API_KEY_GROUP_ID)] ??
          origins[0]!,
        fetchedAt: DateTime.formatIso(now),
      },
    };
    yield* Ref.update(statusCache, (cache) =>
      new Map(cache).set(gateway, { fingerprint, at: nowMs, value }),
    );
    return value;
  }, statusLock.withPermits(1));

  const refreshModels = Effect.gen(function* () {
    const updated: ProviderInstanceId[] = [];
    for (const gateway of GATEWAY_ACCOUNT_IDS) {
      const groups = gatewayGroupsOf(
        gateway,
        (yield* settings.getSettings).providerInstances,
      ).filter((group) => group.enabled);
      for (const group of groups) {
        const harness = group.instances.find(([id]) => id === group.harnessId);
        const discovered = harness === undefined ? undefined : yield* discoverFor(...harness);
        // An empty or failed listing is a gateway hiccup, never a reason to wipe the picker.
        if (discovered === undefined || discovered.length === 0) continue;
        for (const [instanceId] of group.instances) {
          const latest = (yield* settings.getSettings).providerInstances[instanceId];
          if (latest === undefined) continue;
          const config = isRecord(latest.config) ? latest.config : {};
          const stored = decodeCustomModels(config);
          // A list this build can't read is left alone rather than replaced.
          if (stored._tag === "None" && config.customModels !== undefined) continue;
          const current = stored._tag === "Some" ? stored.value.customModels : [];
          const merged = mergeGatewayCustomModels(
            current,
            discovered,
            gatewayCustomModelsOf(config),
          );
          if (sameCustomModels(current, merged)) continue;
          yield* settings.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { ...latest, config: { ...config, customModels: merged } },
          });
          updated.push(instanceId);
        }
      }
    }
    return updated;
  }).pipe(Effect.withSpan("GatewayAccount.refreshModels"));

  const discoverFor = (harnessId: ProviderInstanceId, harness: ProviderInstanceConfig) => {
    const baseUrl = relayInstanceCredentialSource(harness).baseUrl;
    const protocol = decodeProtocol(harness.config);
    if (baseUrl === undefined || protocol._tag === "None") return Effect.undefined;
    return discoverProviderModels(
      {
        protocol: protocol.value.protocol satisfies ProviderRelayDiscoveryProtocol,
        baseUrl,
        instanceId: harnessId,
      },
      discoveryOptions,
    ).pipe(
      Effect.provideContext(discoveryContext),
      Effect.map((result) => result.models),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const setCustomModels = Effect.fn("GatewayAccount.setCustomModels")(function* (
    input: GatewaySetCustomModelsInput,
  ) {
    const gateway = input.gateway ?? DEFAULT_GATEWAY;
    const custom = [...new Set(input.models.map((slug) => slug.trim()))];
    const group = gatewayGroupsOf(gateway, (yield* settings.getSettings).providerInstances).find(
      (candidate) => candidate.groupId === input.groupId,
    );
    const updated: ProviderInstanceId[] = [];
    for (const [instanceId] of group?.instances ?? []) {
      const latest = (yield* settings.getSettings).providerInstances[instanceId];
      if (latest === undefined) continue;
      const config = isRecord(latest.config) ? latest.config : {};
      const stored = storedModels(config);
      // A list this build can't read is left alone rather than replaced.
      if (stored === undefined && config.customModels !== undefined) continue;
      const dropped = new Set(
        gatewayCustomModelsOf(config).filter((slug) => !custom.includes(slug)),
      );
      const kept = (stored ?? []).filter(
        (model) => !dropped.has(typeof model === "string" ? model : model.slug),
      );
      yield* settings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: {
          ...latest,
          config: {
            ...config,
            customModels: withCustomModels(kept, custom),
            [GATEWAY_CUSTOM_MODELS_KEY]: custom,
          },
        },
      });
      updated.push(instanceId);
    }
    yield* Ref.update(statusCache, (cache) => {
      const next = new Map(cache);
      next.delete(gateway);
      return next;
    });
    return { updated };
  });

  return GatewayAccount.of({
    login,
    deviceStart,
    devicePoll,
    registerOptions,
    sendVerifyCode,
    register,
    keyLogin,
    logout,
    status,
    refreshModels,
    setCustomModels,
  });
});

const sameOrigin = (url: string, origin: string): boolean => {
  try {
    return new URL(url).origin === new URL(origin).origin;
  } catch {
    return false;
  }
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const storedModels = (config: unknown) => {
  const decoded = decodeCustomModels(config);
  return decoded._tag === "Some" ? decoded.value.customModels : undefined;
};

export const layer = Layer.effect(GatewayAccount, make());

/** 与提供方健康检查同一间隔、同一后台策略，不另起定时框架。 */
export const layerModelRefresh = Layer.effectDiscard(
  Effect.gen(function* () {
    const account = yield* GatewayAccount;
    const settings = yield* ServerSettingsService;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const interval = settings.getSettings.pipe(
      Effect.map(
        (current) => resolveServerBackgroundActivitySettings(current).providerHealthRefreshInterval,
      ),
      Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
    );
    yield* Effect.forever(
      interval.pipe(
        Effect.flatMap((wait) => Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds")),
        Effect.andThen(interval),
        Effect.flatMap((current) =>
          Duration.isPositive(current)
            ? backgroundPolicy.shouldRunScopeWork({ type: "provider-status" })
            : Effect.succeed(false),
        ),
        Effect.flatMap((shouldRun) => (shouldRun ? account.refreshModels : Effect.void)),
        Effect.ignoreCause({ log: true }),
      ),
    ).pipe(Effect.forkScoped);
  }),
);
