// 职责：NOEXP 登录配置 `noexp-*` 实例、退出停用；用已存分组密钥读余额（缓存 60s）并定期重列模型。
// 边界：网关 HTTP 只在这里；映射与合并规则在 noexpInstances.ts；模型探测复用 relayModelDiscovery。
// 不变量：密码/JWT 只活在本次调用内存、结束总会注销 JWT；只新建、从不删除网关密钥；
// 返回值与日志里从不出现 API 密钥。
import {
  CustomModelSetting,
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  isSecretReference,
  NOEXP_LOW_BALANCE_USD,
  type NoexpGroupStatus,
  type NoexpKeyState,
  type NoexpLoginInput,
  NoexpLoginError,
  type NoexpLoginFailureReason,
  type NoexpLoginResult,
  type NoexpSkippedGroup,
  type NoexpStatusResult,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderRelayDiscoveryProtocol,
  type ServerSettingsError,
} from "@n9tools/contracts";
import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import { resolveServerBackgroundActivitySettings } from "@n9tools/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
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
  mergeNoexpCustomModels,
  noexpGroupsOf,
  noexpMonthSpend,
  sameCustomModels,
  type NoexpGroupInstances,
  mergeNoexpInstance,
  NOEXP_GATEWAY_ORIGIN,
  noexpBaseUrl,
  noexpInstancesToDisable,
  noexpPlatformPlan,
  type NoexpGroupAccess,
} from "./noexpInstances.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const KEY_NAME_PREFIX = "N9 · ";

const Envelope = Schema.Struct({
  code: Schema.optionalKey(Schema.Number),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Unknown),
});
const AuthData = Schema.Union([
  Schema.Struct({
    requires_2fa: Schema.Literal(true),
    temp_token: Schema.String,
    user_email_masked: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    access_token: Schema.String,
    refresh_token: Schema.optionalKey(Schema.String),
    user: Schema.optionalKey(Schema.Struct({ email: Schema.optionalKey(Schema.String) })),
  }),
]);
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
}

const ProtocolConfig = Schema.Struct({
  protocol: Schema.Literals(["anthropic", "openai-responses", "openai-chat"]),
});
const decodeProtocol = Schema.decodeUnknownOption(ProtocolConfig);
const decodeCustomModels = Schema.decodeUnknownOption(
  Schema.Struct({ customModels: Schema.Array(CustomModelSetting) }),
);

