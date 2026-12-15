// 职责：NOEXP 登录（含两步验证）→ 每个分组复用或新建 API 密钥 → 探测模型 → 写入/停用 `noexp-*` 实例。
// 边界：网关 HTTP 只在这里；映射规则在 noexpInstances.ts；模型探测复用 relayModelDiscovery。
// 不变量：密码、JWT、refresh token 只活在本次调用内存，不落盘、不记日志、不返回；结束总会注销 JWT；
// 只新建、从不删除网关密钥。
import {
  type NoexpLoginInput,
  NoexpLoginError,
  type NoexpLoginFailureReason,
  type NoexpLoginResult,
  type NoexpSkippedGroup,
  type ProviderInstanceId,
  type ServerSettingsError,
} from "@t4tools/contracts";
import * as SecretResolver from "@t4tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { discoverProviderModels, redactRelayCredentials } from "../provider/relayModelDiscovery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  buildNoexpInstances,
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

  return NoexpAccount.of({ login, logout });
});

export const layer = Layer.effect(NoexpAccount, make());
