// 职责：守住 BerserkAPI 账号：实例映射与合并的全称性质，以及对假 v2 网关的注册/登录/2FA/退出/余额全流程。
// 边界：不触网络；注入 fetch、测试设置层与临时 CA 路径。
// 不变量：三实例 id 固定（Harness/Codex 走 `/v1`，Claude Code 走 `/anthropic`）、合并幂等且托管变量恒等于最新登录写出的那组；
// 人机验证与证书不受信各有专属原因；密码与 JWT 永不落盘；结果里没有 Key。
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type BerserkLoginInput,
  isBerserkInstanceId,
  normalizeBerserkGatewayOrigin,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
} from "@n9tools/contracts";
import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import * as ServerSettings from "../serverSettings.ts";
import * as BerserkAccount from "./BerserkAccount.ts";
import {
  BERSERK_INSTANCE_IDS,
  BERSERK_MANAGED_ENVIRONMENT_NAMES,
  buildBerserkInstances,
  mergeBerserkInstance,
  shanghaiToday,
} from "./berserkInstances.ts";

const ORIGIN = "https://berserk.test";
const PASSWORD = "hunter2-password";
const JWT = "jwt-access-token-value";
const REFRESH = "jwt-refresh-token-value";
const MODEL = "deepseek-v4.1-flash";

const modelsArb = fc.uniqueArray(
  fc.record(
    {
      id: fc.stringMatching(/^[a-z][a-z0-9.-]{0,15}$/u),
      contextWindow: fc.integer({ min: 0, max: 1_000_000 }),
    },
    { requiredKeys: ["id"] },
  ),
  { selector: (model) => model.id, minLength: 1, maxLength: 4 },
);
const accessArb = fc.record({
  origin: fc.constantFrom(ORIGIN, "https://203.0.113.7", "https://gw.example:8443"),
  apiKey: fc.stringMatching(/^sk-[a-z0-9]{8,16}$/u),
  models: modelsArb,
  caFilePath: fc.option(fc.constant("/state/berserk-gateway-ca.pem"), { nil: undefined }),
});

const envOf = (instance: ProviderInstanceConfig) =>
  new Map((instance.environment ?? []).map((variable) => [variable.name, variable.value]));

