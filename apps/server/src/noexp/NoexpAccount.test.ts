// 职责：守住网关账号一键登录：分组到实例映射的全称性质，以及对假网关的密码/浏览器授权/密钥登录、注册、退出与多网关隔离。
// 边界：不触网络；注入 fetch 与测试设置层；假 berserkserver 没有分组接口、建密钥不收 group_id。
// 不变量：实例 id 稳定唯一、合并幂等、只有 anthropic/openai 映射到 CLI 驱动；反复登录/注册只留一把 N9 密钥；密码与 JWT 永不落盘。
import { assert, describe, it } from "@effect/vitest";
import {
  type CustomModelSetting,
  type NoexpLoginInput,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@n9tools/contracts";
import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import * as ServerSettings from "../serverSettings.ts";
import * as NoexpAccount from "./NoexpAccount.ts";
import {
  buildNoexpInstances,
  keyPlatformOf,
  mergeNoexpCustomModels,
  mergeNoexpInstance,
  type NoexpGroupAccess,
  noexpInstancesToDisable,
} from "./noexpInstances.ts";

const ORIGIN = "https://noexp.test";
const PASSWORD = "hunter2-password";
const JWT = "jwt-access-token-value";
const REFRESH = "jwt-refresh-token-value";
const REJECTED_KEY = "sk-revoked";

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
}) satisfies fc.Arbitrary<NoexpGroupAccess>;