export interface NoexpAccountOptions {
  readonly origin?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export class NoexpAccount extends Context.Service<
  NoexpAccount,
  {
    readonly login: (
      input: NoexpLoginInput,
    ) => Effect.Effect<NoexpLoginResult, NoexpLoginError | ServerSettingsError>;
    readonly logout: Effect.Effect<
      { readonly disabled: ReadonlyArray<ProviderInstanceId> },
      ServerSettingsError
    >;
    /** 余额、当月花费与各分组密钥状态；60s 内同一组密钥复用上次结果。 */
    readonly status: Effect.Effect<NoexpStatusResult, ServerSettingsError>;
    /** 重新列出每个启用分组的模型，集合变了才改写实例；返回被改写的实例。 */
    readonly refreshModels: Effect.Effect<ReadonlyArray<ProviderInstanceId>, ServerSettingsError>;
  }
>()("t4/noexp/NoexpAccount") {}

const fail = (reason: NoexpLoginFailureReason, message: string) =>
  new NoexpLoginError({ reason, message: redactRelayCredentials(message) });

const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const make = Effect.fn("NoexpAccount.make")(function* (options: NoexpAccountOptions = {}) {
  const settings = yield* ServerSettingsService;
  const discoveryContext = yield* Effect.context<
    ServerSettingsService | SecretResolver.SecretResolver
  >();
  const origin = options.origin ?? NOEXP_GATEWAY_ORIGIN;
  const fetchFn = options.fetch ?? globalThis.fetch;

  /** 4xx（429 除外）在登录步骤里是用户输错，用 `rejected` 归类；其余都是网关故障。 */
  const call = Effect.fn("NoexpAccount.call")(
    function* <A>(
      schema: Schema.Decoder<A>,
      path: string,
      init: { readonly method?: string; readonly token?: string; readonly body?: unknown },
      rejected?: NoexpLoginFailureReason,
    ) {
      const body =
        init.body === undefined ? undefined : yield* encodeJson(init.body).pipe(Effect.orDie);
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetchFn(`${origin}${path}`, {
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
            `Could not reach NOEXP: ${cause instanceof Error ? cause.message : String(cause)}`,
          ),
      });
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () => fail("network_error", "NOEXP closed the connection before answering."),
      });
      const envelope = decodeJson(text);
      const message =
        envelope._tag === "Some" && envelope.value.message
          ? envelope.value.message
          : `NOEXP answered HTTP ${response.status}.`;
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
        return yield* fail("gateway_error", "NOEXP answered with a body that is not JSON.");
      }
      return yield* Schema.decodeUnknownEffect(schema)(envelope.value.data).pipe(
        Effect.mapError(() => fail("gateway_error", `NOEXP answered ${path} in an unknown shape.`)),
      );
    },
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT_MS,
      orElse: () => Effect.fail(fail("network_error", "NOEXP did not answer in time.")),
    }),
  );

  const keyFor = Effect.fn("NoexpAccount.keyFor")(function* (
    token: string,
    group: { readonly id: number; readonly name: string },
  ) {
    const name = `${KEY_NAME_PREFIX}${group.name}`;
    const page = yield* call(ApiKeyPage, `/api/v1/keys?page=1&page_size=100&group_id=${group.id}`, {
      token,
    });
    const existing = (page.items ?? []).find(
      (key) =>
        key.name === name &&
        key.group_id === group.id &&
        (key.status ?? "active") === "active" &&
        key.key.length > 0,
    );
    if (existing !== undefined) return existing.key;
    const created = yield* call(ApiKey, "/api/v1/keys", {
      method: "POST",
      token,
      body: { name, group_id: group.id },
    });
    return created.key;
  });

  const persist = Effect.fn("NoexpAccount.persist")(function* (
    groups: ReadonlyArray<NoexpGroupAccess>,
  ) {
    const plan = buildNoexpInstances(origin, groups);
    const current = (yield* settings.getSettings).providerInstances;
    const hasT4 = plan.instances.some(([, instance]) => instance.driver === "t4");
    for (const [instanceId, instance] of plan.instances) {
      yield* settings.updateProviderInstance(
        {
          operation: "upsert",
          instanceId,
          instance: mergeNoexpInstance(current[instanceId], instance),
        },
        hasT4 ? { t4HarnessEnabled: true } : {},
      );
    }
    yield* disable(noexpInstancesToDisable(current, new Set(plan.instances.map(([id]) => id))));
    return plan.configured;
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

  const configure = Effect.fn("NoexpAccount.configure")(function* (token: string) {
    const groups = yield* call(Groups, "/api/v1/groups/available", { token });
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
          const apiKey = yield* keyFor(token, group);
          const discovered = yield* discoverProviderModels(
            { protocol: plan.protocol, baseUrl: noexpBaseUrl(origin, plan.protocol), apiKey },
            options.fetch === undefined ? {} : { fetch: options.fetch },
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
    const auth =
      input.tempToken !== undefined && input.totpCode !== undefined
        ? yield* call(
            AuthData,
            "/api/v1/auth/login/2fa",
            { method: "POST", body: { temp_token: input.tempToken, totp_code: input.totpCode } },
            "invalid_totp",
          )
        : yield* call(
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
    const revoke = call(Schema.Unknown, "/api/v1/auth/logout", {
      method: "POST",
      token: auth.access_token,
      body: auth.refresh_token === undefined ? {} : { refresh_token: auth.refresh_token },
    }).pipe(Effect.ignore);
    const { accesses, skipped } = yield* configure(auth.access_token).pipe(Effect.ensuring(revoke));
    const configured = yield* persist(accesses);
    return {
      _tag: "done",
      email: auth.user?.email ?? input.email,
      configured,
      skipped,
    } as const;
  });

  const logout = Effect.gen(function* () {
    const current = (yield* settings.getSettings).providerInstances;
    return { disabled: yield* disable(noexpInstancesToDisable(current)) };
  }).pipe(Effect.withSpan("NoexpAccount.logout"));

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

  const readUsage = (apiKey: string, now: DateTime.Utc): Effect.Effect<KeyReading> => {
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
        };
      }),
      Effect.orElseSucceed((): KeyReading => ({ state: "unavailable", monthSpend: null })),
    );
  };

  const statusCache = yield* Ref.make<
    | { readonly fingerprint: string; readonly at: number; readonly value: NoexpStatusResult }
    | undefined
  >(undefined);
  const statusLock = yield* Semaphore.make(1);

  const status = Effect.gen(function* () {
    const groups = noexpGroupsOf((yield* settings.getSettings).providerInstances).filter(
      (group) => group.enabled,
    );
    if (groups.length === 0) return { account: null };
    const keys = yield* Effect.forEach(groups, groupKey);
    // Held in memory only, so a re-login with new keys or another group list misses the cache.
    const fingerprint = groups
      .map((group, index) => `${group.groupId}:${keys[index] ?? ""}`)
      .join("\n");
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const cached = yield* Ref.get(statusCache);
    if (cached?.fingerprint === fingerprint && nowMs - cached.at < STATUS_TTL_MS) {
      return cached.value;
    }
    const distinct = [...new Set(keys.filter((key): key is string => key !== undefined))];
    const readings = new Map(
      yield* Effect.forEach(
        distinct,
        (key) => Effect.map(readUsage(key, now), (reading) => [key, reading] as const),
        { concurrency: 4 },
      ),
    );
    const withBalance = [...readings.values()].find((reading) => reading.balance !== undefined);
    const balance = withBalance?.balance ?? null;
    const spends = [...readings.values()].flatMap((reading) =>
      reading.monthSpend === null ? [] : [reading.monthSpend],
    );
    const value: NoexpStatusResult = {
      account: {
        balance,
        currency: withBalance?.currency ?? "USD",
        lowBalance: balance !== null && balance < NOEXP_LOW_BALANCE_USD,
        monthSpend: spends.length === 0 ? null : spends.reduce((sum, spend) => sum + spend, 0),
        groups: groups.map((group, index): NoexpGroupStatus => {
          const key = keys[index];
          const reading = key === undefined ? undefined : readings.get(key);
          return {
            groupId: group.groupId,
            label: group.label,
            instanceIds: group.instances.map(([id]) => id),
            state: reading?.state ?? "invalid",
            monthSpend: reading?.monthSpend ?? null,
          };
        }),
        fetchedAt: DateTime.formatIso(now),
      },
    };
    yield* Ref.set(statusCache, { fingerprint, at: nowMs, value });
    return value;
  }).pipe(statusLock.withPermits(1), Effect.withSpan("NoexpAccount.status"));

  const refreshModels = Effect.gen(function* () {
    const groups = noexpGroupsOf((yield* settings.getSettings).providerInstances).filter(
      (group) => group.enabled,
    );
    const updated: ProviderInstanceId[] = [];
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
        const merged = mergeNoexpCustomModels(current, discovered);
        if (sameCustomModels(current, merged)) continue;
        yield* settings.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...latest, config: { ...config, customModels: merged } },
        });
        updated.push(instanceId);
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
      options.fetch === undefined ? {} : { fetch: options.fetch },
    ).pipe(
      Effect.provideContext(discoveryContext),
      Effect.map((result) => result.models),
      Effect.orElseSucceed(() => undefined),
    );
  };

  return NoexpAccount.of({ login, logout, status, refreshModels });
});

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
