// 职责：守住 Berserk 网关账号：分组到实例映射与密钥轮换规则的全称性质，以及对假控制面的登录/注册/设备授权/粘贴密钥、退出、余额与模型刷新。
// 边界：不触网络；注入 fetch 与测试设置层；假控制面照 rust/controlplane/src/routes（auth.rs、keys.rs、api.rs）的路由、载荷与错误信封。
// 不变量：反复登录收敛到恰好一把本机密钥且为最新建的；建钥失败不删旧钥；密钥只出现在设置的密钥字段；余额只有一个数字。
import { assert, describe, it } from "@effect/vitest";
import {
  type CustomModelSetting,
  type GatewayLoginInput,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@n9tools/contracts";
import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import * as NodeOS from "node:os";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GatewayAccount from "./GatewayAccount.ts";
import {
  buildGatewayInstances,
  gatewayKeyName,
  keyPlatformOf,
  oldestGatewayKeyId,
  staleGatewayKeyIds,
  mergeGatewayCustomModels,
  mergeGatewayInstance,
  type GatewayGroupAccess,
  gatewayInstancesToDisable,
} from "./gatewayInstances.ts";

const ORIGIN = "https://berserk.test";
const BERSERK = { gateway: "berserk" } as const;
const PASSWORD = "hunter2-password";
const JWT = "bearer-session-token-value";
const TOTP = "123456";
const REJECTED_KEY = "sk-revoked";
const FLASH = "deepseek-v4.1-flash";
const KEY_NAME = gatewayKeyName(NodeOS.hostname());

const platformArb = fc.constantFrom("anthropic", "openai", "deepseek", "gemini", "antigravity");
const groupArb = fc.record({
  groupId: fc.nat({ max: 50 }),
  groupName: fc.string({ minLength: 1, maxLength: 12 }),
  platform: platformArb,
  apiKey: fc.stringMatching(/^sk-[a-z0-9]{8,16}$/u),
  models: fc.uniqueArray(fc.record({ id: fc.stringMatching(/^[a-z][a-z0-9.-]{0,15}$/u) }), {
    selector: (model) => model.id,
    minLength: 1,
    maxLength: 4,
  }),
}) satisfies fc.Arbitrary<GatewayGroupAccess>;

describe("buildGatewayInstances", () => {
  it("maps groups to stable, unique, idempotent instances holding only the group key", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(groupArb, { selector: (group) => group.groupId, maxLength: 8 }),
        (groups) => {
          const plan = buildGatewayInstances("berserk", ORIGIN, groups);
          const ids = plan.instances.map(([id]) => id);
          assert.equal(new Set(ids).size, ids.length);
          assert.deepEqual(buildGatewayInstances("berserk", ORIGIN, groups), plan);

          const keyByGroup = new Map(groups.map((group) => [group.groupId, group.apiKey]));
          for (const configured of plan.configured) {
            assert.deepEqual(
              configured.instances.map((instance) => instance.driver),
              ["claudeAgent"],
            );
            for (const { instanceId } of configured.instances) {
              assert.match(instanceId, new RegExp(`^berserk-claude-${configured.groupId}$`));
            }
          }
          for (const [id, instance] of plan.instances) {
            const groupId = Number(id.split("-").at(-1));
            const secrets = (instance.environment ?? []).filter((variable) => variable.sensitive);
            assert.isAbove(secrets.length, 0);
            for (const variable of secrets) assert.equal(variable.value, keyByGroup.get(groupId));
            const merged = mergeGatewayInstance(undefined, instance);
            assert.deepEqual(mergeGatewayInstance(merged, instance), merged);
          }
          // Berserk rejects any model it does not serve, so no slot may keep a Claude default.
          for (const [id, instance] of plan.instances) {
            const served = groups
              .find((group) => id.endsWith(`-${group.groupId}`))!
              .models.map((model) => model.id);
            for (const name of [
              "ANTHROPIC_MODEL",
              "ANTHROPIC_DEFAULT_OPUS_MODEL",
              "ANTHROPIC_DEFAULT_SONNET_MODEL",
              "ANTHROPIC_DEFAULT_HAIKU_MODEL",
              "CLAUDE_CODE_SUBAGENT_MODEL",
            ]) {
              const slot = instance.environment?.find((variable) => variable.name === name);
              assert.include(served, slot?.value);
            }
          }
          assert.equal(
            ids.length,
            plan.configured.reduce((sum, group) => sum + group.instances.length, 0),
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  it("keeps the user's own name and variables when logging in again", () => {
    const [[id, fresh]] = buildGatewayInstances("berserk", ORIGIN, [
      { groupId: 7, groupName: "Claude", platform: "anthropic", apiKey: "sk-new", models: [] },
    ]).instances as [[ProviderInstanceId, ProviderInstanceConfig]];
    const existing: ProviderInstanceConfig = {
      ...fresh,
      displayName: "My Claude",
      enabled: false,
      environment: [
        { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-old", sensitive: true },
        { name: "HTTPS_PROXY", value: "http://proxy", sensitive: false },
        { name: "CLAUDE_CODE_EFFORT_LEVEL", value: "high", sensitive: false },
      ],
    };
    const merged = mergeGatewayInstance(existing, fresh);
    assert.equal(merged.displayName, "My Claude");
    assert.isTrue(merged.enabled);
    assert.deepEqual(
      Object.fromEntries(merged.environment!.map((variable) => [variable.name, variable.value])),
      {
        HTTPS_PROXY: "http://proxy",
        ANTHROPIC_BASE_URL: `${ORIGIN}/anthropic`,
        ANTHROPIC_AUTH_TOKEN: "sk-new",
        ANTHROPIC_MODEL: FLASH,
        ANTHROPIC_DEFAULT_OPUS_MODEL: FLASH,
        ANTHROPIC_DEFAULT_SONNET_MODEL: FLASH,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: FLASH,
        CLAUDE_CODE_SUBAGENT_MODEL: FLASH,
        CLAUDE_CODE_EFFORT_LEVEL: "high",
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "786432",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    );
    assert.deepEqual(
      gatewayInstancesToDisable("berserk", { [id]: merged, codex: { driver: fresh.driver } }),
      [id],
    );
  });
});

describe("keyPlatformOf", () => {
  it("routes a pasted key by the models it lists", () => {
    const of = (...ids: string[]) => keyPlatformOf(ids.map((id) => ({ id })));
    assert.equal(of("claude-sonnet-4", "Claude-Haiku"), "anthropic");
    assert.equal(of("claude-sonnet-4", "gpt-5"), "openai");
    assert.equal(of("o3", "deepseek-chat"), "openai");
    assert.equal(of("deepseek-chat", "glm-4"), "openai_compatible");
    assert.equal(of(), "openai_compatible");
  });
});

describe("key rotation rules", () => {
  const keyArb = fc.record({
    id: fc.integer({ min: 1, max: 40 }),
    name: fc.constantFrom(KEY_NAME, "my laptop", "N9 · other-host"),
  });
  it("deletes exactly the same-name keys other than the new one", () => {
    fc.assert(
      fc.property(
        fc.array(keyArb, { maxLength: 12 }),
        fc.integer({ min: 1, max: 40 }),
        (keys, created) => {
          const stale = staleGatewayKeyIds(keys, KEY_NAME, created);
          assert.notInclude(stale, created);
          assert.equal(new Set(stale).size, stale.length);
          for (const id of stale) {
            assert.isTrue(keys.some((key) => key.id === id && key.name === KEY_NAME));
          }
          for (const key of keys) {
            if (key.name === KEY_NAME && key.id !== created) assert.include(stale, key.id);
          }
        },
      ),
      { numRuns: 300 },
    );
    // Witness: a non-empty deletion set.
    assert.deepEqual(staleGatewayKeyIds([{ id: 3, name: KEY_NAME }], KEY_NAME, 4), [3]);
  });

  it("frees at the key limit only this device's oldest key", () => {
    fc.assert(
      fc.property(fc.uniqueArray(keyArb, { selector: (key) => key.id, maxLength: 50 }), (keys) => {
        const oldest = oldestGatewayKeyId(keys, KEY_NAME);
        const mine = keys.filter((key) => key.name === KEY_NAME).map((key) => key.id);
        if (mine.length === 0) return assert.isUndefined(oldest);
        assert.equal(oldest, Math.min(...mine));
        assert.isTrue(keys.some((key) => key.id === oldest && key.name === KEY_NAME));
      }),
      { numRuns: 300 },
    );
    // Witnesses: the oldest of two own keys, and none when every key is the user's own.
    assert.equal(
      oldestGatewayKeyId(
        [
          { id: 9, name: KEY_NAME },
          { id: 4, name: KEY_NAME },
          { id: 2, name: "mine" },
        ],
        KEY_NAME,
      ),
      4,
    );
    assert.isUndefined(oldestGatewayKeyId([{ id: 2, name: "mine" }], KEY_NAME));
  });

  it("names keys per device, within the column limit and without control characters", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (host) => {
        const name = gatewayKeyName(host);
        assert.isTrue(name.startsWith("N9 · "));
        assert.isAtMost(Array.from(name).length, 100);
        assert.notMatch(name, /[\u0000-\u001f\u007f]/u);
        assert.equal(gatewayKeyName(host), name);
      }),
    );
    assert.equal(gatewayKeyName("  "), "N9 · device");
  });

  it("names keys exactly as the controlplane stores them, whole code points only", () => {
    // keys.rs create: `body.name.trim().chars().take(100)`; a mismatch hides the stale key.
    const stored = (name: string) => Array.from(name.trim()).slice(0, 100).join("");
    // Witness: an emoji hostname that a UTF-16 cut would split into a lone surrogate.
    const emoji = gatewayKeyName("😀".repeat(200));
    assert.isTrue(emoji.isWellFormed());
    assert.equal(Array.from(emoji).length, 100);
    assert.equal(stored(emoji), emoji);
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 300 }), (host) => {
        const name = gatewayKeyName(host);
        assert.equal(stored(name), name);
        assert.isAtMost(Array.from(name).length, 100);
        if (host.isWellFormed()) assert.isTrue(name.isWellFormed());
      }),
    );
  });
});