describe("buildNoexpInstances", () => {
  it("maps groups to stable, unique, idempotent instances holding only the group key", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(groupArb, { selector: (group) => group.groupId, maxLength: 8 }),
        (groups) => {
          const plan = buildNoexpInstances("noexp", ORIGIN, groups);
          const ids = plan.instances.map(([id]) => id);
          assert.equal(new Set(ids).size, ids.length);
          assert.deepEqual(buildNoexpInstances("noexp", ORIGIN, groups), plan);

          const keyByGroup = new Map(groups.map((group) => [group.groupId, group.apiKey]));
          for (const configured of plan.configured) {
            const cli = configured.instances.filter((instance) => instance.driver !== "n9");
            const expectedCli =
              configured.platform === "anthropic"
                ? ["claudeAgent"]
                : configured.platform === "openai"
                  ? ["codex"]
                  : [];
            assert.deepEqual(
              cli.map((instance) => instance.driver),
              expectedCli,
            );
            for (const { instanceId } of configured.instances) {
              assert.match(
                instanceId,
                new RegExp(`^noexp-(claude|codex|n9)-${configured.groupId}$`),
              );
            }
          }
          for (const [id, instance] of plan.instances) {
            const groupId = Number(id.split("-").at(-1));
            const secrets = [
              ...(instance.environment ?? []).filter((variable) => variable.sensitive),
              ...(instance.driver === "n9"
                ? [{ value: (instance.config as { apiKey: string }).apiKey }]
                : []),
            ];
            assert.isAbove(secrets.length, 0);
            for (const variable of secrets) assert.equal(variable.value, keyByGroup.get(groupId));
            const merged = mergeNoexpInstance(undefined, instance);
            assert.deepEqual(mergeNoexpInstance(merged, instance), merged);
          }
          for (const configured of plan.configured) {
            assert.include(["anthropic", "openai", "deepseek"], configured.platform);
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
    const [[id, fresh]] = buildNoexpInstances("noexp", ORIGIN, [
      { groupId: 7, groupName: "Claude", platform: "anthropic", apiKey: "sk-new", models: [] },
    ]).instances as [[ProviderInstanceId, ProviderInstanceConfig]];
    const existing: ProviderInstanceConfig = {
      ...fresh,
      displayName: "My Claude",
      enabled: false,
      environment: [
        { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-old", sensitive: true },
        { name: "HTTPS_PROXY", value: "http://proxy", sensitive: false },
      ],
    };
    const merged = mergeNoexpInstance(existing, fresh);
    assert.equal(merged.displayName, "My Claude");
    assert.isTrue(merged.enabled);
    assert.deepEqual(
      merged.environment?.map((variable) => [variable.name, variable.value]),
      [
        ["HTTPS_PROXY", "http://proxy"],
        ["ANTHROPIC_BASE_URL", ORIGIN],
        ["ANTHROPIC_AUTH_TOKEN", "sk-new"],
        ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"],
      ],
    );
    assert.deepEqual(
      noexpInstancesToDisable("noexp", { [id]: merged, codex: { driver: fresh.driver } }),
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

interface Recorded {
  readonly origin: string;
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly authorization: string | null;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(status === 200 ? { code: 0, message: "success", data } : data), {
    status,
    headers: { "content-type": "application/json" },
  });

const fakeGateway = (options: {
  readonly totp?: boolean;
  readonly existingKeys?: ReadonlyArray<{ key: string; name: string; group_id: number }>;
  readonly usage?: (apiKey: string) => Response;
  /** Serves `/api/v1/auth/device/*`: one pending poll, then the user's answer. */
  readonly device?: "approve" | "deny" | "foreign-page";
}) => {
  const recorded: Recorded[] = [];
  let devicePolls = 0;
  let deviceRedeemed = false;
  let models = ["model-a", "model-b"];
  const keys = [...(options.existingKeys ?? [])];
  let created = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const method = init?.method ?? "GET";
    recorded.push({
      origin: url.origin,
      method,
      path: url.pathname,
      body,
      authorization: headers.get("authorization"),
    });
    const route = `${method} ${url.pathname}`;
    if (route === "POST /api/v1/auth/login") {
      if (body.password !== PASSWORD) {
        return json({ code: 401, message: "invalid email or password" }, 401);
      }
      return options.totp
        ? json({ requires_2fa: true, temp_token: "temp-1", user_email_masked: "u***@x.com" })
        : json({ access_token: JWT, refresh_token: REFRESH, user: { email: "u@x.com" } });
    }
    if (route === "POST /api/v1/auth/login/2fa") {
      return body.totp_code === "123456" && body.temp_token === "temp-1"
        ? json({ access_token: JWT, refresh_token: REFRESH, user: { email: "u@x.com" } })
        : body.temp_token === "temp-1"
          ? json({ code: 400, message: "invalid totp code", reason: "TOTP_INVALID_CODE" }, 400)
          : json({ code: 400, message: "Invalid or expired 2FA session" }, 400);
    }
    if (route === "POST /api/v1/auth/logout") return json({ message: "ok" });
    if (route === "POST /api/v1/auth/device/code" && options.device) {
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
    if (route === "POST /api/v1/auth/device/token" && options.device) {
      if (body.device_code !== "dev-1" || deviceRedeemed) return json({ status: "expired" });
      devicePolls += 1;
      if (devicePolls === 1) return json({ status: "slow_down", interval: 7 });
      if (options.device === "deny") return json({ status: "denied" });
      deviceRedeemed = true;
      return json({
        status: "approved",
        access_token: JWT,
        refresh_token: REFRESH,
        user: { email: "u@x.com" },
      });
    }
    if (route === "GET /api/v1/groups/available") {
      return json([
        { id: 1, name: "Claude", platform: "anthropic" },
        { id: 2, name: "GPT", platform: "openai" },
        { id: 3, name: "Gemini", platform: "gemini" },
      ]);
    }
    if (route === "GET /api/v1/keys") {
      const groupId = Number(url.searchParams.get("group_id"));
      return json({
        items: keys
          .filter((key) => key.group_id === groupId)
          .map((key) => ({ ...key, status: "active" })),
        total: 0,
      });
    }
    if (route === "POST /api/v1/keys") {
      created += 1;
      const key = { key: `sk-created-${body.group_id}`, name: body.name, group_id: body.group_id };
      keys.push(key);
      return json(key);
    }
    if (route === "GET /v1/models") {
      const key =
        headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer /u, "");
      if (key === REJECTED_KEY) {
        return new Response(JSON.stringify({ error: { message: "invalid api key" } }), {
          status: 401,
        });
      }
      return new Response(JSON.stringify({ data: models.map((id) => ({ id })) }), {
        status: 200,
      });
    }
    if (route === "GET /v1/usage" && options.usage) {
      return options.usage(headers.get("authorization")?.replace(/^Bearer /u, "") ?? "");
    }
    return json({ code: 404, message: "not found" }, 404);
  };
  return {
    fetch,
    recorded,
    created: () => created,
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
    account: NoexpAccount.NoexpAccount["Service"],
  ) => Effect.Effect<A, E, ServerSettings.ServerSettingsService>,
) =>
  Effect.gen(function* () {
    const account = yield* NoexpAccount.make({ origin: ORIGIN, fetch: gateway.fetch });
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

const input = (overrides: Partial<NoexpLoginInput> = {}): NoexpLoginInput => ({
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

describe("mergeNoexpCustomModels", () => {
  it("is idempotent, lists exactly the gateway's models and keeps the user's entries", () => {
    fc.assert(
      fc.property(
        fc.array(customModelArb, { maxLength: 8 }),
        discoveredArb,
        (current, discovered) => {
          const merged = mergeNoexpCustomModels(current, discovered);
          assert.deepEqual(mergeNoexpCustomModels(merged, discovered), merged);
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

describe("NoexpAccount", () => {
  it.effect("configures every supported group, reusing a matching key and creating the rest", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({
        existingKeys: [
          { key: "sk-other-name", name: "mine", group_id: 1 },
          { key: "sk-reused-1", name: "N9 · Claude", group_id: 1 },
        ],
      });
      const { result, settings } = yield* run(gateway, (account) => account.login(input()));
      assert.equal(result._tag, "done");
      if (result._tag !== "done") return;
      assert.deepEqual(
        result.configured.map((group) => group.instances.map((instance) => instance.instanceId)),
        [
          ["noexp-claude-1", "noexp-n9-1"],
          ["noexp-codex-2", "noexp-n9-2"],
        ],
      );
      assert.deepEqual(result.skipped, [
        { groupName: "Gemini", platform: "gemini", reason: "unsupported_platform" },
      ]);
      assert.equal(gateway.created(), 1);
      const claude = settings.providerInstances[ProviderInstanceId.make("noexp-claude-1")];
      assert.equal(claude?.driver, ProviderDriverKind.make("claudeAgent"));
      assert.include(JSON.stringify(claude), "sk-reused-1");
      const logout = gateway.recorded.find((request) => request.path === "/api/v1/auth/logout");
      assert.equal(logout?.authorization, `Bearer ${JWT}`);
      assert.deepEqual(logout?.body, { refresh_token: REFRESH });
      const persisted = JSON.stringify(settings);
      for (const leaked of [PASSWORD, JWT, REFRESH]) assert.notInclude(persisted, leaked);
    }),
  );

  it.effect("asks for a 2FA code, then finishes with it", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({ totp: true });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          const first = yield* account.login(input());
          assert.deepEqual(first, {
            _tag: "needs_2fa",
            tempToken: "temp-1",
            emailMasked: "u***@x.com",
          });
          const wrong = yield* Effect.flip(
            account.login(input({ tempToken: "temp-1", totpCode: "000000" })),
          );
          assert.equal(wrong._tag === "NoexpLoginError" && wrong.reason, "invalid_totp");
          const expired = yield* Effect.flip(
            account.login(input({ tempToken: "temp-gone", totpCode: "123456" })),
          );
          assert.equal(expired._tag === "NoexpLoginError" && expired.reason, "gateway_error");
          return yield* account.login(input({ tempToken: "temp-1", totpCode: "123456" }));
        }),
      );
      assert.equal(result._tag, "done");
      assert.equal(
        Object.keys(settings.providerInstances).filter((id) => id.startsWith("noexp-")).length,
        4,
      );
      assert.notInclude(JSON.stringify(settings), PASSWORD);
    }),
  );

  it.effect("rejects a wrong password without writing anything", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.flip(account.login(input({ password: Redacted.make("wrong") }))),
      );
      assert.equal(result._tag === "NoexpLoginError" && result.reason, "invalid_credentials");
      assert.isFalse(Object.keys(settings.providerInstances).some((id) => id.startsWith("noexp-")));
    }),
  );

  it.effect("a browser sign-in polls until approved, configures the account, then is spent", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({ device: "approve" });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          const started = yield* account.deviceStart({});
          assert.deepEqual(started, {
            deviceCode: "dev-1",
            userCode: "WDJB-MJHT",
            verificationUrl: `${ORIGIN}/device?user_code=WDJB-MJHT`,
            expiresInSeconds: 600,
            intervalSeconds: 5,
          });
          const poll = () => account.devicePoll({ deviceCode: started.deviceCode });
          assert.deepEqual(yield* poll(), { _tag: "pending", intervalSeconds: 7 });
          const done = yield* poll();
          assert.deepEqual(yield* poll(), { _tag: "expired" });
          return done;
        }),
      );
      assert.equal(result._tag === "done" && result.email, "u@x.com");
      assert.deepEqual(
        result._tag === "done" &&
          result.configured.flatMap((group) => group.instances.map((i) => String(i.instanceId))),
        ["noexp-claude-1", "noexp-n9-1", "noexp-codex-2", "noexp-n9-2"],
      );
      const code = gateway.recorded.find((request) => request.path === "/api/v1/auth/device/code");
      assert.equal((code?.body as { client_id?: string } | undefined)?.client_id, "n9");
      const logout = gateway.recorded.find((request) => request.path === "/api/v1/auth/logout");
      assert.equal(logout?.authorization, `Bearer ${JWT}`);
      const persisted = JSON.stringify(settings);
      for (const leaked of [JWT, REFRESH, "dev-1"]) assert.notInclude(persisted, leaked);
    }),
  );

  it.effect("browser sign-in: unsupported gateway, foreign page and a denial write nothing", () =>
    Effect.gen(function* () {
      const without = yield* run(fakeGateway({}), (account) =>
        Effect.flip(account.deviceStart({})),
      );
      assert.equal(without.result.reason, "unsupported");
      const foreign = yield* run(fakeGateway({ device: "foreign-page" }), (account) =>
        Effect.flip(account.deviceStart({})),
      );
      assert.equal(foreign.result.reason, "gateway_error");
      const denied = yield* run(fakeGateway({ device: "deny" }), (account) =>
        Effect.gen(function* () {
          const started = yield* account.deviceStart({});
          yield* account.devicePoll({ deviceCode: started.deviceCode });
          return yield* account.devicePoll({ deviceCode: started.deviceCode });
        }),
      );
      assert.deepEqual(denied.result, { _tag: "denied" });
      assert.isFalse(
        Object.keys(denied.settings.providerInstances).some((id) => id.startsWith("noexp-")),
      );
    }),
  );

  it.effect("a Berserk API key alone fills an unset default model, so rooms can start", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      gateway.setModels(["deepseek-v4.1-flash"]);
      const { settings } = yield* run(gateway, (account) =>
        account.keyLogin({ gateway: "berserk", apiKey: Redacted.make("sk-pasted") }),
      );
      assert.equal(settings.defaultModelSelection?.model, "deepseek-v4.1-flash");
    }),
  );

  it.effect("logging in twice updates the same instances; logging out turns them off", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          yield* account.login(input());
          return yield* account.logout();
        }),
      );
      const noexpIds = Object.keys(settings.providerInstances).filter((id) =>
        id.startsWith("noexp-"),
      );
      assert.equal(noexpIds.length, 4);
      assert.equal(gateway.created(), 2);
      assert.deepEqual([...result.disabled].sort(), [...noexpIds].sort());
      for (const id of noexpIds) {
        assert.isFalse(settings.providerInstances[ProviderInstanceId.make(id)]?.enabled);
      }
    }),
  );

  it.effect("a pasted key configures group 0 without displacing the account's groups", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          const rejected = yield* Effect.flip(
            account.keyLogin({ apiKey: Redacted.make(REJECTED_KEY) }),
          );
          assert.equal(
            rejected._tag === "NoexpLoginError" && rejected.reason,
            "invalid_credentials",
          );
          const service = yield* ServerSettings.ServerSettingsService;
          assert.deepEqual(
            enabledIds((yield* service.getSettings).providerInstances, "noexp-"),
            [],
          );

          gateway.setModels(["claude-sonnet-4", "claude-haiku-4"]);
          const pasted = yield* account.keyLogin({ apiKey: Redacted.make(" sk-pasted ") });
          assert.deepEqual(
            pasted._tag === "done" &&
              pasted.configured.map((group) => [
                group.platform,
                ...group.instances.map((instance) => String(instance.instanceId)),
              ]),
            [["anthropic", "noexp-claude-0", "noexp-n9-0"]],
          );
          yield* account.login(input());
          assert.deepEqual(enabledIds((yield* service.getSettings).providerInstances, "noexp-"), [
            "noexp-claude-0",
            "noexp-claude-1",
            "noexp-codex-2",
            "noexp-n9-0",
            "noexp-n9-1",
            "noexp-n9-2",
          ]);

          gateway.setModels(["gpt-5", "gpt-5-mini"]);
          return yield* account.keyLogin({ apiKey: Redacted.make("sk-pasted-2") });
        }),
      );
      assert.equal(result._tag, "done");
      assert.deepEqual(enabledIds(settings.providerInstances, "noexp-"), [
        "noexp-claude-1",
        "noexp-codex-0",
        "noexp-codex-2",
        "noexp-n9-0",
        "noexp-n9-1",
        "noexp-n9-2",
      ]);
      const harness = settings.providerInstances[ProviderInstanceId.make("noexp-n9-0")];
      assert.equal((harness?.config as { apiKey?: string } | undefined)?.apiKey, "sk-pasted-2");
    }),
  );

  it.effect("each gateway keeps its own instances, origin and status", () =>
    Effect.gen(function* () {
      const custom = "https://custom-berserk.test:20898";
      const gateway = fakeGateway({
        usage: () => usageJson({ isValid: true, balance: 3, unit: "USD" }),
      });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          const done = yield* account.login(input({ gateway: "berserk", origin: custom }));
          assert.equal(done._tag, "done");
          const usageOrigins = () => [
            ...new Set(
              gateway.recorded
                .filter((request) => request.path === "/v1/usage")
                .map((request) => request.origin),
            ),
          ];
          assert.equal((yield* account.status("berserk")).account?.balance, 3);
          assert.deepEqual(usageOrigins(), [custom]);
          assert.equal((yield* account.status()).account?.balance, 3);
          assert.deepEqual(usageOrigins().sort(), [custom, ORIGIN].sort());
          return yield* account.logout("berserk");
        }),
      );
      assert.deepEqual(result.disabled.map(String).sort(), [
        "berserk-claude-1",
        "berserk-codex-2",
        "berserk-n9-1",
        "berserk-n9-2",
      ]);
      assert.deepEqual(enabledIds(settings.providerInstances, "noexp-"), [
        "noexp-claude-1",
        "noexp-codex-2",
        "noexp-n9-1",
        "noexp-n9-2",
      ]);
      const berserk = settings.providerInstances[ProviderInstanceId.make("berserk-claude-1")];
      assert.equal(berserk?.displayName, "Berserk · Claude");
      assert.deepEqual(
        berserk?.environment?.find((variable) => variable.name === "ANTHROPIC_BASE_URL")?.value,
        custom,
      );
      assert.deepEqual(
        gateway.recorded
          .filter((request) => request.path === "/api/v1/auth/login")
          .map((request) => request.origin),
        [ORIGIN, custom],
      );
    }),
  );
});

