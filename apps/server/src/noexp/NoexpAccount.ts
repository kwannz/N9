// 职责：网关账号（NOEXP、Berserk）密码登录、邮箱注册、浏览器设备授权或粘贴密钥配置 `<网关>-*` 实例、退出停用、读余额、重列模型。
// 边界：网关 HTTP 只在这里；映射与合并规则在 noexpInstances.ts；模型探测复用 relayModelDiscovery。
// 不变量：密码/JWT 只活在本次调用内存、结束总会注销 JWT；只新建、从不删除网关密钥，按稳定名复用；
// 没有分组接口的网关（berserkserver）落在唯一隐式分组；返回值与日志里从不出现 API 密钥。
import {
  CustomModelSetting,
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  DEFAULT_TEXT_GENERATION_MODEL,
  GATEWAY_ACCOUNT_IDS,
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
  type NoexpGroupStatus,
  type NoexpKeyLoginInput,
  type NoexpKeyState,
  type NoexpLoginInput,
  NoexpLoginError,
  type NoexpLoginFailureReason,
  type NoexpConfiguredGroup,
  type NoexpLoginResult,
  type NoexpSetCustomModelsInput,
  type NoexpSkippedGroup,
  type NoexpStatusResult,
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
  buildNoexpInstances,
  GATEWAY_ACCOUNT_EMAIL_KEY,
  gatewayAccountEmailOf,
  maskEmail,
  GATEWAY_CUSTOM_MODELS_KEY,
  gatewayCustomModelsOf,
  gatewayOriginOf,
  keyPlatformOf,
  mergeNoexpCustomModels,
  noexpGroupsOf,
  noexpMonthSpend,
  sameCustomModels,
  withCustomModels,
  type NoexpGroupInstances,
  mergeNoexpInstance,
  noexpBaseUrl,
  noexpInstancesToDisable,
  noexpPlatformPlan,
  type NoexpGroupAccess,
} from "./noexpInstances.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const KEY_NAME_PREFIX = "N9 · ";
const API_KEY_GROUP_NAME = "API key";

const Envelope = Schema.Struct({
  code: Schema.optionalKey(Schema.Number),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Unknown),
});
const Session = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.Struct({ email: Schema.optionalKey(Schema.String) })),
});
const AuthData = Schema.Union([
  Schema.Struct({
    requires_2fa: Schema.Literal(true),
    temp_token: Schema.String,
    user_email_masked: Schema.optionalKey(Schema.String),
  }),
  Session,
]);
/** Device authorization, specified alongside the Berserk gateway (`/api/v1/auth/device/*`). */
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
  Schema.Struct({ status: Schema.Literal("approved"), ...Session.fields }),
]);
const DEFAULT_DEVICE_INTERVAL_SECONDS = 5;
const deviceIntervalOf = (interval: number | undefined) =>
  Math.max(1, Math.round(interval ?? DEFAULT_DEVICE_INTERVAL_SECONDS));
const Groups = Schema.Array(
  Schema.Struct({ id: Schema.Number, name: Schema.String, platform: Schema.String }),
);
const ApiKey = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  group_id: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  status: Schema.optionalKey(Schema.String),
});
const ApiKeyPage = Schema.Struct({ items: Schema.NullOr(Schema.Array(ApiKey)) });
/** berserkserver has no groups: one implicit OpenAI-compatible group, keys created without `group_id`. */
const IMPLICIT_GROUPS: typeof Groups.Type = [{ id: 1, name: "DeepSeek", platform: "deepseek" }];
/** `GET /api/v1/settings/public` fields the sign-up form depends on; absent means off. */
const PublicSettings = Schema.Struct({
  registration_enabled: Schema.optionalKey(Schema.Boolean),
  email_verify_enabled: Schema.optionalKey(Schema.Boolean),
  invitation_code_enabled: Schema.optionalKey(Schema.Boolean),
  turnstile_enabled: Schema.optionalKey(Schema.Boolean),
  tencent_captcha_enabled: Schema.optionalKey(Schema.Boolean),
  aliyun_captcha_enabled: Schema.optionalKey(Schema.Boolean),
});
const SentVerifyCode = Schema.Struct({ countdown: Schema.optionalKey(Schema.Number) });

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope));