interface Recorded {
  readonly origin: string;
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly authorization: string | null;
}

/** `api.rs`: success `{code:0,message:"ok",data}`; error `{code:<status>,message,data:{reason}}`. */
const json = (data: unknown) =>
  new Response(JSON.stringify({ code: 0, message: "ok", data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const apiError = (status: number, reason: string, message: string, countdown?: number) =>
  new Response(
    JSON.stringify({
      code: status,
      message,
      data: countdown === undefined ? { reason } : { reason, countdown },
    }),
    {
      status,
      headers: { "content-type": "application/json" },
    },
  );
const unauthorized = () => apiError(401, "UNAUTHORIZED", "未登录或会话已过期");

const usageJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface StoredKey {
  readonly id: number;
  readonly name: string;
  readonly plaintext: string;
}

/**
 * The controlplane as `rust/controlplane/src/routes` serves it: Bearer sessions, TOTP as
 * `totp_code` on the same login, hash-only keys (unpaged list, `key` echoed once), 50 per user.
 * Public settings, verify codes, device sign-in and `/v1/usage` are opt-in; otherwise 404.
 */
const fakeBerserk = (
  options: {
    readonly totp?: boolean;
    readonly userExists?: boolean;
    /** Opt-in `GET /api/v1/settings/public`; absent, the route is 404 like the controlplane. */
    readonly publicSettings?: { readonly emailVerify?: boolean; readonly captcha?: boolean };
    readonly existingKeys?: ReadonlyArray<{ readonly name: string }>;
    readonly failCreate?: boolean;
    readonly failDelete?: boolean;
    readonly device?: "approve" | "deny" | "foreign-page";
    /** `auth.rs` login refusals ahead of the password check (`turnstile.rs`, frozen account). */
    readonly loginRefusal?: {
      readonly status: number;
      readonly reason: string;
      readonly countdown?: number;
    };
    /** `auth.rs` register refusals (and `ratelimit.rs` / `password.rs` 429 / 503). */
    readonly registerRefusal?: {
      readonly status: number;
      readonly reason: string;
      readonly countdown?: number;
    };
    /** The first device-token poll answers this HTTP status (an outage at the edge or controlplane). */
    readonly deviceTokenOutage?: number;
    /** `/api/v1/keys` cannot be reached (the connection drops). */
    readonly keysOffline?: boolean;
    readonly usage?: (apiKey: string) => Response;
  } = {},
) => {
  const recorded: Recorded[] = [];
  let nextId = 100;
  const keys: StoredKey[] = (options.existingKeys ?? []).map((key) => ({
    id: nextId++,
    name: key.name,
    plaintext: `sk-bsk-old-${nextId}`,
  }));
  let userExists = options.userExists ?? true;
  let created = 0;
  let models = [FLASH];
  let devicePolls = 0;
  let deviceRedeemed = false;
  let deviceOutage = options.deviceTokenOutage;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const method = init?.method ?? "GET";
    recorded.push({
      origin: url.origin,
      method,
      path: `${url.pathname}${url.search}`,
      body,
      authorization: headers.get("authorization"),
    });
    // `auth.rs` issue_session, bearer mode: the token only ever appears in this body.
    const session = () =>
      body?.session_mode === "bearer"
        ? json({
            user: { id: 1, email: "u@x.com", role: "user" },
            session_mode: "bearer",
            token: JWT,
            expires_in: 604800,
          })
        : json({ user: { id: 1, email: "u@x.com", role: "user" }, session_mode: "cookie" });
    const bearer = headers.get("authorization")?.replace(/^Bearer /u, "") ?? "";
    const route = `${method} ${url.pathname}`;
    if (options.keysOffline && url.pathname.startsWith("/api/v1/keys")) {
      throw new TypeError("fetch failed");
    }
    if (route.startsWith("DELETE /api/v1/keys/")) {
      if (bearer !== JWT) return unauthorized();
      if (options.failDelete) return apiError(500, "INTERNAL", "服务器内部错误");
      const id = Number(url.pathname.split("/").at(-1));
      const index = keys.findIndex((key) => key.id === id);
      if (index < 0) return apiError(404, "NOT_FOUND", "资源不存在");
      keys.splice(index, 1);
      return json({ deleted: true });
    }
    switch (route) {
      case "GET /api/v1/settings/public": {
        const extension = options.publicSettings;
        if (extension === undefined) break;
        return json({
          registration_enabled: true,
          email_verification_required: extension.emailVerify ?? false,
          turnstile_site_key: extension.captcha ? "0x4AAAA-site-key" : null,
          turnstile_required: extension.captcha ?? false,
        });
      }
      case "POST /api/v1/auth/send-verify-code":
        if (options.publicSettings?.emailVerify !== true) break;
        return json({ countdown: 60 });
      case "POST /api/v1/auth/register":
        if (options.registerRefusal) {
          const { status, reason, countdown } = options.registerRefusal;
          return apiError(status, reason, "注册失败", countdown);
        }
        if (userExists) return apiError(409, "EMAIL_TAKEN", "该邮箱已注册");
        if (options.publicSettings?.emailVerify && body.verify_code !== "246810") {
          return apiError(400, "VERIFY_CODE_INVALID", "验证码错误");
        }
        userExists = true;
        return session();
      case "POST /api/v1/auth/login": {
        if (options.loginRefusal) {
          const { status, reason, countdown } = options.loginRefusal;
          return apiError(status, reason, "人机校验失败，请重试", countdown);
        }
        if (!userExists || body.password !== PASSWORD) {
          return apiError(401, "INVALID_CREDENTIALS", "邮箱或密码错误");
        }
        const code = typeof body.totp_code === "string" ? body.totp_code : "";
        if (options.totp && code === "") return apiError(401, "TOTP_REQUIRED", "请输入两步验证码");
        if (options.totp && code !== TOTP) return apiError(401, "TOTP_INVALID", "两步验证码错误");
        return session();
      }
      case "POST /api/v1/auth/logout":
        if (bearer !== JWT) return unauthorized();
        return json({ logged_out: true });
      case "POST /api/v1/auth/device/code": {
        if (!options.device) break;
        const page = options.device === "foreign-page" ? "https://elsewhere.test" : url.origin;
        return json({
          device_code: "dev-1",
          user_code: "WDJB-MJHT",
          verification_uri: `${page}/device`,
          verification_uri_complete: `${page}/device?user_code=WDJB-MJHT`,
          expires_in: 600,
          interval: 5,
        });
      }
      case "POST /api/v1/auth/device/token": {
        if (!options.device) break;
        if (deviceOutage !== undefined) {
          const status = deviceOutage;
          deviceOutage = undefined;
          // Caddy's 502 has no envelope; the controlplane's own errors do (`api.rs`).
          return status === 502
            ? new Response("bad gateway", { status })
            : apiError(status, status === 429 ? "RATE_LIMITED" : "INTERNAL", "服务暂时不可用");
        }
        if (body.device_code !== "dev-1" || deviceRedeemed) return json({ status: "expired" });
        devicePolls += 1;
        if (devicePolls === 1) return json({ status: "slow_down", interval: 7 });
        if (options.device === "deny") return json({ status: "denied" });
        deviceRedeemed = true;
        return json({ status: "approved", token: JWT, user: { email: "u@x.com" } });
      }
      case "GET /api/v1/keys": {
        if (bearer !== JWT) return unauthorized();
        // `keys.rs` list: unpaged, newest first, metadata only (the database holds SHA-256).
        return json({
          items: [...keys]
            .reverse()
            .map((key) => ({ id: key.id, name: key.name, key_prefix: key.plaintext.slice(0, 12) })),
        });
      }
      case "POST /api/v1/keys": {
        if (bearer !== JWT) return unauthorized();
        if (options.failCreate) return apiError(500, "INTERNAL", "服务器内部错误");
        if (keys.length >= 50) return apiError(409, "KEY_LIMIT", "API Key 数量已达上限");
        created += 1;
        const key = {
          id: nextId++,
          name: String(body.name ?? "").trim(),
          plaintext: `sk-bsk-new-${created}`,
        };
        keys.push(key);
        return json({
          id: key.id,
          name: key.name,
          key_prefix: key.plaintext.slice(0, 12),
          key: key.plaintext,
        });
      }
      // `rust/dataplane` app.rs: `/v1/models` takes no key, so any key lists the model.
      case "GET /v1/models":
        return new Response(JSON.stringify({ data: models.map((id) => ({ id })) }), {
          status: 200,
        });
      // `usage.rs` authenticates the key: the dataplane's OpenAI-style 401 for a revoked one.
      case "GET /v1/usage":
        if (bearer === REJECTED_KEY) {
          return new Response(
            JSON.stringify({
              error: {
                message: "invalid api key",
                type: "authentication_error",
                code: "invalid_api_key",
              },
            }),
            { status: 401 },
          );
        }
        if (options.usage) return options.usage(bearer);
        break;
    }
    return new Response("404 page not found", { status: 404 });
  };
  return {
    fetch,
    recorded,
    created: () => created,
    keys: () => keys,
    setModels: (next: ReadonlyArray<string>) => {
      models = [...next];
    },
  };
};

const resolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

const run = <A, E>(
  gateway: { readonly fetch: typeof globalThis.fetch },
  use: (
    account: GatewayAccount.GatewayAccount["Service"],
  ) => Effect.Effect<A, E, ServerSettings.ServerSettingsService>,
) =>
  Effect.gen(function* () {
    const account = yield* GatewayAccount.make({ origin: ORIGIN, fetch: gateway.fetch });
    const result = yield* use(account);
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    return { result, settings };
  }).pipe(
    Effect.provide(
      Layer.orDie(
        Layer.mergeAll(ServerSettings.layerTest(), resolverLayer, NodeCrypto.layerSecureRandom),
      ),
    ),
  );

const input = (overrides: Partial<GatewayLoginInput> = {}): GatewayLoginInput => ({
  gateway: "berserk",
  email: "u@x.com",
  password: Redacted.make(PASSWORD),
  ...overrides,
});

const slugOf = (model: CustomModelSetting) => (typeof model === "string" ? model : model.slug);
const slugArb = fc.constantFrom("m-a", "m-b", "m-c", "m-d", "m-e", "m-f");
const customModelArb: fc.Arbitrary<CustomModelSetting> = fc.oneof(
  slugArb,
  fc.record({ slug: slugArb, name: fc.constantFrom("Mine", "Fast") }),
  fc.record({ slug: slugArb, contextWindow: fc.integer({ min: 1, max: 1_000_000 }) }),
);
const discoveredArb = fc.uniqueArray(
  fc.record(
    { id: slugArb, contextWindow: fc.integer({ min: 0, max: 1_000_000 }) },
    { requiredKeys: ["id"] },
  ),
  { selector: (model) => model.id, maxLength: 6 },
);

describe("mergeGatewayCustomModels", () => {
  it("is idempotent, lists exactly the gateway's models and keeps the user's entries", () => {
    fc.assert(
      fc.property(
        fc.array(customModelArb, { maxLength: 8 }),
        discoveredArb,
        (current, discovered) => {
          const merged = mergeGatewayCustomModels(current, discovered);
          assert.deepEqual(mergeGatewayCustomModels(merged, discovered), merged);
          const slugs = merged.map(slugOf);
          assert.equal(new Set(slugs).size, slugs.length);
          assert.deepEqual([...slugs].sort(), discovered.map((model) => model.id).sort());
          for (const entry of merged) {
            const before = current.find((model) => slugOf(model) === slugOf(entry));
            if (before !== undefined) assert.deepEqual(entry, before);
          }
          // Kept entries stay in the user's order ahead of newly listed models.
          const keptCount = merged.filter((entry) =>
            current.some((model) => slugOf(model) === slugOf(entry)),
          ).length;
          assert.isTrue(
            merged
              .slice(keptCount)
              .every((entry) => !current.some((model) => slugOf(model) === slugOf(entry))),
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});

const enabledIds = (instances: Readonly<Record<string, ProviderInstanceConfig>>): string[] =>
  Object.entries(instances)
    .filter(([id, instance]) => id.startsWith("berserk-") && instance.enabled !== false)
    .map(([id]) => id)
    .sort();

const variableOf = (
  settings: {
    readonly providerInstances: Readonly<Record<string, ProviderInstanceConfig>>;
  },
  instanceId: string,
  name: string,
) =>
  settings.providerInstances[ProviderInstanceId.make(instanceId)]?.environment?.find(
    (variable) => variable.name === name,
  )?.value;
const instanceKey = (settings: Parameters<typeof variableOf>[0]) =>
  variableOf(settings, "berserk-claude-1", "ANTHROPIC_AUTH_TOKEN");

describe("GatewayAccount", () => {
  it.effect("signs in, rotates a fresh key and keeps it only in secret fields", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ existingKeys: [{ name: KEY_NAME }, { name: "my laptop" }] });
      const { result, settings } = yield* run(gateway, (account) => account.login(input()));
      assert.equal(result._tag, "done");
      if (result._tag !== "done") return;
      assert.deepEqual(
        result.configured.map((group) => [group.groupId, group.groupName, group.models]),
        [[1, "DeepSeek", [FLASH]]],
      );
      assert.equal(gateway.created(), 1);
      // The old same-name key is gone, the user's own key stays, the new one is the instance key.
      assert.deepEqual(
        gateway.keys().map((key) => [key.name, key.plaintext]),
        [
          ["my laptop", gateway.keys()[0]!.plaintext],
          [KEY_NAME, "sk-bsk-new-1"],
        ],
      );
      assert.equal(instanceKey(settings), "sk-bsk-new-1");
      const create = gateway.recorded.find(
        (request) => request.path === "/api/v1/keys" && request.method === "POST",
      );
      assert.deepEqual(create?.body, { name: KEY_NAME });
      const signIn = gateway.recorded.find((request) => request.path === "/api/v1/auth/login");
      assert.deepEqual(signIn?.body, {
        email: "u@x.com",
        password: PASSWORD,
        session_mode: "bearer",
      });
      // The real list route is unpaged: the rotation filters by name itself.
      assert.isTrue(
        gateway.recorded.some(
          (request) => request.method === "GET" && request.path === "/api/v1/keys",
        ),
      );
      // Create strictly before delete: there is never a moment without a usable key.
      const order = gateway.recorded
        .filter((request) => request.path.startsWith("/api/v1/keys") && request.method !== "GET")
        .map((request) => request.method);
      assert.deepEqual(order, ["POST", "DELETE"]);
      const logout = gateway.recorded.find((request) => request.path === "/api/v1/auth/logout");
      assert.equal(logout?.authorization, `Bearer ${JWT}`);

      // Every place the key is written is a secret field: the client view (and the file, whose
      // secret fields move to the secret store) never holds it.
      const redacted = JSON.stringify(
        ServerSettings.redactServerSettingsForClient(settings, { secretReferences: true }),
      );
      assert.notInclude(redacted, "sk-bsk-new-1");
      const persisted = JSON.stringify(settings);
      for (const leaked of [PASSWORD, JWT]) assert.notInclude(persisted, leaked);
      assert.notInclude(JSON.stringify(result), "sk-bsk-");
      assert.equal(settings.defaultModelSelection?.model, FLASH);
      assert.deepEqual(settings.textGenerationModelSelection, {
        instanceId: ProviderInstanceId.make("berserk-claude-1"),
        model: FLASH,
      });
    }),
  );

  it.effect("a failed key creation keeps the old key and writes nothing", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ existingKeys: [{ name: KEY_NAME }], failCreate: true });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.flip(account.login(input())),
      );
      assert.equal(result._tag === "NoexpLoginError" && result.reason, "gateway_error");
      assert.equal(gateway.keys().length, 1);
      assert.isFalse(gateway.recorded.some((request) => request.method === "DELETE"));
      assert.deepEqual(enabledIds(settings.providerInstances), []);
      // The session is still revoked on failure.
      assert.isTrue(gateway.recorded.some((request) => request.path === "/api/v1/auth/logout"));
    }),
  );

  it.effect("repeated sign-ins converge to exactly one N9 key: the newest", () =>
    Effect.gen(function* () {
      // Sampled (seeded) rather than fc.assert: each case runs as an Effect under it.effect.
      const cases = fc.sample(
        fc.tuple(
          fc.array(fc.constantFrom("login", "register"), { minLength: 1, maxLength: 5 }),
          fc.boolean(),
          fc.nat({ max: 3 }),
          fc.boolean(),
        ),
        { numRuns: 60, seed: 20261219 },
      );
      let rotations = 0;
      for (const [operations, userExists, stale, failDelete] of cases) {
        const gateway = fakeBerserk({
          userExists,
          failDelete,
          existingKeys: [
            ...Array.from({ length: stale }, () => ({ name: KEY_NAME })),
            { name: "my laptop" },
          ],
        });
        const { result: outcomes, settings } = yield* run(gateway, (account) =>
          Effect.forEach(operations, (operation) =>
            (operation === "login" ? account.login(input()) : account.register(input())).pipe(
              Effect.option,
            ),
          ),
        );
        const succeeded = outcomes.filter((outcome) => outcome._tag === "Some").length;
        const mine = gateway.keys().filter((key) => key.name === KEY_NAME);
        assert.equal(gateway.created(), succeeded);
        assert.isTrue(gateway.keys().some((key) => key.name === "my laptop"));
        if (succeeded > 0) {
          assert.equal(instanceKey(settings), `sk-bsk-new-${succeeded}`);
          assert.include(
            mine.map((key) => key.plaintext),
            `sk-bsk-new-${succeeded}`,
          );
          if (!failDelete) assert.equal(mine.length, 1);
          rotations += 1;
        } else {
          assert.equal(mine.length, stale);
        }
      }
      // Non-vacuous: some runs rotated a key.
      assert.isAbove(rotations, 0);
    }),
  );

  it.effect("asks for a 2FA code, then signs in again with the same credentials and the code", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ totp: true });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          const first = yield* account.login(input());
          assert.equal(first._tag, "needs_2fa");
          if (first._tag !== "needs_2fa") return first;
          assert.equal(first.emailMasked, "u***@x.com");
          // The marker is opaque: never the password or a session.
          for (const secret of [PASSWORD, JWT]) assert.notInclude(first.tempToken, secret);
          const wrong = yield* Effect.flip(
            account.login(input({ tempToken: first.tempToken, totpCode: "000000" })),
          );
          assert.equal(wrong._tag === "NoexpLoginError" && wrong.reason, "invalid_totp");
          // A code without the marker is ignored, so the gateway asks for it again.
          const unmarked = yield* account.login(input({ totpCode: TOTP }));
          assert.equal(unmarked._tag, "needs_2fa");
          return yield* account.login(input({ tempToken: first.tempToken, totpCode: TOTP }));
        }),
      );
      assert.equal(result._tag, "done");
      assert.deepEqual(enabledIds(settings.providerInstances), ["berserk-claude-1"]);
      assert.notInclude(JSON.stringify(settings), PASSWORD);
      const signIns = gateway.recorded.filter((request) => request.path === "/api/v1/auth/login");
      assert.deepEqual(
        signIns.map((request) => (request.body as { totp_code?: string }).totp_code),
        [undefined, "000000", undefined, TOTP],
      );
      assert.equal(gateway.created(), 1);
    }),
  );

  it.effect("signs up on the controlplane, which has no public settings route", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ userExists: false });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* account.registerOptions(BERSERK), {
            registrationEnabled: true,
            emailVerifyRequired: false,
            invitationCodeRequired: false,
            captchaRequired: false,
            registerUrl: `${ORIGIN}/register`,
          });
          return yield* account.register(input());
        }),
      );
      assert.equal(result._tag, "done");
      assert.equal(instanceKey(settings), "sk-bsk-new-1");
      const register = gateway.recorded.find((request) => request.path === "/api/v1/auth/register");
      assert.deepEqual(register?.body, {
        email: "u@x.com",
        password: PASSWORD,
        session_mode: "bearer",
      });
    }),
  );

  it.effect("at the 50-key limit frees this device's oldest key, never the user's own", () =>
    Effect.gen(function* () {
      // Sampled (seeded) rather than fc.assert: each case runs as an Effect under it.effect.
      const cases = fc.sample(
        fc.array(fc.constantFrom(KEY_NAME, "mine", "N9 · other-host"), {
          minLength: 45,
          maxLength: 50,
        }),
        { numRuns: 80, seed: 20261219 },
      );
      let freedAtLimit = 0;
      let refused = 0;
      for (const names of [
        ...cases,
        [KEY_NAME, ...Array.from({ length: 49 }, () => "mine")],
        Array.from({ length: 50 }, () => "mine"),
      ]) {
        const gateway = fakeBerserk({ existingKeys: names.map((name) => ({ name })) });
        const before = gateway.keys().map((key) => ({ ...key }));
        const { result, settings } = yield* run(gateway, (account) =>
          Effect.result(account.login(input())),
        );
        const after = new Set(gateway.keys().map((key) => key.id));
        const deleted = before.filter((key) => !after.has(key.id));
        // Never a key this device did not create.
        for (const key of deleted) assert.equal(key.name, KEY_NAME);
        const mine = before.filter((key) => key.name === KEY_NAME);
        const atLimit = before.length >= 50;
        if (atLimit && mine.length === 0) {
          assert.equal(result._tag, "Failure");
          assert.deepEqual(deleted, []);
          assert.deepEqual(enabledIds(settings.providerInstances), []);
          refused += 1;
          continue;
        }
        assert.equal(result._tag, "Success");
        // Converges to one N9 key for this device, the new one, which settings hold.
        assert.deepEqual(
          gateway
            .keys()
            .filter((key) => key.name === KEY_NAME)
            .map((key) => key.plaintext),
          ["sk-bsk-new-1"],
        );
        assert.equal(instanceKey(settings), "sk-bsk-new-1");
        assert.equal(deleted.length, mine.length);
        if (atLimit) {
          // The retry ran after deleting exactly the oldest own key.
          const posts = gateway.recorded.filter(
            (request) => request.method === "POST" && request.path === "/api/v1/keys",
          );
          assert.equal(posts.length, 2);
          const firstDelete = gateway.recorded.find((request) => request.method === "DELETE");
          assert.equal(firstDelete?.path, `/api/v1/keys/${Math.min(...mine.map((key) => key.id))}`);
          freedAtLimit += 1;
        }
      }
      // Non-vacuous: both the freeing and the refusing branch ran.
      assert.isAbove(freedAtLimit, 0);
      assert.isAbove(refused, 0);
    }),
  );

  it.effect(
    "a secret store that refuses the key fails closed: no plaintext, new key revoked",
    () => {
      // The real settings service over a secret store whose writes fail.
      const refusingStore = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
          ...store,
          set: (name: string) =>
            Effect.fail(
              new ServerSecretStore.SecretStorePersistError({ resource: name, cause: "disk full" }),
            ),
        })),
      ).pipe(Layer.provide(ServerSecretStore.layer));
      const settingsLayer = ServerSettings.layer.pipe(
        Layer.provide(refusingStore),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.provideMerge(
          Layer.fresh(
            ServerConfig.layerTest(process.cwd(), { prefix: "n9code-gateway-secret-test-" }),
          ),
        ),
      );
      return Effect.gen(function* () {
        const gateway = fakeBerserk({ existingKeys: [{ name: KEY_NAME }] });
        const oldKey = gateway.keys()[0]!;
        const account = yield* GatewayAccount.make({ origin: ORIGIN, fetch: gateway.fetch });
        const error = yield* Effect.flip(account.login(input()));
        assert.equal(error._tag, "ServerSettingsError");
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const file = (yield* fs.exists(config.settingsPath))
          ? yield* fs.readFileString(config.settingsPath)
          : "";
        assert.notInclude(file, "sk-bsk-");
        const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
        assert.notInclude(JSON.stringify(settings), "sk-bsk-new-1");
        assert.deepEqual(enabledIds(settings.providerInstances), []);
        // The unsaved key is revoked again and the saved one is left alone.
        assert.deepEqual(
          gateway.keys().map((key) => key.id),
          [oldKey.id],
        );
        assert.isTrue(gateway.recorded.some((request) => request.path === "/api/v1/auth/logout"));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(settingsLayer, resolverLayer).pipe(
            Layer.provideMerge(
              Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeCrypto.layerSecureRandom),
            ),
          ),
        ),
      );
    },
  );

  it.effect("signs in on Berserk's site when the address is its API-only host", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ device: "approve" });
      const address = { origin: "https://api.berserkapi.com" } as const;
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          const options = yield* account.registerOptions({ ...BERSERK, ...address });
          const started = yield* account.deviceStart({ ...BERSERK, ...address });
          return { options, started, login: yield* account.login(input(address)) };
        }),
      );
      assert.equal(result.login._tag, "done");
      assert.equal(result.options.registerUrl, "https://platform.berserkapi.com/register");
      assert.equal(
        new URL(result.started.verificationUrl).origin,
        "https://platform.berserkapi.com",
      );
      const signIn = gateway.recorded.filter((request) => request.path.startsWith("/api/v1/"));
      const models = gateway.recorded.filter((request) => request.path.startsWith("/v1/"));
      assert.isAbove(signIn.length, 0);
      assert.isAbove(models.length, 0);
      assert.deepEqual(
        [...new Set(signIn.map((request) => request.origin))],
        ["https://platform.berserkapi.com"],
      );
      assert.deepEqual([...new Set(models.map((request) => request.origin))], [address.origin]);
      assert.equal(
        variableOf(settings, "berserk-claude-1", "ANTHROPIC_BASE_URL"),
        `${address.origin}/anthropic`,
      );
    }),
  );

  it.effect("rejects a wrong password without writing anything", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk();
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.flip(account.login(input({ password: Redacted.make("wrong") }))),
      );
      assert.equal(result._tag === "NoexpLoginError" && result.reason, "invalid_credentials");
      assert.deepEqual(enabledIds(settings.providerInstances), []);
      assert.equal(gateway.created(), 0);
    }),
  );

  it.effect(
    "only a wrong password reads as one: captcha and frozen accounts say what they are",
    () =>
      Effect.gen(function* () {
        // `turnstile.rs` 400 TURNSTILE_FAILED (N9 sends no token), `auth.rs` 403 ACCOUNT_DISABLED / 401 INVALID_CREDENTIALS.
        const table = [
          [{ status: 400, reason: "TURNSTILE_FAILED" }, "captcha_required"],
          [{ status: 403, reason: "ACCOUNT_DISABLED" }, "account_disabled"],
          [{ status: 401, reason: "INVALID_CREDENTIALS" }, "invalid_credentials"],
          [{ status: 400, reason: "BAD_SESSION_MODE" }, "invalid_credentials"],
          // `ratelimit.rs` 429 RATE_LIMITED and `password.rs` 503 AUTH_BUSY carry `data.countdown`.
          [{ status: 429, reason: "RATE_LIMITED", countdown: 42 }, "rate_limited", 42],
          [{ status: 503, reason: "AUTH_BUSY", countdown: 1 }, "rate_limited", 1],
          [{ status: 429, reason: "RATE_LIMITED" }, "rate_limited"],
        ] as const;
        assert.isAbove(table.length, 0);
        for (const [loginRefusal, expected, retryAfter] of table) {
          const gateway = fakeBerserk({ loginRefusal });
          const { result, settings } = yield* run(gateway, (account) =>
            Effect.flip(account.login(input())),
          );
          assert.equal(result._tag === "NoexpLoginError" && result.reason, expected);
          assert.equal(
            result._tag === "NoexpLoginError" ? result.retryAfterSeconds : undefined,
            retryAfter,
          );
          assert.deepEqual(enabledIds(settings.providerInstances), []);
          assert.equal(gateway.created(), 0);
        }
      }),
  );

  it.effect("a browser sign-in polls until approved, configures the account, then is spent", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ device: "approve" });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          const started = yield* account.deviceStart(BERSERK);
          assert.deepEqual(started, {
            deviceCode: "dev-1",
            userCode: "WDJB-MJHT",
            verificationUrl: `${ORIGIN}/device?user_code=WDJB-MJHT`,
            expiresInSeconds: 600,
            intervalSeconds: 5,
          });
          const poll = () => account.devicePoll({ ...BERSERK, deviceCode: started.deviceCode });
          assert.deepEqual(yield* poll(), { _tag: "pending", intervalSeconds: 7 });
          const done = yield* poll();
          assert.deepEqual(yield* poll(), { _tag: "expired" });
          return done;
        }),
      );
      assert.equal(result._tag === "done" && result.email, "u@x.com");
      assert.equal(instanceKey(settings), "sk-bsk-new-1");
      const persisted = JSON.stringify(settings);
      for (const leaked of [JWT, "dev-1"]) assert.notInclude(persisted, leaked);
    }),
  );

  it.effect("browser sign-in: an outage before approval is retryable, one after it is not", () =>
    Effect.gen(function* () {
      // Outages leave the code pending, so clients poll again; a 4xx is a real refusal.
      const table = [
        [500, "network_error"],
        [502, "network_error"],
        [503, "network_error"],
        [429, "network_error"],
        [400, "gateway_error"],
      ] as const;
      assert.isAbove(table.length, 0);
      for (const [deviceTokenOutage, expected] of table) {
        const { result } = yield* run(
          fakeBerserk({ device: "approve", deviceTokenOutage }),
          (account) =>
            Effect.gen(function* () {
              const started = yield* account.deviceStart(BERSERK);
              const poll = () => account.devicePoll({ ...BERSERK, deviceCode: started.deviceCode });
              const outage = yield* Effect.flip(poll());
              // Witness: the code survived the outage and the sign-in still finishes.
              assert.deepEqual(yield* poll(), { _tag: "pending", intervalSeconds: 7 });
              const done = yield* poll();
              assert.equal(done._tag, "done");
              return outage;
            }),
        );
        assert.equal(result._tag === "NoexpLoginError" && result.reason, expected);
      }
      // Approved, the code is spent: a dropped connection while configuring is final.
      const spent = yield* run(fakeBerserk({ device: "approve", keysOffline: true }), (account) =>
        Effect.gen(function* () {
          const started = yield* account.deviceStart(BERSERK);
          const poll = () => account.devicePoll({ ...BERSERK, deviceCode: started.deviceCode });
          yield* poll();
          return yield* Effect.flip(poll());
        }),
      );
      assert.equal(spent.result._tag === "NoexpLoginError" && spent.result.reason, "gateway_error");
      assert.deepEqual(enabledIds(spent.settings.providerInstances), []);
    }),
  );

  it.effect("browser sign-in: unsupported gateway, foreign page and a denial write nothing", () =>
    Effect.gen(function* () {
      const without = yield* run(fakeBerserk(), (account) =>
        Effect.flip(account.deviceStart(BERSERK)),
      );
      assert.equal(without.result.reason, "unsupported");
      // A gateway that has the route but refuses the request still has browser sign-in.
      const working = fakeBerserk({ device: "approve" });
      const refused = yield* run(
        {
          fetch: async (input, init) =>
            new URL(typeof input === "string" ? input : input.toString()).pathname ===
            "/api/v1/auth/device/code"
              ? new Response(JSON.stringify({ code: 403, message: "forbidden" }), { status: 403 })
              : working.fetch(input, init),
        },
        (account) => Effect.flip(account.deviceStart(BERSERK)),
      );
      assert.equal(refused.result.reason, "gateway_error");
      const foreign = yield* run(fakeBerserk({ device: "foreign-page" }), (account) =>
        Effect.flip(account.deviceStart(BERSERK)),
      );
      assert.equal(foreign.result.reason, "gateway_error");
      const denied = yield* run(fakeBerserk({ device: "deny" }), (account) =>
        Effect.gen(function* () {
          const started = yield* account.deviceStart(BERSERK);
          yield* account.devicePoll({ ...BERSERK, deviceCode: started.deviceCode });
          return yield* account.devicePoll({ ...BERSERK, deviceCode: started.deviceCode });
        }),
      );
      assert.deepEqual(denied.result, { _tag: "denied" });
      assert.deepEqual(enabledIds(denied.settings.providerInstances), []);
    }),
  );

  it.effect("registers with an email code, then configures exactly as a sign-in", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ userExists: false, publicSettings: { emailVerify: true } });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* account.registerOptions(BERSERK), {
            registrationEnabled: true,
            emailVerifyRequired: true,
            invitationCodeRequired: false,
            captchaRequired: false,
            registerUrl: `${ORIGIN}/register`,
          });
          assert.deepEqual(yield* account.sendVerifyCode({ ...BERSERK, email: "u@x.com" }), {
            countdownSeconds: 60,
          });
          const wrong = yield* Effect.flip(account.register({ ...input(), verifyCode: "000000" }));
          assert.equal(wrong._tag === "NoexpLoginError" && wrong.reason, "verify_code_invalid");
          assert.equal(wrong._tag === "NoexpLoginError" && wrong.message, "验证码错误");
          return yield* account.register({ ...input(), verifyCode: "246810" });
        }),
      );
      assert.equal(result._tag, "done");
      assert.equal(instanceKey(settings), "sk-bsk-new-1");
    }),
  );

  it.effect("each sign-up refusal keeps its own reason; rate limits carry the countdown", () =>
    Effect.gen(function* () {
      // `auth.rs` register / send-verify-code, `ratelimit.rs`, `password.rs`.
      const table = [
        [{ status: 409, reason: "EMAIL_TAKEN" }, "email_taken", undefined],
        [{ status: 400, reason: "VERIFY_CODE_INVALID" }, "verify_code_invalid", undefined],
        [{ status: 400, reason: "VERIFY_CODE_EXPIRED" }, "verify_code_expired", undefined],
        [{ status: 400, reason: "VERIFY_CODE_REQUIRED" }, "verify_code_required", undefined],
        [{ status: 429, reason: "VERIFY_CODE_RATE_LIMITED", countdown: 37 }, "rate_limited", 37],
        [{ status: 429, reason: "RATE_LIMITED", countdown: 0.2 }, "rate_limited", 1],
        [{ status: 503, reason: "AUTH_BUSY", countdown: 1 }, "rate_limited", 1],
        [{ status: 400, reason: "WEAK_PASSWORD" }, "gateway_error", undefined],
      ] as const;
      assert.isAbove(table.length, 0);
      for (const [registerRefusal, expected, retryAfter] of table) {
        const gateway = fakeBerserk({ userExists: false, registerRefusal });
        const { result, settings } = yield* run(gateway, (account) =>
          Effect.flip(account.register(input())),
        );
        assert.equal(result._tag === "NoexpLoginError" && result.reason, expected);
        assert.equal(
          result._tag === "NoexpLoginError" ? result.retryAfterSeconds : undefined,
          retryAfter,
        );
        assert.deepEqual(enabledIds(settings.providerInstances), []);
      }
    }),
  );

  it.effect("a captcha-guarded sign-up is refused before anything reaches the gateway", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ userExists: false, publicSettings: { captcha: true } });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.flip(account.register(input())),
      );
      assert.equal(result._tag === "NoexpLoginError" && result.reason, "register_unavailable");
      assert.isFalse(gateway.recorded.some((request) => request.path === "/api/v1/auth/register"));
      assert.deepEqual(enabledIds(settings.providerInstances), []);
    }),
  );

  it.effect("a pasted key configures group 0 without displacing the account's group", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk();
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          const rejected = yield* Effect.flip(
            account.keyLogin({ ...BERSERK, apiKey: Redacted.make(REJECTED_KEY) }),
          );
          assert.equal(
            rejected._tag === "NoexpLoginError" && rejected.reason,
            "invalid_credentials",
          );
          yield* account.login(input());
          return yield* account.keyLogin({ ...BERSERK, apiKey: Redacted.make(" sk-pasted ") });
        }),
      );
      assert.equal(result._tag, "done");
      assert.deepEqual(enabledIds(settings.providerInstances), [
        "berserk-claude-0",
        "berserk-claude-1",
      ]);
      assert.equal(variableOf(settings, "berserk-claude-0", "ANTHROPIC_AUTH_TOKEN"), "sk-pasted");
      assert.equal(instanceKey(settings), "sk-bsk-new-1");
    }),
  );

  it.effect("logging in twice updates the same instances; logging out turns them off", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk();
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          yield* account.login(input({ origin: "https://custom-berserk.test:20898" }));
          return yield* account.logout("berserk");
        }),
      );
      assert.deepEqual(result.disabled.map(String), ["berserk-claude-1"]);
      assert.deepEqual(enabledIds(settings.providerInstances), []);
      assert.equal(
        variableOf(settings, "berserk-claude-1", "ANTHROPIC_BASE_URL"),
        "https://custom-berserk.test:20898/anthropic",
      );
    }),
  );
});