const enabledIds = (
  instances: Readonly<Record<string, ProviderInstanceConfig>>,
  prefix: string,
): string[] =>
  Object.entries(instances)
    .filter(([id, instance]) => id.startsWith(prefix) && instance.enabled !== false)
    .map(([id]) => id)
    .sort();

const usageJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("NoexpAccount.status", () => {
  it.effect("reads balance and month spend per key, caches for a minute, never returns keys", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({
        usage: (apiKey) =>
          usageJson({
            mode: "unrestricted",
            isValid: true,
            balance: 1.5,
            unit: "USD",
            daily_usage: [
              { date: "1969-12-31", actual_cost: 9 },
              { date: "1970-01-01", actual_cost: apiKey === "sk-created-1" ? 0.25 : 0.5 },
            ],
          }),
      });
      const { result } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          const first = yield* account.status();
          const cached = yield* account.status();
          assert.deepEqual(cached, first);
          const usageCalls = () =>
            gateway.recorded.filter((request) => request.path === "/v1/usage").length;
          assert.equal(usageCalls(), 2);
          yield* TestClock.adjust("61 seconds");
          yield* account.status();
          assert.equal(usageCalls(), 4);
          return first;
        }),
      );
      const account = result.account;
      assert.isNotNull(account);
      if (account === null) return;
      assert.equal(account.balance, 1.5);
      assert.equal(account.currency, "USD");
      assert.isTrue(account.lowBalance);
      assert.equal(account.monthSpend, 0.75);
      assert.equal(account.todaySpend, 0.75);
      assert.equal(account.email, "u***@x.com");
      assert.deepEqual(
        account.groups.map((group) => [group.groupId, group.state, group.monthSpend]),
        [
          [1, "active", 0.25],
          [2, "active", 0.5],
        ],
      );
      assert.deepEqual(account.groups[0]?.instanceIds.map(String), [
        "noexp-claude-1",
        "noexp-n9-1",
      ]);
      assert.notInclude(JSON.stringify(result), "sk-");
      assert.isTrue(
        gateway.recorded
          .filter((request) => request.path === "/v1/usage")
          .every((request) => request.authorization?.startsWith("Bearer sk-created-")),
      );
    }),
  );

  it.effect("marks rejected keys invalid and reports no account once signed out", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({
        usage: (apiKey) =>
          apiKey === "sk-created-2"
            ? usageJson({ code: "INVALID_API_KEY", message: "Invalid API key" }, 401)
            : usageJson({ mode: "unrestricted", isValid: true, planName: "sub" }),
      });
      const { result } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          const signedIn = yield* account.status();
          yield* account.logout();
          return { signedIn, signedOut: yield* account.status() };
        }),
      );
      assert.deepEqual(
        result.signedIn.account?.groups.map((group) => group.state),
        ["active", "invalid"],
      );
      assert.isNull(result.signedIn.account?.balance);
      assert.isFalse(result.signedIn.account?.lowBalance);
      assert.isNull(result.signedIn.account?.monthSpend);
      assert.isNull(result.signedOut.account);
    }),
  );
});