/** `GET /v1/usage`（CC Switch 兼容，非信封格式）里本模块用到的字段。 */
const UsageBody = Schema.Struct({
  isValid: Schema.optionalKey(Schema.Boolean),
  balance: Schema.optionalKey(Schema.Number),
  unit: Schema.optionalKey(Schema.String),
  daily_usage: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.Struct({ date: Schema.String, actual_cost: Schema.Number }))),
  ),
});
const decodeUsage = Schema.decodeUnknownOption(Schema.fromJsonString(UsageBody));

const STATUS_TTL_MS = 60_000;

interface KeyReading {
  readonly state: NoexpKeyState;
  readonly balance?: number;
  readonly currency?: string;
  readonly monthSpend: number | null;
  readonly todaySpend?: number;
}

/** 一次登录打交道的网关：哪个账号、哪个地址。 */
interface Target {
  readonly gateway: GatewayAccountId;
  readonly origin: string;
  readonly label: string;
}

const ProtocolConfig = Schema.Struct({
  protocol: Schema.Literals(["anthropic", "openai-responses", "openai-chat"]),
});
const decodeProtocol = Schema.decodeUnknownOption(ProtocolConfig);
const decodeCustomModels = Schema.decodeUnknownOption(
  Schema.Struct({ customModels: Schema.Array(CustomModelSetting) }),
);