describe("parseUsageBalance", () => {
  it("reads a JSON number or a decimal string as the same balance, anything else as none", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 9_999_999_999 }),
        (yuan, fraction) => {
          const text = `${yuan}.${String(fraction).padStart(10, "0")}`;
          const fromString = GatewayAccount.parseUsageBalance(text);
          assert.equal(fromString, Number(text));
          assert.equal(GatewayAccount.parseUsageBalance(Number(text)), fromString);
          assert.equal(GatewayAccount.parseUsageBalance(` ${text} `), fromString);
        },
      ),
      { numRuns: 300 },
    );
    fc.assert(
      fc.property(fc.string(), (text) => {
        const parsed = GatewayAccount.parseUsageBalance(text);
        if (parsed !== undefined) {
          assert.isTrue(Number.isFinite(parsed));
          assert.match(text.trim(), /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u);
        }
      }),
    );
    for (const junk of ["", "12,5", "¥12.50", "1e3", "Infinity", "NaN", "0x10", null, true, {}]) {
      assert.isUndefined(GatewayAccount.parseUsageBalance(junk));
    }
    assert.isUndefined(GatewayAccount.parseUsageBalance(Number.POSITIVE_INFINITY));
    assert.equal(GatewayAccount.parseUsageBalance("12.5000000000"), 12.5);
  });
});