describe("NoexpAccount.refreshModels", () => {
  it.effect("follows the gateway's model list and keeps the user's entries", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          const service = yield* ServerSettings.ServerSettingsService;
          const id = ProviderInstanceId.make("noexp-n9-1");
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
                customModels: ["model-a", { slug: "model-b", name: "Mine" }],
              },
            },
          });
          assert.deepEqual(yield* account.refreshModels, []);
          gateway.setModels(["model-b", "model-c"]);
          const updated = yield* account.refreshModels;
          assert.deepEqual(yield* account.refreshModels, []);
          return updated;
        }),
      );
      assert.deepEqual(result.map(String).sort(), [
        "noexp-claude-1",
        "noexp-codex-2",
        "noexp-n9-1",
        "noexp-n9-2",
      ]);
      const models = (id: string) => {
        const config = settings.providerInstances[ProviderInstanceId.make(id)]?.config as
          | { readonly customModels?: unknown }
          | undefined;
        return config?.customModels;
      };
      assert.deepEqual(models("noexp-n9-1"), [{ slug: "model-b", name: "Mine" }, "model-c"]);
      assert.deepEqual(models("noexp-claude-1"), ["model-b", "model-c"]);
    }),
  );

  it.effect("a Berserk account sign-in fills only the unset default and role models", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          const chosen = { instanceId: ProviderInstanceId.make("mine"), model: "picked" };
          yield* service.updateSettings({ interrogateModelSelection: chosen });
          yield* account.login(input());
          yield* account.login({ ...input(), gateway: "berserk" });
        }),
      );
      const berserk = { instanceId: ProviderInstanceId.make("berserk-claude-1"), model: "model-a" };
      assert.deepEqual(settings.defaultModelSelection, berserk);
      // Without the gateway's flash model, text generation falls back to the group's first model.
      assert.deepEqual(settings.textGenerationModelSelection, berserk);
      assert.deepEqual(settings.builderModelSelection, berserk);
      assert.deepEqual(settings.interrogateModelSelection, {
        instanceId: ProviderInstanceId.make("mine"),
        model: "picked",
      });
    }),
  );

  it.effect("a Berserk account sign-in writes titles with its DeepSeek flash model", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          gateway.setModels(["model-a", "DeepSeek-V4.1-Flash"]);
          yield* account.login({ ...input(), gateway: "berserk" });
        }),
      );
      assert.deepEqual(settings.textGenerationModelSelection, {
        instanceId: ProviderInstanceId.make("berserk-claude-1"),
        model: "DeepSeek-V4.1-Flash",
      });
      assert.deepEqual(settings.defaultModelSelection, {
        instanceId: ProviderInstanceId.make("berserk-claude-1"),
        model: "model-a",
      });
    }),
  );

  it.effect("keeps user-added models through refreshes and re-sign-in until removed", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({ usage: () => usageJson({ isValid: true, balance: 5 }) });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          const set = yield* account.setCustomModels({ groupId: 1, models: ["my-model"] });
          gateway.setModels(["model-b"]);
          yield* account.refreshModels;
          yield* account.login(input());
          const listed = (yield* account.status()).account?.groups.find(
            (group) => group.groupId === 1,
          );
          yield* account.setCustomModels({ groupId: 1, models: [] });
          return { set, listed };
        }),
      );
      assert.deepEqual(result.set.updated.map(String).sort(), ["noexp-claude-1", "noexp-n9-1"]);
      assert.deepEqual(result.listed?.models, ["model-b", "my-model"]);
      assert.deepEqual(result.listed?.customModels, ["my-model"]);
      const config = settings.providerInstances[ProviderInstanceId.make("noexp-n9-1")]?.config as
        | { readonly customModels?: unknown }
        | undefined;
      assert.deepEqual(config?.customModels, ["model-b"]);
    }),
  );
});