describe("buildBerserkInstances", () => {
  it("writes three fixed instances whose only secret is the N9 key and whose URLs follow the origin", () => {
    fc.assert(
      fc.property(accessArb, (access) => {
        const plan = buildBerserkInstances(access);
        // N9 Harness stays first (clients select it after sign-in) and only the Claude Code instance
        // talks to `<origin>/anthropic`; the other two use `/v1`.
        assert.deepEqual(
          plan.map(([id]) => id),
          [BERSERK_INSTANCE_IDS.n9, BERSERK_INSTANCE_IDS.codex, BERSERK_INSTANCE_IDS.claude],
        );
        assert.deepEqual(buildBerserkInstances(access), plan);
        const [[, n9], [, codex], [, claude]] = plan as [
          [ProviderInstanceId, ProviderInstanceConfig],
          [ProviderInstanceId, ProviderInstanceConfig],
          [ProviderInstanceId, ProviderInstanceConfig],
        ];
        for (const instance of [n9, codex]) {
          assert.notInclude(JSON.stringify(instance).toLowerCase(), "anthropic");
        }
        assert.equal(claude.driver, ProviderDriverKind.make("claudeAgent"));
        assert.equal(envOf(claude).get("ANTHROPIC_BASE_URL"), `${access.origin}/anthropic`);
        assert.equal(envOf(claude).get("ANTHROPIC_AUTH_TOKEN"), access.apiKey);
        assert.equal(envOf(claude).get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"), "1");
        assert.deepEqual(
          (claude.environment ?? []).filter((variable) => variable.sensitive).map((v) => v.name),
          ["ANTHROPIC_AUTH_TOKEN"],
        );
        assert.deepEqual(
          (claude.config as { customModels: unknown }).customModels,
          (n9.config as { customModels: unknown }).customModels,
        );
        assert.equal(envOf(codex).get("OPENAI_BASE_URL"), `${access.origin}/v1`);
        assert.deepEqual(
          { ...(n9.config as object) },
          {
            binaryPath: "pi",
            protocol: "openai-chat",
            baseUrl: `${access.origin}/v1`,
            apiKey: access.apiKey,
            customModels: (n9.config as { customModels: unknown }).customModels,
          },
        );
        for (const [, instance] of plan) {
          const secrets = (instance.environment ?? []).filter((variable) => variable.sensitive);
          for (const variable of secrets) assert.equal(variable.value, access.apiKey);
          // CA trust travels only as a file path, and only when a CA was given.
          const ca = [...envOf(instance)].filter(([name]) => name.includes("CA_CERT"));
          assert.equal(ca.length, access.caFilePath === undefined ? 0 : 1);
          for (const [, value] of ca) assert.equal(value, access.caFilePath);
          const merged = mergeBerserkInstance(undefined, instance);
          assert.deepEqual(mergeBerserkInstance(merged, instance), merged);
        }
        assert.deepEqual(buildBerserkInstances({ ...access, models: [] }), []);
      }),
      { numRuns: 200 },
    );
  });
});

const variableArb: fc.Arbitrary<ProviderInstanceEnvironmentVariable> = fc.record({
  name: fc.constantFrom(...BERSERK_MANAGED_ENVIRONMENT_NAMES, "HTTPS_PROXY", "MY_FLAG"),
  value: fc.string({ maxLength: 8 }),
  sensitive: fc.boolean(),
});

describe("mergeBerserkInstance", () => {
  // Regression: a re-login that drops the CA used to keep the stale NODE_EXTRA_CA_CERTS on N9 Harness.
  it("leaves exactly the latest login's managed variables and keeps the user's own", () => {
    fc.assert(
      fc.property(
        accessArb,
        fc.array(variableArb, { maxLength: 6 }),
        fc.string({ maxLength: 6 }),
        (access, existingEnvironment, displayName) => {
          for (const [, next] of buildBerserkInstances(access)) {
            const existing: ProviderInstanceConfig = {
              ...next,
              enabled: false,
              ...(displayName === "" ? {} : { displayName }),
              environment: existingEnvironment,
            };
            const merged = mergeBerserkInstance(existing, next);
            const managed = (variables: ReadonlyArray<ProviderInstanceEnvironmentVariable>) =>
              variables.filter((variable) => BERSERK_MANAGED_ENVIRONMENT_NAMES.has(variable.name));
            assert.deepEqual(managed(merged.environment ?? []), managed(next.environment ?? []));
            assert.deepEqual(
              (merged.environment ?? []).filter(
                (variable) => !BERSERK_MANAGED_ENVIRONMENT_NAMES.has(variable.name),
              ),
              existingEnvironment.filter(
                (variable) => !BERSERK_MANAGED_ENVIRONMENT_NAMES.has(variable.name),
              ),
            );
            assert.isTrue(merged.enabled);
            assert.equal(merged.displayName, displayName === "" ? next.displayName : displayName);
            assert.deepEqual(mergeBerserkInstance(merged, next), merged);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("normalizeBerserkGatewayOrigin", () => {
  it("accepts only bare https origins (http only on loopback) and is idempotent", () => {
    fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), (raw) => {
        const origin = normalizeBerserkGatewayOrigin(raw);
        if (origin === undefined) return;
        assert.equal(normalizeBerserkGatewayOrigin(origin), origin);
        const url = new URL(origin);
        assert.equal(url.origin, origin);
        assert.isTrue(url.protocol === "https:" || url.hostname === "localhost");
        assert.equal(url.search + url.hash + url.username, "");
      }),
      { numRuns: 300 },
    );
    assert.equal(normalizeBerserkGatewayOrigin("https://203.0.113.7/"), "https://203.0.113.7");
    assert.isUndefined(normalizeBerserkGatewayOrigin("http://203.0.113.7"));
    assert.isUndefined(normalizeBerserkGatewayOrigin("https://gw.example/v1"));
    assert.isUndefined(normalizeBerserkGatewayOrigin("https://u:p@gw.example"));
  });
});

const SHANGHAI_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

describe("shanghaiToday", () => {
  it("rolls the day and month over at 16:00 UTC", () => {
    fc.assert(
      // From 1992 on: China observed daylight saving in 1986–1991, and only "now" is ever asked.
      fc.property(fc.integer({ min: 694_224_000_000, max: 4_102_444_800_000 }), (nowMs) => {
        const today = shanghaiToday(DateTime.makeUnsafe(nowMs));
        // Independent oracle: the platform's own Asia/Shanghai calendar.
        const [year, month, day] = SHANGHAI_DATE.format(nowMs).split("-");
        assert.deepEqual(today, { month: `${year}-${month}`, day: Number(day) });
      }),
    );
    assert.deepEqual(shanghaiToday(DateTime.makeUnsafe("2026-12-31T16:00:00Z")), {
      month: "2027-01",
      day: 1,
    });
  });
});

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly search: string;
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
  readonly existingKeys?: ReadonlyArray<{ key: string; name: string; status?: string }>;
  readonly models?: ReadonlyArray<string>;
  readonly balance?: number;
  readonly usageStatus?: number;
  /** 登录接口在校验密码前的拒绝（人机验证、账号停用等），格式同 v2 的错误信封。 */
  readonly loginFailure?: {
    readonly status: number;
    readonly reason: string;
    readonly message: string;
  };
  /** 发码接口的同类拒绝（v2 在启用人机验证时于发码、登录都校验凭证）。 */
  readonly sendCodeFailure?: {
    readonly status: number;
    readonly reason: string;
    readonly message: string;
  };
}) => {
  const recorded: Recorded[] = [];
  const keys = [...(options.existingKeys ?? [])];
  const registered = new Map<string, string>();
  let created = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const method = init?.method ?? "GET";
    recorded.push({
      method,
      path: url.pathname,
      search: url.search,
      body,
      authorization: headers.get("authorization"),
    });
    const tokens = { access_token: JWT, refresh_token: REFRESH, user: { email: "u@x.com" } };
    switch (`${method} ${url.pathname}`) {
      case "POST /api/v1/auth/send-verify-code":
        if (options.sendCodeFailure !== undefined) {
          const { status, reason, message } = options.sendCodeFailure;
          return json({ code: status, message, reason }, status);
        }
        return json({ message: "Verification code sent successfully", countdown: 60 });
      case "POST /api/v1/auth/register":
        if (body.verify_code !== "246810") {
          return json({ code: 400, message: "invalid verification code" }, 400);
        }
        registered.set(body.email, body.password);
        return json(tokens);
      case "POST /api/v1/auth/login":
        if (options.loginFailure !== undefined) {
          const { status, reason, message } = options.loginFailure;
          return json({ code: status, message, reason }, status);
        }
        if (body.password !== PASSWORD) {
          return json({ code: 401, message: "invalid email or password" }, 401);
        }
        return options.totp
          ? json({ requires_2fa: true, temp_token: "temp-1", user_email_masked: "u***@x.com" })
          : json(tokens);
      case "POST /api/v1/auth/login/2fa":
        return body.totp_code === "123456" && body.temp_token === "temp-1"
          ? json(tokens)
          : body.temp_token === "temp-1"
            ? json({ code: 400, message: "invalid totp code", reason: "TOTP_INVALID_CODE" }, 400)
            : json({ code: 400, message: "Invalid or expired 2FA session" }, 400);
      case "POST /api/v1/auth/logout":
        return json({ message: "ok" });
      case "GET /api/v1/keys":
        if (headers.get("authorization") !== `Bearer ${JWT}`) return json({ code: 401 }, 401);
        return json({
          items: keys
            .filter((key) => key.name.includes(url.searchParams.get("search") ?? ""))
            .map((key) => ({ status: "active", ...key })),
          total: keys.length,
        });
      case "POST /api/v1/keys": {
        created += 1;
        const key = { key: `sk-created-${created}`, name: body.name };
        keys.unshift(key);
        return json(key);
      }
      case "GET /v1/models":
        // v2 bills /v1/models like inference: a key whose wallet is at or below zero gets 403.
        if ((options.balance ?? 50) <= 0) {
          return new Response(
            JSON.stringify({
              code: "INSUFFICIENT_BALANCE",
              message: "Insufficient account balance",
            }),
            { status: 403 },
          );
        }
        return new Response(
          JSON.stringify({
            object: "list",
            data: (options.models ?? [MODEL]).map((id) => ({ id, object: "model" })),
          }),
          { status: 200 },
        );
      case "GET /v1/usage":
        if (options.usageStatus !== undefined) {
          return new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
            status: options.usageStatus,
          });
        }
        return new Response(
          JSON.stringify({
            mode: "unrestricted",
            isValid: true,
            planName: "钱包余额",
            remaining: options.balance ?? 50,
            unit: "CNY",
            balance: options.balance ?? 50,
            daily_usage: [
              { date: "1969-12-31", actual_cost: 9 },
              { date: "1970-01-01", actual_cost: 0.5 },
              { date: "1970-01-01", actual_cost: 0.25 },
            ],
          }),
          { status: 200 },
        );
      default:
        return json({ code: 404, message: "not found" }, 404);
    }
  };
  return { fetch, recorded, created: () => created, registered };
};

const resolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

const tempCaPath = Effect.gen(function* () {
  const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "berserk-ca-",
  });
  return `${dir}/berserk-gateway-ca.pem`;
});