describe("netUsageBalance", () => {
  it("shows balance − debt; no debt field reads the balance as before", () => {
    // Witnesses from the v11 `/v1/usage` shape (contracts/README.md "GET /v1/usage 追加字段").
    assert.equal(GatewayAccount.netUsageBalance(0, 1.5), -1.5);
    assert.equal(GatewayAccount.netUsageBalance("12.5000000000", "0.0000000000"), 12.5);
    assert.equal(GatewayAccount.netUsageBalance(0.3, 0.1), 0.2);
    assert.equal(GatewayAccount.netUsageBalance(12.5, undefined), 12.5);
    assert.equal(GatewayAccount.netUsageBalance(12.5, null), 12.5);
    // An unreadable debt hides the balance rather than showing a debtor as solvent.
    assert.isUndefined(GatewayAccount.netUsageBalance(12.5, "lots"));
    assert.isUndefined(GatewayAccount.netUsageBalance(undefined, 1));
  });

  it("∀ balance, debt in 1e-10 yuan units: the difference is exact at contract precision", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000_000_000 }),
        fc.integer({ min: 0, max: 10_000_000_000_000 }),
        fc.boolean(),
        (balanceUnits, debtUnits, asString) => {
          const yuan = (units: number) =>
            asString ? (units / 1e10).toFixed(10) : Number((units / 1e10).toFixed(10));
          const net = GatewayAccount.netUsageBalance(yuan(balanceUnits), yuan(debtUnits));
          assert.isDefined(net);
          assert.closeTo(net!, (balanceUnits - debtUnits) / 1e10, 1e-9);
          if (debtUnits === 0) assert.equal(net, balanceUnits / 1e10);
          if (debtUnits > balanceUnits) assert.isBelow(net!, 0);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("GatewayAccount.status", () => {
  it.effect("shows a debtor's balance as balance − debt", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({
        usage: () =>
          usageJson({
            isValid: true,
            balance: 0,
            debt: 1.25,
            unit: "CNY",
            key_quota: null,
            key_quota_remaining: null,
          }),
      });
      const { result } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          return yield* account.status("berserk");
        }),
      );
      assert.equal(result.account?.balance, -1.25);
    }),
  );

  it.effect("shows a decimal-string balance as its number", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({
        usage: () => usageJson({ isValid: true, balance: "0.1234567890", unit: "CNY" }),
      });
      const { result } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          return yield* account.status("berserk");
        }),
      );
      assert.equal(result.account?.balance, 0.123456789);
      assert.deepEqual(
        result.account?.groups.map((group) => group.state),
        ["active"],
      );
    }),
  );

  it.effect("reports only the balance number, refreshes within seconds, never returns keys", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({
        usage: () => usageJson({ isValid: true, balance: 12.5, unit: "CNY", daily_usage: [] }),
      });
      const { result } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          const first = yield* account.status("berserk");
          assert.deepEqual(yield* account.status("berserk"), first);
          const usageCalls = () =>
            gateway.recorded.filter((request) => request.path === "/v1/usage").length;
          assert.equal(usageCalls(), 1);
          yield* TestClock.adjust("6 seconds");
          yield* account.status("berserk");
          assert.equal(usageCalls(), 2);
          return first;
        }),
      );
      const account = result.account;
      assert.isNotNull(account);
      if (account === null) return;
      assert.equal(account.balance, 12.5);
      // Balance only: the spend and warning fields old clients decode stay empty.
      assert.deepEqual(Object.keys(account).sort(), [
        "balance",
        "currency",
        "email",
        "fetchedAt",
        "groups",
        "lowBalance",
        "monthSpend",
        "origin",
      ]);
      assert.equal(account.currency, "CNY");
      assert.isFalse(account.lowBalance);
      assert.isNull(account.monthSpend);
      assert.isTrue(account.groups.every((group) => group.monthSpend === null));
      assert.isTrue(
        gateway.recorded
          .filter((request) => request.path.startsWith("/v1/usage"))
          .every((request) => request.path === "/v1/usage"),
      );
      assert.deepEqual(
        account.groups.map((group) => [group.groupId, group.state]),
        [[1, "active"]],
      );
      assert.equal(account.email, "u***@x.com");
      assert.notInclude(JSON.stringify(result), "sk-");
      assert.isTrue(
        gateway.recorded
          .filter((request) => request.path === "/v1/usage")
          .every((request) => request.authorization === "Bearer sk-bsk-new-1"),
      );
    }),
  );

  it.effect("marks a rejected key invalid and reports no account once signed out", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({
        usage: () => usageJson({ code: "INVALID_API_KEY", message: "Invalid API key" }, 401),
      });
      const { result } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          const signedIn = yield* account.status("berserk");
          yield* account.logout("berserk");
          return { signedIn, signedOut: yield* account.status("berserk") };
        }),
      );
      assert.deepEqual(
        result.signedIn.account?.groups.map((group) => group.state),
        ["invalid"],
      );
      assert.isNull(result.signedIn.account?.balance);
      assert.isNull(result.signedOut.account);
    }),
  );
});