const BERSERK = "https://berserk.test";
const FLASH = "deepseek-v4.1-flash";
const N9_KEY_NAME = "N9 · DeepSeek";

/**
 * berserkserver as its Go handlers answer: no groups route (gin's plain-text 404), keys listed and
 * created without `group_id`, creation refused without an Idempotency-Key, register returns a session.
 */
const fakeBerserk = (options: {
  readonly userExists?: boolean;
  readonly emailVerify?: boolean;
  readonly captcha?: boolean;
  readonly existingKeys?: ReadonlyArray<{ key: string; name: string; status: string }>;
}) => {
  const recorded: Recorded[] = [];
  const keys = [...(options.existingKeys ?? [])];
  let userExists = options.userExists ?? false;
  let created = 0;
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
    const session = {
      access_token: JWT,
      refresh_token: REFRESH,
      token_type: "Bearer",
      user: { email: "new@x.com" },
    };
    switch (`${method} ${url.pathname}`) {
      case "GET /api/v1/settings/public":
        return json({
          registration_enabled: true,
          email_verify_enabled: options.emailVerify ?? false,
          invitation_code_enabled: false,
          turnstile_enabled: options.captcha ?? false,
          tencent_captcha_enabled: false,
        });
      case "POST /api/v1/auth/send-verify-code":
        return json({ message: "Verification code sent successfully", countdown: 60 });
      case "POST /api/v1/auth/register":
        if (userExists) return json({ code: 409, message: "email already exists" }, 409);
        if (options.emailVerify && body.verify_code !== "246810") {
          return json({ code: 400, message: "invalid verify code" }, 400);
        }
        userExists = true;
        return json(session);
      case "POST /api/v1/auth/login":
        return userExists && body.password === PASSWORD
          ? json(session)
          : json({ code: 401, message: "invalid email or password" }, 401);
      case "POST /api/v1/auth/logout":
        return json({ message: "ok" });
      case "GET /api/v1/keys":
        return json({
          items: keys.map((key) => ({ id: 1, user_id: 1, ...key })),
          total: keys.length,
        });
      case "POST /api/v1/keys": {
        if ("group_id" in body) return json({ code: 400, message: "unknown field group_id" }, 400);
        if (headers.get("idempotency-key") === null) {
          return json(
            {
              code: 400,
              message: "idempotency key is required",
              reason: "IDEMPOTENCY_KEY_REQUIRED",
            },
            400,
          );
        }
        created += 1;
        const key = { key: `sk-berserk-${created}`, name: body.name, status: "active" };
        keys.push(key);
        return json(key);
      }
      case "GET /v1/models":
        return new Response(
          JSON.stringify({ object: "list", data: [{ id: FLASH, object: "model" }] }),
          {
            status: 200,
          },
        );
      default:
        return new Response("404 page not found", { status: 404 });
    }
  };
  return { fetch, recorded, created: () => created, keys: () => keys };
};

