// 职责：守住 NOEXP 一键登录：分组到实例映射的全称性质，以及对假网关的完整登录/退出流程。
// 边界：不触网络；注入 fetch 与测试设置层。
// 不变量：实例 id 稳定唯一、合并幂等、只有 anthropic/openai 映射到 CLI 驱动；密码与 JWT 永不落盘。
import { assert, describe, it } from "@effect/vitest";
import {
  type NoexpLoginInput,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t4tools/contracts";
import * as SecretResolver from "@t4tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as fc from "fast-check";

import * as ServerSettings from "../serverSettings.ts";
import * as NoexpAccount from "./NoexpAccount.ts";
import {
  buildNoexpInstances,
  mergeNoexpInstance,
  type NoexpGroupAccess,
  noexpInstancesToDisable,
} from "./noexpInstances.ts";

const ORIGIN = "https://noexp.test";
const PASSWORD = "hunter2-password";
const JWT = "jwt-access-token-value";
const REFRESH = "jwt-refresh-token-value";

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
          const plan = buildNoexpInstances(ORIGIN, groups);
          const ids = plan.instances.map(([id]) => id);
          assert.equal(new Set(ids).size, ids.length);
          assert.deepEqual(buildNoexpInstances(ORIGIN, groups), plan);

          const keyByGroup = new Map(groups.map((group) => [group.groupId, group.apiKey]));
          for (const configured of plan.configured) {
            const cli = configured.instances.filter((instance) => instance.driver !== "t4");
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
                new RegExp(`^noexp-(claude|codex|t4)-${configured.groupId}$`),
              );
            }
          }
          for (const [id, instance] of plan.instances) {
            const groupId = Number(id.split("-").at(-1));
            const secrets = [
              ...(instance.environment ?? []).filter((variable) => variable.sensitive),
              ...(instance.driver === "t4"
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
    const [[id, fresh]] = buildNoexpInstances(ORIGIN, [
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
    assert.deepEqual(noexpInstancesToDisable({ [id]: merged, codex: { driver: fresh.driver } }), [
      id,
    ]);
  });
});

interface Recorded {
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
}) => {
  const recorded: Recorded[] = [];
  const keys = [...(options.existingKeys ?? [])];
  let created = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const method = init?.method ?? "GET";
    recorded.push({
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
      return new Response(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }), {
        status: 200,
      });
    }
    return json({ code: 404, message: "not found" }, 404);
  };
  return { fetch, recorded, created: () => created };
};

const resolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

const run = <A, E>(
  gateway: ReturnType<typeof fakeGateway>,
  use: (account: NoexpAccount.NoexpAccount["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const account = yield* NoexpAccount.make({ origin: ORIGIN, fetch: gateway.fetch });
    const result = yield* use(account);
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    return { result, settings };
  }).pipe(Effect.provide(Layer.orDie(Layer.merge(ServerSettings.layerTest(), resolverLayer))));

const input = (overrides: Partial<NoexpLoginInput> = {}): NoexpLoginInput => ({
  email: "u@x.com",
  password: Redacted.make(PASSWORD),
  ...overrides,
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
          ["noexp-claude-1", "noexp-t4-1"],
          ["noexp-codex-2", "noexp-t4-2"],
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

  it.effect("logging in twice updates the same instances; logging out turns them off", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          yield* account.login(input());
          return yield* account.logout;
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
});