describe("GatewayAccount.refreshModels", () => {
  it.effect("follows the gateway's model list and keeps the user's entries", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk();
      gateway.setModels(["model-a", FLASH]);
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          const service = yield* ServerSettings.ServerSettingsService;
          const id = ProviderInstanceId.make("berserk-claude-1");
          const instance = (yield* service.getSettings).providerInstances[id];
          assert.isDefined(instance);
          if (instance === undefined) return [];
          yield* service.updateProviderInstance({
            operation: "upsert",
            instanceId: id,
            instance: {
              ...instance,
              config: {
                ...(instance.config as object),
                customModels: ["model-a", { slug: FLASH, name: "Mine" }],
              },
            },
          });
          assert.deepEqual(yield* account.refreshModels, []);
          gateway.setModels([FLASH, "model-c"]);
          const updated = yield* account.refreshModels;
          assert.deepEqual(yield* account.refreshModels, []);
          return updated;
        }),
      );
      assert.deepEqual(result.map(String), ["berserk-claude-1"]);
      const config = settings.providerInstances[ProviderInstanceId.make("berserk-claude-1")]
        ?.config as { readonly customModels?: unknown } | undefined;
      assert.deepEqual(config?.customModels, [{ slug: FLASH, name: "Mine" }, "model-c"]);
    }),
  );

  it.effect("keeps user-added models through refreshes and re-sign-in until removed", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ usage: () => usageJson({ isValid: true, balance: 5 }) });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          const set = yield* account.setCustomModels({
            ...BERSERK,
            groupId: 1,
            models: ["my-model"],
          });
          gateway.setModels(["model-b"]);
          yield* account.refreshModels;
          yield* account.login(input());
          const listed = (yield* account.status("berserk")).account?.groups.find(
            (group) => group.groupId === 1,
          );
          yield* account.setCustomModels({ ...BERSERK, groupId: 1, models: [] });
          return { set, listed };
        }),
      );
      assert.deepEqual(result.set.updated.map(String), ["berserk-claude-1"]);
      assert.deepEqual(result.listed?.models, ["model-b", "my-model"]);
      assert.deepEqual(result.listed?.customModels, ["my-model"]);
      const config = settings.providerInstances[ProviderInstanceId.make("berserk-claude-1")]
        ?.config as { readonly customModels?: unknown } | undefined;
      assert.deepEqual(config?.customModels, ["model-b"]);
    }),
  );
});