const berserkTarget = { gateway: "berserk", origin: BERSERK } as const;
const berserkLogin = { ...berserkTarget, email: "new@x.com", password: Redacted.make(PASSWORD) };

describe("NoexpAccount against berserkserver", () => {
  it.effect("registers, then configures one implicit DeepSeek group with an auto-created key", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ emailVerify: true });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          const options = yield* account.registerOptions(berserkTarget);
          assert.deepEqual(options, {
            registrationEnabled: true,
            emailVerifyRequired: true,
            invitationCodeRequired: false,
            captchaRequired: false,
            registerUrl: `${BERSERK}/register`,
          });
          assert.deepEqual(
            yield* account.sendVerifyCode({ ...berserkTarget, email: "new@x.com" }),
            { countdownSeconds: 60 },
          );
          const wrong = yield* Effect.flip(
            account.register({ ...berserkLogin, verifyCode: "000000" }),
          );
          assert.equal(wrong._tag === "NoexpLoginError" && wrong.message, "invalid verify code");
          return yield* account.register({ ...berserkLogin, verifyCode: "246810" });
        }),
      );
      assert.equal(result._tag, "done");
      if (result._tag !== "done") return;
      assert.deepEqual(
        result.configured.map((group) => [group.groupId, group.groupName, group.models]),
        [[1, "DeepSeek", [FLASH]]],
      );
      assert.deepEqual(result.skipped, []);
      // Witness: the create path ran, without group_id and with an idempotency key.
      assert.equal(gateway.created(), 1);
      assert.deepEqual(
        gateway.keys().map((key) => key.name),
        [N9_KEY_NAME],
      );
      const keyList = gateway.recorded.find((request) => request.path.startsWith("/api/v1/keys?"));
      assert.notInclude(keyList?.path ?? "group_id", "group_id");
      const harness = settings.providerInstances[ProviderInstanceId.make("berserk-n9-1")];
      assert.include(JSON.stringify(harness), "sk-berserk-1");
      assert.include(JSON.stringify(harness), `${BERSERK}/v1`);
      assert.equal(settings.defaultModelSelection?.model, FLASH);
      const persisted = JSON.stringify(settings);
      for (const leaked of [PASSWORD, JWT, REFRESH]) assert.notInclude(persisted, leaked);
      for (const leaked of [PASSWORD, JWT, REFRESH, "sk-berserk-1"]) {
        assert.notInclude(JSON.stringify(result), leaked);
      }
      assert.isTrue(gateway.recorded.some((request) => request.path === "/api/v1/auth/logout"));
    }),
  );

  it.effect("a captcha-guarded sign-up is refused before anything reaches the gateway", () =>
    Effect.gen(function* () {
      const gateway = fakeBerserk({ captcha: true });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.flip(account.register(berserkLogin)),
      );
      assert.equal(result._tag === "NoexpLoginError" && result.reason, "register_unavailable");
      assert.isFalse(gateway.recorded.some((request) => request.path === "/api/v1/auth/register"));
      assert.isFalse(
        Object.keys(settings.providerInstances).some((id) => id.startsWith("berserk-")),
      );
    }),
  );

  it.effect("repeated sign-ins and sign-ups converge to exactly one active N9 key", () =>
    Effect.gen(function* () {
      // Sampled (seeded) rather than fc.assert: each case runs as an Effect under it.effect.
      const cases = fc.sample(
        fc.tuple(
          fc.array(fc.constantFrom("login", "register"), { minLength: 1, maxLength: 5 }),
          fc.boolean(),
          fc.constantFrom("none", "active", "inactive", "other-name"),
        ),
        { numRuns: 80, seed: 20261219 },
      );
      let runsThatCreated = 0;
      for (const [operations, userExists, existing] of cases) {
        const gateway = fakeBerserk({
          userExists,
          existingKeys:
            existing === "none"
              ? []
              : [
                  {
                    key: "sk-existing",
                    name: existing === "other-name" ? "my laptop" : N9_KEY_NAME,
                    status: existing === "inactive" ? "inactive" : "active",
                  },
                ],
        });
        const { result: outcomes } = yield* run(gateway, (account) =>
          Effect.forEach(operations, (operation) =>
            (operation === "login"
              ? account.login(berserkLogin)
              : account.register(berserkLogin)
            ).pipe(Effect.option),
          ),
        );
        const anySucceeded = outcomes.some((outcome) => outcome._tag === "Some");
        const active = gateway
          .keys()
          .filter((key) => key.name === N9_KEY_NAME && key.status === "active");
        assert.equal(active.length, anySucceeded || existing === "active" ? 1 : 0);
        assert.isAtMost(gateway.created(), 1);
        if (existing === "active") assert.equal(gateway.created(), 0);
        if (gateway.created() > 0) runsThatCreated += 1;
      }
      // Non-vacuous: some runs had to create the key rather than only reuse one.
      assert.isAbove(runsThatCreated, 0);
    }),
  );
});