export interface NoexpAccountOptions {
  /** 测试用：替换所有网关的默认地址。 */
  readonly origin?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export class NoexpAccount extends Context.Service<
  NoexpAccount,
  {
    readonly login: (
      input: NoexpLoginInput,
    ) => Effect.Effect<NoexpLoginResult, NoexpLoginError | ServerSettingsError>;
    /** 粘贴一把网关 API 密钥：列出它的模型，配置保留分组 0 的实例。 */
    readonly keyLogin: (
      input: NoexpKeyLoginInput,
    ) => Effect.Effect<NoexpLoginResult, NoexpLoginError | ServerSettingsError>;
    /** Starts a browser sign-in; `unsupported` when the gateway has no device authorization. */
    readonly deviceStart: (
      input: GatewayDeviceStartInput,
    ) => Effect.Effect<GatewayDeviceStartResult, NoexpLoginError>;
    /** One poll; once the user approves, configures the account exactly as a password sign-in. */
    readonly devicePoll: (
      input: GatewayDevicePollInput,
    ) => Effect.Effect<GatewayDevicePollResult, NoexpLoginError | ServerSettingsError>;
    /** Reads the gateway's public settings: whether sign-up is open and what its form needs. */
    readonly registerOptions: (
      input: GatewayRegisterOptionsInput,
    ) => Effect.Effect<GatewayRegisterOptions, NoexpLoginError>;
    readonly sendVerifyCode: (
      input: GatewaySendVerifyCodeInput,
    ) => Effect.Effect<GatewaySendVerifyCodeResult, NoexpLoginError>;
    /** Creates the account, then configures it exactly as a password sign-in. */
    readonly register: (
      input: GatewayRegisterInput,
    ) => Effect.Effect<NoexpLoginResult, NoexpLoginError | ServerSettingsError>;
    readonly logout: (
      gateway?: GatewayAccountId,
    ) => Effect.Effect<
      { readonly disabled: ReadonlyArray<ProviderInstanceId> },
      ServerSettingsError
    >;
    /** 余额、当月花费与各分组密钥状态；60s 内同一组密钥复用上次结果。 */
    readonly status: (
      gateway?: GatewayAccountId,
    ) => Effect.Effect<NoexpStatusResult, ServerSettingsError>;
    /** 重新列出每个网关每个启用分组的模型，集合变了才改写实例；返回被改写的实例。 */
    readonly refreshModels: Effect.Effect<ReadonlyArray<ProviderInstanceId>, ServerSettingsError>;
    /** 替换一个分组里用户自加的模型 id；返回被改写的实例。 */
    readonly setCustomModels: (
      input: NoexpSetCustomModelsInput,
    ) => Effect.Effect<
      { readonly updated: ReadonlyArray<ProviderInstanceId> },
      ServerSettingsError
    >;
  }
>()("n9/noexp/NoexpAccount") {}

const fail = (reason: NoexpLoginFailureReason, message: string) =>
  new NoexpLoginError({ reason, message: redactRelayCredentials(message) });

const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const make = Effect.fn("NoexpAccount.make")(function* (options: NoexpAccountOptions = {}) {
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
    const gateway = input.gateway ?? "noexp";
    return {
      gateway,
      origin: input.origin ?? defaultOrigin(gateway),
      label: GATEWAY_ACCOUNTS[gateway].label,
    };
  };

  /** 4xx（429 除外）在登录步骤里是用户输错，用 `rejected` 归类；其余都是网关故障。 */
  const call = Effect.fn("NoexpAccount.call")(
    function* <A>(
      target: Target,
      schema: Schema.Decoder<A>,
      path: string,
      init: {
        readonly method?: string;
        readonly token?: string;
        readonly body?: unknown;
        readonly idempotencyKey?: string;
        /** Returned as is when the gateway has no such route (HTTP 404/405). */
        readonly missing?: A;
      },
      rejected?: NoexpLoginFailureReason,
    ) {
      const body =
        init.body === undefined ? undefined : yield* encodeJson(init.body).pipe(Effect.orDie);
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetchFn(`${target.origin}${path}`, {
            method: init.method ?? "GET",
            redirect: "error",
            signal,
            headers: {
              accept: "application/json",
              ...(init.body === undefined ? {} : { "content-type": "application/json" }),
              ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
              ...(init.idempotencyKey === undefined
                ? {}
                : { "idempotency-key": init.idempotencyKey }),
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
        const userError =
          response.status >= 400 && response.status < 500 && response.status !== 429;
        // Only a wrong code keeps the 2FA step; an expired 2FA session must restart from the password.
        const expired2fa =
          rejected === "invalid_totp" &&
          !(envelope._tag === "Some" && envelope.value.reason === "TOTP_INVALID_CODE");
        return yield* fail(
          userError && rejected && !expired2fa ? rejected : "gateway_error",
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

  const keyFor = Effect.fn("NoexpAccount.keyFor")(function* (
    target: Target,
    token: string,
    group: { readonly id: number; readonly name: string },
    implicit: boolean,
  ) {
    const name = `${KEY_NAME_PREFIX}${group.name}`;
    const page = yield* call(
      target,
      ApiKeyPage,
      implicit
        ? `/api/v1/keys?page=1&page_size=100&search=${encodeURIComponent(name)}`
        : `/api/v1/keys?page=1&page_size=100&group_id=${group.id}`,
      { token },
    );
    const existing = (page.items ?? []).find(
      (key) =>
        key.name === name &&
        (implicit || key.group_id === group.id) &&
        (key.status ?? "active") === "active" &&
        key.key.length > 0,
    );
    if (existing !== undefined) return existing.key;
    // berserkserver refuses a key creation without an Idempotency-Key header.
    const created = yield* call(target, ApiKey, "/api/v1/keys", {
      method: "POST",
      token,
      idempotencyKey: yield* random.uuidV4(),
      body: implicit ? { name } : { name, group_id: group.id },
    });
    return created.key;
  });

  const disable = Effect.fn("NoexpAccount.disable")(function* (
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
  const persist = Effect.fn("NoexpAccount.persist")(function* (
    target: Target,
    groups: ReadonlyArray<NoexpGroupAccess>,
    source: "account" | "key",
    email?: string,
  ) {
    const plan = buildNoexpInstances(target.gateway, target.origin, groups);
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
          instance: mergeNoexpInstance(current[instanceId], next),
        },
        hasN9 ? { n9HarnessEnabled: true } : {},
      );
    }
    yield* disable(
      noexpInstancesToDisable(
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
  const textGenerationSelection = (configured: ReadonlyArray<NoexpConfiguredGroup>) => {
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
  const seedRoleModels = Effect.fn("NoexpAccount.seedRoleModels")(function* (
    configured: ReadonlyArray<NoexpConfiguredGroup>,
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
      ...(current.builderModelSelection === null ? { builderModelSelection: selection } : {}),
      ...(current.interrogateModelSelection === null
        ? { interrogateModelSelection: selection }
        : {}),
    });
  });

  const configure = Effect.fn("NoexpAccount.configure")(function* (target: Target, token: string) {
    const groups = yield* call(target, Groups, "/api/v1/groups/available", {
      token,
      missing: IMPLICIT_GROUPS,
    });
    const implicit = groups === IMPLICIT_GROUPS;
    const skipped: NoexpSkippedGroup[] = [];
    const accesses = yield* Effect.forEach(
      groups,
      (group) =>
        Effect.gen(function* () {
          const plan = noexpPlatformPlan(group.platform);
          if (plan === undefined) {
            skipped.push({
              groupName: group.name,
              platform: group.platform,
              reason: "unsupported_platform",
            });
            return [];
          }
          const apiKey = yield* keyFor(target, token, group, implicit);
          const discovered = yield* discoverProviderModels(
            {
              protocol: plan.protocol,
              baseUrl: noexpBaseUrl(target.origin, plan.protocol),
              apiKey,
            },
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
            } satisfies NoexpGroupAccess,
          ];
        }),
      { concurrency: 4 },
    );
    return { accesses: accesses.flat(), skipped };
  });

  const login = Effect.fn("NoexpAccount.login")(function* (input: NoexpLoginInput) {
    const target = targetOf(input);
    const auth =
      input.tempToken !== undefined && input.totpCode !== undefined
        ? yield* call(
            target,
            AuthData,
            "/api/v1/auth/login/2fa",
            { method: "POST", body: { temp_token: input.tempToken, totp_code: input.totpCode } },
            "invalid_totp",
          )
        : yield* call(
            target,
            AuthData,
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
    return yield* signedIn(target, auth, input.email);
  });

  /** A gateway session from any sign-in: configure the groups, then always end the session. */
  const signedIn = Effect.fn("NoexpAccount.signedIn")(function* (
    target: Target,
    session: typeof Session.Type,
    fallbackEmail: string,
  ) {
    const revoke = call(target, Schema.Unknown, "/api/v1/auth/logout", {
      method: "POST",
      token: session.access_token,
      body: session.refresh_token === undefined ? {} : { refresh_token: session.refresh_token },
    }).pipe(Effect.ignore);
    const { accesses, skipped } = yield* configure(target, session.access_token).pipe(
      Effect.ensuring(revoke),
    );
    const email = session.user?.email ?? fallbackEmail;
    const configured = yield* persist(target, accesses, "account", email);
    return {
      _tag: "done",
      email,
      configured,
      skipped,
    } as const;
  });

  const deviceStart = Effect.fn("NoexpAccount.deviceStart")(function* (
    input: GatewayDeviceStartInput,
  ) {
    const target = targetOf(input);
    const code = yield* call(
      target,
      DeviceCode,
      "/api/v1/auth/device/code",
      {
        method: "POST",
        body: { client_id: "n9", client_name: `N9 · ${NodeOS.hostname()}`.slice(0, 64) },
      },
      "unsupported",
    );
    const verificationUrl = code.verification_uri_complete ?? code.verification_uri;
    // Clients open this URL as is, so it must stay on the gateway the user chose.
    if (!sameOrigin(verificationUrl, target.origin)) {
      return yield* fail(
        "gateway_error",
        `${target.label} sent a sign-in page outside ${target.origin}.`,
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

  const devicePoll = Effect.fn("NoexpAccount.devicePoll")(function* (
    input: GatewayDevicePollInput,
  ) {
    const target = targetOf(input);
    const token = yield* call(target, DeviceToken, "/api/v1/auth/device/token", {
      method: "POST",
      body: { device_code: input.deviceCode },
    });
    if (token.status === "pending" || token.status === "slow_down") {
      return { _tag: "pending", intervalSeconds: deviceIntervalOf(token.interval) } as const;
    }
    if (token.status !== "approved") {
      return token.status === "denied"
        ? ({ _tag: "denied" } as const)
        : ({ _tag: "expired" } as const);
    }
    return yield* signedIn(target, token, "");
  });

  const registerOptions = Effect.fn("NoexpAccount.registerOptions")(function* (
    input: GatewayRegisterOptionsInput,
  ) {
    const target = targetOf(input);
    const settings = yield* call(target, PublicSettings, "/api/v1/settings/public", {});
    return {
      registrationEnabled: settings.registration_enabled === true,
      emailVerifyRequired: settings.email_verify_enabled === true,
      invitationCodeRequired: settings.invitation_code_enabled === true,
      captchaRequired:
        settings.turnstile_enabled === true ||
        settings.tencent_captcha_enabled === true ||
        settings.aliyun_captcha_enabled === true,
      registerUrl: `${target.origin}/register`,
    } satisfies GatewayRegisterOptions;
  });

  /** Closed or captcha-guarded sign-up fails before N9 sends anything the gateway would refuse. */
  const requireOpenRegistration = Effect.fn("NoexpAccount.requireOpenRegistration")(function* (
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

  const sendVerifyCode = Effect.fn("NoexpAccount.sendVerifyCode")(function* (
    input: GatewaySendVerifyCodeInput,
  ) {
    yield* requireOpenRegistration(input);
    const sent = yield* call(targetOf(input), SentVerifyCode, "/api/v1/auth/send-verify-code", {
      method: "POST",
      body: { email: input.email },
    });
    return { countdownSeconds: Math.max(0, Math.round(sent.countdown ?? 60)) };
  });

  const register = Effect.fn("NoexpAccount.register")(function* (input: GatewayRegisterInput) {
    yield* requireOpenRegistration(input);
    const target = targetOf(input);
    const session = yield* call(target, Session, "/api/v1/auth/register", {
      method: "POST",
      body: {
        email: input.email,
        password: Redacted.value(input.password),
        ...(input.verifyCode === undefined ? {} : { verify_code: input.verifyCode }),
        ...(input.invitationCode === undefined ? {} : { invitation_code: input.invitationCode }),
      },
    });
    return yield* signedIn(target, session, input.email);
  });

  /** 一次 `/models` 定不了协议：先按 OpenAI 列，网关不认再按 Anthropic 列。 */
  const listKeyModels = Effect.fn("NoexpAccount.listKeyModels")(function* (
    target: Target,
    apiKey: string,
  ) {
    const attempt = (protocol: ProviderRelayDiscoveryProtocol) =>
      discoverProviderModels(
        { protocol, baseUrl: noexpBaseUrl(target.origin, protocol), apiKey },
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

  const keyLogin = Effect.fn("NoexpAccount.keyLogin")(function* (input: NoexpKeyLoginInput) {
    const target = targetOf(input);
    const apiKey = Redacted.value(input.apiKey).trim();
    if (apiKey === "") return yield* fail("invalid_credentials", "The API key is empty.");
    const models = yield* listKeyModels(target, apiKey);
    if (models.length === 0) {
      return yield* fail("gateway_error", `${target.label} lists no models for this API key.`);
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

  const logout = Effect.fn("NoexpAccount.logout")(function* (gateway: GatewayAccountId = "noexp") {
    const current = (yield* settings.getSettings).providerInstances;
    return { disabled: yield* disable(noexpInstancesToDisable(gateway, current)) };
  });

  const secrets = yield* SecretResolver.SecretResolver;

  /** 分组里第一个存了密钥的实例的密钥；读不到的引用视为没有。 */
  const groupKey = Effect.fn("NoexpAccount.groupKey")(function* (group: NoexpGroupInstances) {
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
  const groupOrigin = (gateway: GatewayAccountId, group: NoexpGroupInstances): string => {
    const harness = group.instances.find(([id]) => id === group.harnessId)?.[1];
    return (
      gatewayOriginOf(
        harness === undefined ? undefined : relayInstanceCredentialSource(harness).baseUrl,
      ) ?? defaultOrigin(gateway)
    );
  };

  const readUsage = (
    origin: string,
    apiKey: string,
    now: DateTime.Utc,
  ): Effect.Effect<KeyReading> => {
    const today = DateTime.formatIso(now);
    return Effect.tryPromise({
      try: async (signal) => {
        const response = await fetchFn(
          `${origin}/v1/usage?days=${Number(today.slice(8, 10))}&timezone=UTC`,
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
          return { state: "invalid", monthSpend: null };
        }
        const body = response.ok ? decodeUsage(response.text) : undefined;
        if (body === undefined || body._tag === "None") {
          return { state: "unavailable", monthSpend: null };
        }
        const usage = body.value;
        return {
          state: usage.isValid === false ? "invalid" : "active",
          ...(usage.balance === undefined || !Number.isFinite(usage.balance)
            ? {}
            : { balance: usage.balance, currency: usage.unit ?? "USD" }),
          monthSpend: noexpMonthSpend(usage.daily_usage ?? undefined, today.slice(0, 7)),
          ...(usage.daily_usage == null
            ? {}
            : { todaySpend: noexpMonthSpend(usage.daily_usage, today.slice(0, 10)) ?? 0 }),
        };
      }),
      Effect.orElseSucceed((): KeyReading => ({ state: "unavailable", monthSpend: null })),
    );
  };

  const statusCache = yield* Ref.make<
    ReadonlyMap<
      GatewayAccountId,
      { readonly fingerprint: string; readonly at: number; readonly value: NoexpStatusResult }
    >
  >(new Map());
  const statusLock = yield* Semaphore.make(1);

  const status = Effect.fn("NoexpAccount.status")(function* (gateway: GatewayAccountId = "noexp") {
    const groups = noexpGroupsOf(gateway, (yield* settings.getSettings).providerInstances).filter(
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
          Effect.map(readUsage(origin, key, now), (reading) => [id, reading] as const),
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
    const accountEmail = groups
      .filter((group) => group.groupId !== GATEWAY_API_KEY_GROUP_ID)
      .flatMap((group) => group.instances)
      .map(([, instance]) => gatewayAccountEmailOf(instance.config))
      .find((value) => value !== undefined);
    const value: NoexpStatusResult = {
      account: {
        balance,
        currency: GATEWAY_ACCOUNTS[gateway].currency,
        lowBalance: balance !== null && balance < GATEWAY_ACCOUNTS[gateway].lowBalance,
        monthSpend: spends.length === 0 ? null : spends.reduce((sum, spend) => sum + spend, 0),
        ...(todaySpends.length === 0
          ? {}
          : { todaySpend: todaySpends.reduce((sum, spend) => sum + spend, 0) }),
        ...(accountEmail === undefined ? {} : { email: accountEmail }),
        groups: groups.map((group, index): NoexpGroupStatus => {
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
      const groups = noexpGroupsOf(gateway, (yield* settings.getSettings).providerInstances).filter(
        (group) => group.enabled,
      );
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
          const merged = mergeNoexpCustomModels(current, discovered, gatewayCustomModelsOf(config));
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
  }).pipe(Effect.withSpan("NoexpAccount.refreshModels"));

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

  const setCustomModels = Effect.fn("NoexpAccount.setCustomModels")(function* (
    input: NoexpSetCustomModelsInput,
  ) {
    const gateway = input.gateway ?? "noexp";
    const custom = [...new Set(input.models.map((slug) => slug.trim()))];
    const group = noexpGroupsOf(gateway, (yield* settings.getSettings).providerInstances).find(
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

  return NoexpAccount.of({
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

export const layer = Layer.effect(NoexpAccount, make());

/** 与提供方健康检查同一间隔、同一后台策略，不另起定时框架。 */
export const layerModelRefresh = Layer.effectDiscard(
  Effect.gen(function* () {
    const account = yield* NoexpAccount;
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