const NOEXP_JWT = "jwt-access-token-value";
const NOEXP_REFRESH = "jwt-refresh-token-value";

/**
 * NOEXP as sub2api serves it: top-level `reason` errors, `/auth/login/2fa` temp tokens, groups at
 * `/api/v1/groups/available`, keys listed per group with their plaintext, `/v1/usage` with spends.
 */
const fakeNoexp = (
  options: {
    readonly totp?: boolean;
    readonly existingKeys?: ReadonlyArray<{ key: string; name: string; group_id: number }>;
    readonly usage?: (apiKey: string) => Response;
    readonly publicSettings?: { readonly emailVerify?: boolean; readonly captcha?: boolean };
  } = {},
) => {
  const recorded: Recorded[] = [];
  const keys = [...(options.existingKeys ?? [])];
  let created = 0;
  const reply = (data: unknown, status = 200) =>
    new Response(JSON.stringify(status === 200 ? { code: 0, message: "success", data } : data), {
      status,
      headers: { "content-type": "application/json" },
    });
  const session = () =>
    reply({ access_token: NOEXP_JWT, refresh_token: NOEXP_REFRESH, user: { email: "u@x.com" } });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const method = init?.method ?? "GET";
    recorded.push({
      origin: url.origin,
      method,
      path: `${url.pathname}${url.search}`,
      body,
      authorization: headers.get("authorization"),
    });
    switch (`${method} ${url.pathname}`) {
      case "POST /api/v1/auth/login":
        if (body.password !== PASSWORD) {
          return reply({ code: 401, message: "invalid email or password" }, 401);
        }
        return options.totp
          ? reply({ requires_2fa: true, temp_token: "temp-1", user_email_masked: "u***@x.com" })
          : session();
      case "POST /api/v1/auth/login/2fa":
        return body.totp_code === TOTP && body.temp_token === "temp-1"
          ? session()
          : body.temp_token === "temp-1"
            ? reply({ code: 400, message: "invalid totp code", reason: "TOTP_INVALID_CODE" }, 400)
            : reply({ code: 400, message: "Invalid or expired 2FA session" }, 400);
      case "POST /api/v1/auth/register":
        return body.session_mode === undefined ? session() : reply({ code: 400 }, 400);
      case "GET /api/v1/settings/public":
        return reply({
          registration_enabled: true,
          email_verify_enabled: options.publicSettings?.emailVerify ?? false,
          invitation_code_enabled: false,
          turnstile_enabled: options.publicSettings?.captcha ?? false,
        });
      case "POST /api/v1/auth/logout":
        return reply({ message: "ok" });
      case "GET /api/v1/groups/available":
        return reply([
          { id: 1, name: "Claude", platform: "anthropic" },
          { id: 2, name: "GPT", platform: "openai" },
          { id: 3, name: "Gemini", platform: "gemini" },
        ]);
      case "GET /api/v1/keys": {
        const groupId = Number(url.searchParams.get("group_id"));
        return reply({
          items: keys
            .filter((key) => key.group_id === groupId)
            .map((key) => ({ ...key, status: "active" })),
          total: 0,
        });
      }
      case "POST /api/v1/keys": {
        created += 1;
        const key = {
          key: `sk-created-${body.group_id}`,
          name: body.name,
          group_id: body.group_id,
        };
        keys.push(key);
        return reply(key);
      }
      case "DELETE /api/v1/keys":
        return reply({ code: 500 }, 500);
      case "GET /v1/models":
        return new Response(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }), {
          status: 200,
        });
      case "GET /v1/usage":
        if (options.usage) {
          return options.usage(headers.get("authorization")?.replace(/^Bearer /u, "") ?? "");
        }
    }
    return reply({ code: 404, message: "not found" }, 404);
  };
  return { fetch, recorded, created: () => created, keys: () => keys };
};