const run = <A, E>(
  gateway: ReturnType<typeof fakeGateway>,
  use: (
    account: BerserkAccount.BerserkAccount["Service"],
    caFilePath: string,
  ) => Effect.Effect<A, E, ServerSettings.ServerSettingsService | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const caFilePath = yield* tempCaPath;
    const account = yield* BerserkAccount.make({
      caFilePath,
      defaultOrigin: ORIGIN,
      fetch: gateway.fetch,
    });
    const result = yield* use(account, caFilePath);
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    return { result, settings };
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.orDie(Layer.mergeAll(ServerSettings.layerTest(), resolverLayer, NodeServices.layer)),
    ),
  );

const input = (overrides: Partial<BerserkLoginInput> = {}): BerserkLoginInput => ({
  email: "u@x.com",
  password: Redacted.make(PASSWORD),
  ...overrides,
});

const berserkIds = (instances: Readonly<Record<string, unknown>>) =>
  Object.keys(instances).filter((id) => isBerserkInstanceId(id));

// Throwaway self-signed test root (no private key kept); only its parseability matters here.
const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIBYTCCAQigAwIBAgIUMfxC8Nzdsl8x9zBCqGtx0dShVPkwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMbjktdGVzdC1yb290MB4XDTI2MTIxNzIwMDU1MloXDTM2MTIx
NDIwMDU1MlowFzEVMBMGA1UEAwwMbjktdGVzdC1yb290MFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEtalIn+to/2KffU4zK2r1x/AVdZcqWwoL/+2ajoL61Bg8nu+v
OyGcqLzsd2BPyUnguLEMpy7TcUztZczTF4pU6KMyMDAwHQYDVR0OBBYEFMG3Jg7w
PCrWEjFfcqJfkcon3SKLMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAw
RAIgKZODBPsP2hWsEXjf7C+Q6QDFwNjqlPitfIR2nqZysDYCIHMhmtHZBtWE+VST
ih29hE2TWhs42o+lNw5l3obFlcdA
-----END CERTIFICATE-----`;

describe("BerserkAccount", () => {
  it.effect("signs in, reuses the active N9 key and writes the three instances", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({
        existingKeys: [
          { key: "sk-disabled", name: "N9", status: "inactive" },
          { key: "sk-other", name: "N9 backup" },
          { key: "sk-reused", name: "N9" },
        ],
      });
      const { result, settings } = yield* run(gateway, (account) => account.login(input()));
      assert.deepEqual(result, {
        _tag: "done",
        email: "u@x.com",
        gatewayOrigin: ORIGIN,
        models: [MODEL],
        instances: [
          { instanceId: BERSERK_INSTANCE_IDS.n9, driver: ProviderDriverKind.make("n9") },
          { instanceId: BERSERK_INSTANCE_IDS.codex, driver: ProviderDriverKind.make("codex") },
          {
            instanceId: BERSERK_INSTANCE_IDS.claude,
            driver: ProviderDriverKind.make("claudeAgent"),
          },
        ],
      });
      assert.equal(gateway.created(), 0);
      assert.include(JSON.stringify(settings.providerInstances), "sk-reused");
      assert.isTrue(settings.providerInstances[BERSERK_INSTANCE_IDS.n9]?.enabled);
      const logout = gateway.recorded.find((request) => request.path === "/api/v1/auth/logout");
      assert.equal(logout?.authorization, `Bearer ${JWT}`);
      assert.deepEqual(logout?.body, { refresh_token: REFRESH });
      const persisted = JSON.stringify(settings);
      for (const leaked of [PASSWORD, JWT, REFRESH]) assert.notInclude(persisted, leaked);
      assert.notInclude(JSON.stringify(result), "sk-");
    }),
  );

  it.effect("creates the N9 key when none is active", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({
        existingKeys: [{ key: "sk-x", name: "N9", status: "inactive" }],
      });
      const { settings } = yield* run(gateway, (account) => account.login(input()));
      assert.equal(gateway.created(), 1);
      const create = gateway.recorded.find(
        (request) => request.method === "POST" && request.path === "/api/v1/keys",
      );
      assert.deepEqual(create?.body, { name: "N9" });
      assert.include(JSON.stringify(settings.providerInstances), "sk-created-1");
    }),
  );

  it.effect(
    "asks for a 2FA code, keeps the step on a wrong code and finishes with the right one",
    () =>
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
            assert.equal(wrong._tag === "BerserkAccountError" && wrong.reason, "invalid_totp");
            const expired = yield* Effect.flip(
              account.login(input({ tempToken: "temp-gone", totpCode: "123456" })),
            );
            assert.equal(expired._tag === "BerserkAccountError" && expired.reason, "gateway_error");
            return yield* account.login(input({ tempToken: "temp-1", totpCode: "123456" }));
          }),
        );
        assert.equal(result._tag, "done");
        assert.equal(berserkIds(settings.providerInstances).length, 3);
      }),
  );

  it.effect("rejects a wrong password without writing anything", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.flip(account.login(input({ password: Redacted.make("wrong") }))),
      );
      assert.equal(result._tag === "BerserkAccountError" && result.reason, "invalid_credentials");
      assert.equal(result.message, "invalid email or password");
      assert.deepEqual(berserkIds(settings.providerInstances), []);
    }),
  );

  it.effect("registers with an emailed code, then configures like a sign-in", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* account.sendCode({ email: "new@x.com" }), { countdown: 60 });
          const register = { email: "new@x.com", password: Redacted.make(PASSWORD) };
          const wrong = yield* Effect.flip(account.register({ ...register, verifyCode: "000000" }));
          assert.equal(wrong._tag === "BerserkAccountError" && wrong.reason, "rejected");
          assert.equal(wrong.message, "invalid verification code");
          return yield* account.register({ ...register, verifyCode: "246810" });
        }),
      );
      assert.equal(result._tag, "done");
      assert.equal(gateway.registered.get("new@x.com"), PASSWORD);
      assert.deepEqual(
        gateway.recorded.findLast((request) => request.path === "/api/v1/auth/register")?.body,
        { email: "new@x.com", password: PASSWORD, verify_code: "246810" },
      );
      assert.equal(berserkIds(settings.providerInstances).length, 3);
      assert.notInclude(JSON.stringify(settings), PASSWORD);
    }),
  );

  it.effect.prop(
    "a new account with no balance still finishes sign-up and sees its balance and top-up link",
    {
      balance: Schema.Finite.check(Schema.isBetween({ minimum: -1_000, maximum: 0 })),
      viaRegister: Schema.Boolean,
    },
    ({ balance, viaRegister }) =>
      Effect.gen(function* () {
        const gateway = fakeGateway({ balance });
        const { result } = yield* run(gateway, (account) =>
          Effect.gen(function* () {
            const done = viaRegister
              ? yield* account.register({
                  email: "new@x.com",
                  password: Redacted.make(PASSWORD),
                  verifyCode: "246810",
                })
              : yield* account.login(input());
            return { done, status: yield* account.status };
          }),
        );
        assert.equal(result.done._tag, "done");
        if (result.done._tag !== "done") return;
        assert.deepEqual(result.done.models, [MODEL]);
        assert.equal(result.done.instances.length, 3);
        const status = result.status.account;
        assert.isNotNull(status);
        assert.equal(status?.balance, balance);
        assert.isTrue(status?.lowBalance);
        assert.equal(status?.topUpUrl, `${ORIGIN}/purchase`);
      }),
    { arbitrary: { runs: 20 } },
  );

  it.effect.prop(
    "a sign-in or send-code refusal is classified, and only a captcha says N9 can't pass it",
    {
      status: Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 599 })),
      reason: Schema.Literals([
        "TURNSTILE_VERIFICATION_FAILED",
        "TENCENT_CAPTCHA_VERIFICATION_FAILED",
        "ALIYUN_CAPTCHA_VERIFICATION_FAILED",
        "TURNSTILE_NOT_CONFIGURED",
        "USER_NOT_ACTIVE",
        "VALIDATION_ERROR",
        "INVALID_CREDENTIALS",
      ]),
      message: Schema.Literals(["turnstile verification failed", "user is not active", "bad"]),
      sendCode: Schema.Boolean,
    },
    ({ sendCode, ...failure }) =>
      Effect.gen(function* () {
        // Regression: with a captcha on, v2 refuses every N9 sign-in and send-code (N9 sends no
        // captcha token), and the card showed only "turnstile verification failed".
        const gateway = fakeGateway(
          sendCode ? { sendCodeFailure: failure } : { loginFailure: failure },
        );
        const { result, settings } = yield* run(gateway, (account) =>
          Effect.flip(
            sendCode
              ? Effect.asVoid(account.sendCode({ email: "u@x.com" }))
              : Effect.asVoid(account.login(input())),
          ),
        );
        assert.equal(result._tag, "BerserkAccountError");
        if (result._tag !== "BerserkAccountError") return;
        const { status, reason } = failure;
        const userSide = status < 500 && status !== 429;
        const captcha = userSide && reason.endsWith("_VERIFICATION_FAILED");
        assert.equal(
          result.reason,
          !userSide
            ? "gateway_error"
            : captcha
              ? "captcha_required"
              : status === 401 && !sendCode
                ? "invalid_credentials"
                : "rejected",
        );
        if (captcha) {
          assert.include(result.message, "captcha");
          assert.notEqual(result.message, failure.message);
        } else {
          assert.equal(result.message, failure.message);
        }
        assert.deepEqual(berserkIds(settings.providerInstances), []);
      }),
    { arbitrary: { runs: 80 } },
  );

  it.effect.prop(
    "an untrusted gateway certificate is reported as such, at any depth of the fetch error",
    {
      code: Schema.Literals([
        "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
        "UNABLE_TO_GET_ISSUER_CERT",
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "SELF_SIGNED_CERT_IN_CHAIN",
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "CERT_HAS_EXPIRED",
        "ERR_TLS_CERT_ALTNAME_INVALID",
        "ECONNREFUSED",
        "ENOTFOUND",
        "UND_ERR_CONNECT_TIMEOUT",
      ]),
      depth: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
      step: Schema.Literals(["sendCode", "login", "register"]),
    },
    ({ code, depth, step }) =>
      Effect.gen(function* () {
        // undici rejects with TypeError("fetch failed") whose cause carries the TLS error code.
        let cause: Error = Object.assign(new Error(`tls failure ${code}`), { code });
        for (let level = 0; level < depth; level += 1) {
          cause = new Error("wrapped", { cause });
        }
        const failing = new TypeError("fetch failed", { cause });
        const gateway = {
          ...fakeGateway({}),
          fetch: (() => Promise.reject(failing)) as typeof globalThis.fetch,
        };
        const { result, settings } = yield* run(gateway, (account) =>
          Effect.flip(
            step === "sendCode"
              ? Effect.asVoid(account.sendCode({ email: "u@x.com" }))
              : step === "login"
                ? Effect.asVoid(account.login(input()))
                : Effect.asVoid(
                    account.register({
                      email: "u@x.com",
                      password: Redacted.make(PASSWORD),
                      verifyCode: "246810",
                    }),
                  ),
          ),
        );
        assert.equal(result._tag, "BerserkAccountError");
        if (result._tag !== "BerserkAccountError") return;
        const certificate = code.includes("CERT") || code.includes("SIGNATURE");
        assert.equal(result.reason, certificate ? "untrusted_certificate" : "network_error");
        if (certificate) assert.include(result.message, "CA certificate");
        assert.deepEqual(berserkIds(settings.providerInstances), []);
      }),
    { arbitrary: { runs: 60 } },
  );

  it.effect.prop(
    "status always names the gateway a sign-in without an address goes to",
    {
      origins: Schema.Array(
        Schema.UndefinedOr(Schema.Literals(["https://a.test", "https://b.test", ORIGIN])),
      ).check(Schema.isMaxLength(4)),
      signOut: Schema.Boolean,
    },
    ({ origins, signOut }) =>
      Effect.gen(function* () {
        const gateway = fakeGateway({});
        const { result } = yield* run(gateway, (account) =>
          Effect.gen(function* () {
            let expected = ORIGIN;
            for (const gatewayOrigin of origins) {
              const done = yield* account.login(
                input(gatewayOrigin === undefined ? {} : { gatewayOrigin }),
              );
              if (done._tag === "done") expected = done.gatewayOrigin;
            }
            if (signOut) yield* account.logout;
            const status = yield* account.status;
            // The origin shown must be the one an address-less sign-in really uses.
            const next = yield* account.login(input());
            return { expected, status, next };
          }),
        );
        assert.equal(result.status.gatewayOrigin, result.expected);
        assert.equal(result.next._tag === "done" && result.next.gatewayOrigin, result.expected);
        if (result.status.account !== null) {
          assert.equal(result.status.account.gatewayOrigin, result.status.gatewayOrigin);
        }
        assert.equal(result.status.account === null, signOut || origins.length === 0);
      }),
    { arbitrary: { runs: 30 } },
  );

  it.effect("fails with no_models and writes nothing when the gateway lists no models", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({ models: [] });
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.flip(account.login(input())),
      );
      assert.equal(result._tag === "BerserkAccountError" && result.reason, "no_models");
      assert.deepEqual(berserkIds(settings.providerInstances), []);
    }),
  );

  it.effect("saves a given CA, keeps it on a plain re-sign-in and clears it on request", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { result, settings } = yield* run(gateway, (account, caFilePath) =>
        Effect.gen(function* () {
          const invalid = yield* Effect.flip(
            account.login(input({ caCertificate: "-----BEGIN CERTIFICATE-----\nnope" })),
          );
          assert.equal(invalid._tag === "BerserkAccountError" && invalid.reason, "rejected");
          yield* account.login(input({ caCertificate: TEST_CA }));
          const fs = yield* FileSystem.FileSystem;
          const saved = yield* fs.readFileString(caFilePath);
          assert.equal(saved.trim(), TEST_CA);
          const service = yield* ServerSettings.ServerSettingsService;
          const withCa = (yield* service.getSettings).providerInstances;
          assert.equal(
            envOf(withCa[BERSERK_INSTANCE_IDS.n9]!).get("NODE_EXTRA_CA_CERTS"),
            caFilePath,
          );
          assert.equal(
            envOf(withCa[BERSERK_INSTANCE_IDS.codex]!).get("CODEX_CA_CERTIFICATE"),
            caFilePath,
          );
          assert.equal(
            envOf(withCa[BERSERK_INSTANCE_IDS.claude]!).get("NODE_EXTRA_CA_CERTS"),
            caFilePath,
          );
          yield* account.login(input());
          assert.isTrue(yield* fs.exists(caFilePath));
          const kept = (yield* service.getSettings).providerInstances;
          assert.equal(
            envOf(kept[BERSERK_INSTANCE_IDS.n9]!).get("NODE_EXTRA_CA_CERTS"),
            caFilePath,
          );
          yield* account.login(input({ caCertificate: "" }));
          assert.isFalse(yield* fs.exists(caFilePath));
          // Another gateway never inherits the saved CA, and later sign-ins stay on it.
          yield* account.login(input({ caCertificate: TEST_CA }));
          yield* account.login(input({ gatewayOrigin: "https://other.test" }));
          yield* account.login(input());
          const moved = (yield* service.getSettings).providerInstances[BERSERK_INSTANCE_IDS.n9];
          assert.equal(
            (moved?.config as { baseUrl?: string } | undefined)?.baseUrl,
            "https://other.test/v1",
          );
          const exists = yield* fs.exists(caFilePath);
          return { exists, caFilePath };
        }),
      );
      assert.isFalse(result.exists);
      assert.notInclude(JSON.stringify(settings.providerInstances), result.caFilePath);
    }),
  );

  it.effect("rejects a gateway address with a path or a metadata host before any request", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { result } = yield* run(gateway, (account) =>
        Effect.all([
          Effect.flip(account.login(input({ gatewayOrigin: "https://gw.example/v1" }))),
          Effect.flip(
            account.sendCode({ email: "u@x.com", gatewayOrigin: "https://169.254.169.254" }),
          ),
        ]),
      );
      for (const error of result) {
        assert.equal(error._tag === "BerserkAccountError" && error.reason, "rejected");
      }
      assert.deepEqual(gateway.recorded, []);
    }),
  );

  it.effect("signing in twice updates the same instances; signing out only turns them off", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({});
      const { result, settings } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          yield* account.login(input());
          const signedOut = yield* account.logout;
          return { signedOut, status: yield* account.status };
        }),
      );
      const ids = berserkIds(settings.providerInstances);
      assert.equal(ids.length, 3);
      assert.equal(gateway.created(), 1);
      assert.deepEqual([...result.signedOut.disabled].sort(), [...ids].sort());
      for (const id of ids) {
        assert.isFalse(settings.providerInstances[ProviderInstanceId.make(id)]?.enabled);
      }
      assert.isNull(result.status.account);
      assert.isFalse(gateway.recorded.some((request) => request.method === "DELETE"));
    }),
  );
});

describe("BerserkAccount.status", () => {
  it.effect("reads the CNY balance and month spend with the N9 key and caches for a minute", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({ balance: 3.5 });
      const { result } = yield* run(gateway, (account) =>
        Effect.gen(function* () {
          yield* account.login(input());
          const first = yield* account.status;
          assert.deepEqual(yield* account.status, first);
          const usageCalls = () =>
            gateway.recorded.filter((request) => request.path === "/v1/usage");
          assert.equal(usageCalls().length, 1);
          yield* TestClock.adjust("61 seconds");
          yield* account.status;
          assert.equal(usageCalls().length, 2);
          assert.isTrue(
            usageCalls().every((request) => request.authorization === "Bearer sk-created-1"),
          );
          assert.include(usageCalls()[0]?.search ?? "", "timezone=Asia%2FShanghai");
          return first;
        }),
      );
      const account = result.account;
      assert.isNotNull(account);
      if (account === null) return;
      assert.equal(account.gatewayOrigin, ORIGIN);
      assert.equal(account.topUpUrl, `${ORIGIN}/purchase`);
      assert.equal(account.balance, 3.5);
      assert.isTrue(account.lowBalance);
      assert.equal(account.monthSpend, 0.75);
      assert.equal(account.keyState, "active");
      assert.notInclude(JSON.stringify(result), "sk-");
    }),
  );

  it.effect("marks a rejected key invalid", () =>
    Effect.gen(function* () {
      const gateway = fakeGateway({ usageStatus: 401 });
      const { result } = yield* run(gateway, (account) =>
        account.login(input()).pipe(Effect.andThen(account.status)),
      );
      assert.equal(result.account?.keyState, "invalid");
      assert.isNull(result.account?.balance);
      assert.isFalse(result.account?.lowBalance);
    }),
  );
});