const noexpInput = (overrides: Partial<GatewayLoginInput> = {}): GatewayLoginInput => ({
  ...input(overrides),
  gateway: "noexp",
});
const prefixed = (instances: Readonly<Record<string, ProviderInstanceConfig>>, prefix: string) =>
  Object.entries(instances)
    .filter(([id, instance]) => id.startsWith(prefix) && instance.enabled !== false)
    .map(([id]) => id)
    .sort();

describe("GatewayAccount: NOEXP (sub2api)", () => {
  it.effect("configures every supported group, reusing a matching key and creating the rest", () =>
    Effect.gen(function* () {
      const gateway = fakeNoexp({
        existingKeys: [
          { key: "sk-other-name", name: "mine", group_id: 1 },
          { key: "sk-reused-1", name: "N9 · Claude", group_id: 1 },
        ],
      });
      const { result, settings } = yield* run(gateway, (account) => account.login(noexpInput()));
      assert.equal(result._tag, "done");
      if (result._tag !== "done") return;
      assert.deepEqual(
        result.configured.map((group) => group.instances.map((instance) => instance.instanceId)),
        [["noexp-claude-1"], ["noexp-codex-2"]],
      );
      assert.deepEqual(result.skipped, [
        { groupName: "Gemini", platform: "gemini", reason: "unsupported_platform" },
      ]);
      // Reuse, never delete: one key created for GPT, the user's keys and the reused one stay.
      assert.equal(gateway.created(), 1);
      assert.isFalse(gateway.recorded.some((request) => request.method === "DELETE"));
      assert.deepEqual(
        gateway.keys().map((key) => key.key),
        ["sk-other-name", "sk-reused-1", "sk-created-2"],
      );
      const claude = settings.providerInstances[ProviderInstanceId.make("noexp-claude-1")];
      assert.equal(claude?.driver, ProviderDriverKind.make("claudeAgent"));
      assert.include(JSON.stringify(claude), "sk-reused-1");
      const signIn = gateway.recorded.find((request) => request.path === "/api/v1/auth/login");
      assert.deepEqual(signIn?.body, { email: "u@x.com", password: PASSWORD });
      const logout = gateway.recorded.find((request) => request.path === "/api/v1/auth/logout");
      assert.equal(logout?.authorization, `Bearer ${NOEXP_JWT}`);
      assert.deepEqual(logout?.body, { refresh_token: NOEXP_REFRESH });
      const persisted = JSON.stringify(settings);
      for (const leaked of [PASSWORD, NOEXP_JWT, NOEXP_REFRESH])
        assert.notInclude(persisted, leaked);
      // NOEXP is not the gateway that seeds role models.
      assert.isNull(settings.defaultModelSelection);
    }),
  );

  it.effect("a request without `gateway`, as older clients send it, means NOEXP", () =>
    Effect.gen(function* () {
      const gateway = fakeNoexp();
      const { gateway: _omit, ...legacy } = noexpInput();
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(legacy);
          const status = yield* account.status();
          yield* account.logout();
          return status;
        }),
      );
      assert.equal(result.account?.currency, "USD");
      assert.deepEqual(prefixed(settings.providerInstances, "noexp-"), []);
      assert.deepEqual(prefixed(settings.providerInstances, "berserk-"), []);
      assert.isTrue(
        gateway.recorded.some((request) => request.path === "/api/v1/groups/available"),
      );
    }),
  );

  it.effect("asks for a 2FA code with the gateway's temp token, then finishes with it", () =>
    Effect.gen(function* () {
      const gateway = fakeNoexp({ totp: true });
      const { result } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          const first = yield* account.login(noexpInput());
          assert.deepEqual(first, {
            _tag: "needs_2fa",
            tempToken: "temp-1",
            emailMasked: "u***@x.com",
          });
          const wrong = yield* Effect.flip(
            account.login(noexpInput({ tempToken: "temp-1", totpCode: "000000" })),
          );
          assert.equal(wrong._tag === "NoexpLoginError" && wrong.reason, "invalid_totp");
          const expired = yield* Effect.flip(
            account.login(noexpInput({ tempToken: "temp-gone", totpCode: TOTP })),
          );
          assert.equal(expired._tag === "NoexpLoginError" && expired.reason, "gateway_error");
          return yield* account.login(noexpInput({ tempToken: "temp-1", totpCode: TOTP }));
        }),
      );
      assert.equal(result._tag, "done");
      assert.deepEqual(
        gateway.recorded
          .filter((request) => request.path === "/api/v1/auth/login/2fa")
          .map((request) => (request.body as { totp_code?: string }).totp_code),
        ["000000", TOTP, TOTP],
      );
    }),
  );

  it.effect("rejects a wrong password without writing anything", () =>
    Effect.gen(function* () {
      const { result, settings } = yield* run(fakeNoexp(), (account) =>
        Effect.flip(account.login(noexpInput({ password: Redacted.make("wrong") }))),
      );
      assert.equal(result._tag === "NoexpLoginError" && result.reason, "invalid_credentials");
      assert.deepEqual(prefixed(settings.providerInstances, "noexp-"), []);
    }),
  );

  it.effect("reads its own sign-up fields and registers without a session mode", () =>
    Effect.gen(function* () {
      const gateway = fakeNoexp({ publicSettings: { emailVerify: true } });
      const { result } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* account.registerOptions({ gateway: "noexp" }), {
            registrationEnabled: true,
            emailVerifyRequired: true,
            invitationCodeRequired: false,
            captchaRequired: false,
            registerUrl: `${ORIGIN}/register`,
          });
          return yield* account.register({ ...noexpInput(), verifyCode: "246810" });
        }),
      );
      assert.equal(result._tag, "done");
      const register = gateway.recorded.find((request) => request.path === "/api/v1/auth/register");
      assert.deepEqual(register?.body, {
        email: "u@x.com",
        password: PASSWORD,
        verify_code: "246810",
      });
      const captcha = yield* run(fakeNoexp({ publicSettings: { captcha: true } }), (account) =>
        Effect.flip(account.register(noexpInput())),
      );
      assert.equal(
        captcha.result._tag === "NoexpLoginError" && captcha.result.reason,
        "register_unavailable",
      );
    }),
  );

  it.effect("reports balance in USD with spends and the $2 low-balance line", () =>
    Effect.gen(function* () {
      const gateway = fakeNoexp({
        usage: (apiKey) =>
          apiKey === "sk-created-2"
            ? usageJson({ code: "INVALID_API_KEY", message: "Invalid API key" }, 401)
            : usageJson({
                isValid: true,
                balance: "1.50",
                unit: "USD",
                daily_usage: [
                  { date: "1969-12-31", actual_cost: 9 },
                  { date: "1970-01-01", actual_cost: 0.25 },
                ],
              }),
      });
      const { result } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(noexpInput());
          return yield* account.status("noexp");
        }),
      );
      const account = result.account;
      assert.isNotNull(account);
      if (account === null) return;
      assert.equal(account.balance, 1.5);
      assert.equal(account.currency, "USD");
      assert.isTrue(account.lowBalance);
      assert.equal(account.monthSpend, 0.25);
      assert.equal(account.todaySpend, 0.25);
      assert.deepEqual(
        account.groups.map((group) => [group.groupId, group.state, group.monthSpend]),
        [
          [1, "active", 0.25],
          [2, "invalid", null],
        ],
      );
      assert.notInclude(JSON.stringify(result), "sk-");
      // NOEXP asks for this month's days in UTC.
      assert.isTrue(
        gateway.recorded
          .filter((request) => request.path.startsWith("/v1/usage"))
          .every((request) => request.path === "/v1/usage?days=1&timezone=UTC"),
      );
    }),
  );

  it.effect("both gateways sign in side by side, each with its own instances and status", () =>
    Effect.gen(function* () {
      const berserkOrigin = "https://berserk-side.test";
      const noexp = fakeNoexp({ usage: () => usageJson({ isValid: true, balance: 5 }) });
      const berserk = fakeBerserk({ usage: () => usageJson({ isValid: true, balance: "7.5" }) });
      const fetch: typeof globalThis.fetch = (url, init) =>
        new URL(typeof url === "string" ? url : url.toString()).origin === berserkOrigin
          ? berserk.fetch(url, init)
          : noexp.fetch(url, init);
      const { result, settings } = yield* run({ fetch }, (account) =>
        Effect.gen(function* () {
          yield* account.login(noexpInput());
          yield* account.login(input({ origin: berserkOrigin }));
          const both = {
            noexp: yield* account.status("noexp"),
            berserk: yield* account.status("berserk"),
          };
          const disabled = yield* account.logout("berserk");
          return { both, disabled };
        }),
      );
      assert.deepEqual(
        [result.both.noexp.account?.balance, result.both.noexp.account?.currency],
        [5, "USD"],
      );
      assert.deepEqual(
        [result.both.berserk.account?.balance, result.both.berserk.account?.currency],
        [7.5, "CNY"],
      );
      assert.deepEqual(result.disabled.disabled.map(String), ["berserk-claude-1"]);
      // Signing out of one leaves the other signed in.
      assert.deepEqual(prefixed(settings.providerInstances, "noexp-"), [
        "noexp-claude-1",
        "noexp-codex-2",
      ]);
      assert.deepEqual(prefixed(settings.providerInstances, "berserk-"), []);
      // Berserk seeded the role models even with NOEXP signed in first.
      assert.equal(settings.defaultModelSelection?.instanceId, "berserk-claude-1");
      assert.isFalse(noexp.recorded.some((request) => request.method === "DELETE"));
    }),
  );
});
