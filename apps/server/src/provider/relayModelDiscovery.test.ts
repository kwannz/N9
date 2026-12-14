// 职责：守住中转站模型发现的安全与解析边界：URL 归一化、origin 锁死、密钥脱敏、异构响应。
// 边界：不触网络；注入 fetch 与设置层，所有断言都在本地完成。
// 不变量：origin 不一致时零 fetch；错误 message 永不出现密钥原文；归一化幂等；结果有序去重。

import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceEnvironment,
  type SecretReference,
  SecretProviderId,
} from "@t4tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import * as SecretResolver from "@t4tools/secret-provider-core/server/SecretResolver";
import * as ServerSettingsService from "../serverSettings.ts";
import {
  ANTHROPIC_VERSION,
  RELAY_MODEL_DISCOVERY_TIMEOUT_MS,
  type DiscoverProviderModelsOptions,
  discoverProviderModels,
  parseDiscoveredRelayModels,
  redactRelayCredentials,
  relayDiscoveryRequestHeaders,
  relayInstanceCredentialSource,
  resolveRelayModelsEndpoint,
} from "./relayModelDiscovery.ts";

interface RecordedRequest {
  readonly url: string;
  readonly init: RequestInit;
}

type FetchHandler = (request: RecordedRequest) => Response | Promise<Response>;

function makeFetch(handler: FetchHandler, recorded: Array<RecordedRequest> = []): typeof fetch {
  return (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const request = { url, init: init ?? {} };
    recorded.push(request);
    return Promise.resolve(handler(request));
  };
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const requestsHeaders = (request: RecordedRequest): Record<string, string> =>
  request.init.headers as Record<string, string>;

const secretReference: SecretReference = {
  provider: SecretProviderId.make("vault"),
  reference: "relay/api-key",
};

const secretReferenceEnvironment = (
  name: string,
  value: string | SecretReference,
): ProviderInstanceEnvironment[number] => ({ name, value, sensitive: true });

const literalEnvironment = (name: string, value: string): ProviderInstanceEnvironment[number] => ({
  name,
  value,
  sensitive: false,
});

const instance = (input: {
  readonly driver: string;
  readonly config?: unknown;
  readonly environment?: ProviderInstanceEnvironment;
}): ProviderInstanceConfig => ({
  driver: ProviderDriverKind.make(input.driver),
  enabled: true,
  ...(input.config === undefined ? {} : { config: input.config }),
  ...(input.environment === undefined ? {} : { environment: input.environment }),
});

const t4Instance = (input: {
  readonly baseUrl?: string;
  readonly apiKey?: string | SecretReference;
}) =>
  instance({
    driver: "t4",
    config: {
      enabled: true,
      protocol: "openai-chat",
      baseUrl: input.baseUrl ?? "",
      apiKey: input.apiKey ?? "",
      customModels: [],
    },
  });

const settingsLayer = (providerInstances: ProviderInstanceConfigMap = {}) =>
  ServerSettingsService.layerTest({ providerInstances });

const resolverLayer = (secrets: Readonly<Record<string, string>> = {}) =>
  Layer.succeed(SecretResolver.SecretResolver, {
    label: (provider) => Effect.succeed(provider),
    read: (references) =>
      Effect.succeed(references.map((reference) => secrets[reference.reference])),
    invalidate: () => Effect.void,
  });

const testLayer = (
  providerInstances: ProviderInstanceConfigMap = {},
  secrets: Readonly<Record<string, string>> = {},
) => Layer.orDie(Layer.mergeAll(settingsLayer(providerInstances), resolverLayer(secrets)));

const modelsBody = (ids: ReadonlyArray<string>) => ({
  data: ids.map((id) => ({ id, object: "model" })),
});

const run = (
  input: Parameters<typeof discoverProviderModels>[0],
  options: DiscoverProviderModelsOptions,
  layer = testLayer(),
) => discoverProviderModels(input, options).pipe(Effect.provide(layer));

const runFlip = (
  input: Parameters<typeof discoverProviderModels>[0],
  options: DiscoverProviderModelsOptions,
  layer = testLayer(),
) => Effect.flip(run(input, options, layer));

describe("relay models endpoint normalization", () => {
  it("derives one /models address per endpoint spelling", () => {
    const cases: ReadonlyArray<
      readonly [baseUrl: string, normalizedBaseUrl: string, endpointUrl: string]
    > = [
      ["https://host", "https://host/v1", "https://host/v1/models"],
      ["https://host/", "https://host/v1", "https://host/v1/models"],
      ["https://host/v1", "https://host/v1", "https://host/v1/models"],
      ["https://host/v1/", "https://host/v1", "https://host/v1/models"],
      ["https://host/v1///", "https://host/v1", "https://host/v1/models"],
      ["https://host/v1/models", "https://host/v1", "https://host/v1/models"],
      ["https://host/v1/models/", "https://host/v1", "https://host/v1/models"],
      ["https://host/v1/chat/completions", "https://host/v1", "https://host/v1/models"],
      ["https://host/v1/messages", "https://host/v1", "https://host/v1/models"],
      ["https://host/v1/responses", "https://host/v1", "https://host/v1/models"],
      [
        "https://host/prefix/v1/chat/completions",
        "https://host/prefix/v1",
        "https://host/prefix/v1/models",
      ],
      [
        "https://host/anthropic/v1",
        "https://host/anthropic/v1",
        "https://host/anthropic/v1/models",
      ],
      ["https://host/api/v1", "https://host/api/v1", "https://host/api/v1/models"],
      [
        "http://127.0.0.1:11434/v1",
        "http://127.0.0.1:11434/v1",
        "http://127.0.0.1:11434/v1/models",
      ],
      ["  https://host/v1/chat/completions  ", "https://host/v1", "https://host/v1/models"],
      // 版本段已经存在时不再追加 /v1。
      ["https://host/v1beta", "https://host/v1beta", "https://host/v1beta/models"],
      // 查询串保留，hash 不发给服务器。
      ["https://host/v1/?route=eu", "https://host/v1?route=eu", "https://host/v1/models?route=eu"],
      ["https://host/v1#fragment", "https://host/v1", "https://host/v1/models"],
    ];
    for (const [baseUrl, normalizedBaseUrl, endpointUrl] of cases) {
      assert.deepEqual(resolveRelayModelsEndpoint(baseUrl), { normalizedBaseUrl, endpointUrl });
    }
  });

  it("rejects anything that is not a plain absolute http(s) URL", () => {
    for (const baseUrl of [
      "",
      "   ",
      "not a url",
      "file:///etc/passwd",
      "ftp://host/v1",
      "ws://host/v1",
      "https://user:pass@host/v1",
      "https://sk-live-key@host/v1",
    ]) {
      expect(resolveRelayModelsEndpoint(baseUrl), baseUrl).toBeUndefined();
    }
  });

  it("∀ endpoints: normalization is idempotent and never leaves the origin", () => {
    const endpoint = fc.tuple(
      fc.constantFrom("http:", "https:"),
      fc.stringMatching(/^[a-z][a-z0-9-]{1,15}\.example\.com$/u),
      fc.array(fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/u), { maxLength: 3 }),
      fc.array(fc.constantFrom("/models", "/chat/completions", "/messages", "/responses", ""), {
        maxLength: 2,
      }),
      fc.integer({ min: 1, max: 3 }),
    );
    fc.assert(
      fc.property(endpoint, ([scheme, host, segments, suffixes, slashes]) => {
        const base = `${scheme}//${host}${segments
          .map((segment) => `/${segment}`)
          .join("")}${suffixes.join("")}${"/".repeat(slashes)}`;
        const resolved = resolveRelayModelsEndpoint(base);
        assert.isDefined(resolved);
        const fromEndpoint = resolveRelayModelsEndpoint(resolved.endpointUrl);
        const fromBase = resolveRelayModelsEndpoint(resolved.normalizedBaseUrl);
        assert.isDefined(fromEndpoint);
        assert.isDefined(fromBase);
        // 同一个端点的任意写法都必须落到同一个地址。
        expect(fromEndpoint.endpointUrl).toBe(resolved.endpointUrl);
        expect(fromEndpoint.normalizedBaseUrl).toBe(resolved.normalizedBaseUrl);
        expect(fromBase.endpointUrl).toBe(resolved.endpointUrl);
        expect(new URL(resolved.endpointUrl).origin).toBe(new URL(base).origin);
        expect(resolved.endpointUrl.split("?")[0]?.endsWith("/models")).toBe(true);
      }),
      { numRuns: 120 },
    );
  });

  it("∀ strings: admitting a URL admits only a credential-free http(s) origin", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.webUrl()), (value) => {
        const resolved = resolveRelayModelsEndpoint(value);
        if (resolved === undefined) return;
        for (const url of [resolved.normalizedBaseUrl, resolved.endpointUrl]) {
          const parsed = new URL(url);
          expect(parsed.protocol === "http:" || parsed.protocol === "https:").toBe(true);
          expect(parsed.username).toBe("");
          expect(parsed.password).toBe("");
          expect(parsed.hash).toBe("");
        }
      }),
      { numRuns: 120 },
    );
  });
});

describe("relay model discovery credentials", () => {
  it.effect("uses an explicit API key without reading the instance's stored origin", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("t4-instance");
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      // 实例保存的是另一个 origin：若读到设置就会 origin_mismatch，成功则证明根本没读。
      const layer = testLayer(
        {
          [instanceId]: t4Instance({
            baseUrl: "https://saved.example.com/v1",
            apiKey: secretReference,
          }),
        },
        { [secretReference.reference]: "sk-stored" },
      );
      const result = yield* run(
        {
          protocol: "openai-chat",
          baseUrl: "https://relay.example.com/v1",
          apiKey: "sk-explicit",
          instanceId,
        },
        { fetch },
        layer,
      );
      expect(result.models.map((model) => model.id)).toEqual(["m1"]);
      expect(requestsHeaders(recorded[0]!).authorization).toBe("Bearer sk-explicit");
    }),
  );

  it.effect("reads a t4 instance's stored key and keeps the request on its saved origin", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("t4-stored");
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const layer = testLayer(
        {
          [instanceId]: t4Instance({
            baseUrl: "https://api.deepseek.com/v1",
            apiKey: secretReference,
          }),
        },
        { [secretReference.reference]: "sk-stored" },
      );
      const result = yield* run(
        {
          protocol: "openai-chat",
          baseUrl: "https://api.deepseek.com/v1/models",
          instanceId,
        },
        { fetch },
        layer,
      );
      expect(result.endpointUrl).toBe("https://api.deepseek.com/v1/models");
      expect(requestsHeaders(recorded[0]!).authorization).toBe("Bearer sk-stored");
    }),
  );

  it.effect("refuses to spend a stored key on a different origin, without fetching", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("t4-mismatch");
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const error = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://evil.example/v1", instanceId },
        { fetch },
        testLayer(
          {
            [instanceId]: t4Instance({
              baseUrl: "https://api.deepseek.com",
              apiKey: secretReference,
            }),
          },
          { [secretReference.reference]: "sk-stored" },
        ),
      );
      expect(error.reason).toBe("origin_mismatch");
      expect(recorded).toHaveLength(0);
      expect(error.message).not.toContain("sk-stored");
    }),
  );

  it.effect("fails closed when the saved base URL cannot be parsed", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("t4-unparseable");
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const error = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://api.deepseek.com/v1", instanceId },
        { fetch },
        testLayer(
          {
            [instanceId]: t4Instance({ baseUrl: "api.deepseek.com", apiKey: "sk-literal" }),
          },
          {},
        ),
      );
      expect(error.reason).toBe("origin_mismatch");
      expect(recorded).toHaveLength(0);
    }),
  );

  it.effect("reports missing credentials without fetching when no key can be found", () =>
    Effect.gen(function* () {
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const unknown = ProviderInstanceId.make("missing-instance");
      const empty = ProviderInstanceId.make("t4-empty");
      const layer = testLayer({ [empty]: t4Instance({ baseUrl: "https://api.deepseek.com" }) });
      for (const instanceId of [unknown, empty, undefined]) {
        const error = yield* runFlip(
          {
            protocol: "openai-chat",
            baseUrl: "https://api.deepseek.com/v1",
            ...(instanceId === undefined ? {} : { instanceId }),
          },
          { fetch },
          layer,
        );
        expect(error.reason).toBe("missing_credentials");
      }
      expect(recorded).toHaveLength(0);
    }),
  );

  it.effect("reads claudeAgent environment credentials, preferring ANTHROPIC_AUTH_TOKEN", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claude-relay");
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const layer = testLayer(
        {
          [instanceId]: instance({
            driver: "claudeAgent",
            environment: [
              literalEnvironment("ANTHROPIC_BASE_URL", "https://relay.example.com"),
              secretReferenceEnvironment("ANTHROPIC_AUTH_TOKEN", secretReference),
              literalEnvironment("ANTHROPIC_API_KEY", "sk-literal-secondary"),
            ],
          }),
        },
        { [secretReference.reference]: "sk-anthropic-token" },
      );
      yield* run(
        { protocol: "anthropic", baseUrl: "https://relay.example.com/v1", instanceId },
        { fetch },
        layer,
      );
      const headers = requestsHeaders(recorded[0]!);
      expect(headers["x-api-key"]).toBe("sk-anthropic-token");
      expect(headers["anthropic-version"]).toBe(ANTHROPIC_VERSION);
      expect(headers.authorization).toBeUndefined();
    }),
  );

  it.effect("reads codex environment credentials and sends them as a bearer", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex-relay");
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const layer = testLayer(
        {
          [instanceId]: instance({
            driver: "codex",
            environment: [
              literalEnvironment("OPENAI_BASE_URL", "https://relay.example.com"),
              secretReferenceEnvironment("OPENAI_API_KEY", secretReference),
            ],
          }),
        },
        { [secretReference.reference]: "sk-codex" },
      );
      yield* run(
        { protocol: "openai-responses", baseUrl: "https://relay.example.com/v1", instanceId },
        { fetch },
        layer,
      );
      expect(requestsHeaders(recorded[0]!).authorization).toBe("Bearer sk-codex");
    }),
  );

  it.effect("fails closed when a referenced secret cannot be read", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("t4-locked");
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const error = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://api.deepseek.com/v1", instanceId },
        { fetch },
        testLayer({
          [instanceId]: t4Instance({
            baseUrl: "https://api.deepseek.com",
            apiKey: secretReference,
          }),
        }),
      );
      expect(error.reason).toBe("missing_credentials");
      expect(recorded).toHaveLength(0);
    }),
  );

  it("extracts credential sources per driver without guessing", () => {
    expect(
      relayInstanceCredentialSource(
        t4Instance({ baseUrl: " https://api.deepseek.com/v1 ", apiKey: " sk-literal " }),
      ),
    ).toEqual({ baseUrl: "https://api.deepseek.com/v1", apiKey: " sk-literal " });
    expect(relayInstanceCredentialSource(t4Instance({ apiKey: secretReference }))).toEqual({
      baseUrl: undefined,
      apiKey: secretReference,
    });
    expect(
      relayInstanceCredentialSource(
        instance({
          driver: "claudeAgent",
          environment: [
            literalEnvironment("ANTHROPIC_BASE_URL", "https://relay.example.com"),
            literalEnvironment("ANTHROPIC_API_KEY", "sk-claude"),
          ],
        }),
      ),
    ).toEqual({ baseUrl: "https://relay.example.com", apiKey: "sk-claude" });
    expect(
      relayInstanceCredentialSource(
        instance({
          driver: "codex",
          environment: [
            literalEnvironment("OPENAI_BASE_URL", "https://relay.example.com"),
            literalEnvironment("OPENAI_API_KEY", "sk-codex"),
          ],
        }),
      ),
    ).toEqual({ baseUrl: "https://relay.example.com", apiKey: "sk-codex" });
    expect(
      relayInstanceCredentialSource(instance({ driver: "antigravity", config: { apiKey: "x" } })),
    ).toEqual({ baseUrl: undefined, apiKey: undefined });
    expect(
      relayInstanceCredentialSource(instance({ driver: "t4", config: "not a config" })),
    ).toEqual({ baseUrl: undefined, apiKey: undefined });
  });
});

describe("relay model discovery requests", () => {
  it.effect("never follows redirects and always carries a cancellation signal", () =>
    Effect.gen(function* () {
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      yield* run(
        { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-test" },
        { fetch },
      );
      expect(recorded[0]!.init.redirect).toBe("error");
      expect(recorded[0]!.init.method).toBe("GET");
      expect(recorded[0]!.init.signal).toBeDefined();
    }),
  );

  it.effect("keeps authentication headers ahead of caller-supplied ones", () =>
    Effect.gen(function* () {
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      yield* run(
        {
          protocol: "openai-chat",
          baseUrl: "https://relay.example.com/v1",
          apiKey: "sk-test",
          customHeaders: {
            Authorization: "Bearer attacker",
            "x-api-key": "attacker",
            "x-relay-route": "eu",
          },
        },
        { fetch },
      );
      const headers = requestsHeaders(recorded[0]!);
      expect(headers.authorization).toBe("Bearer sk-test");
      expect(headers["x-api-key"]).toBeUndefined();
      expect(headers["x-relay-route"]).toBe("eu");
    }),
  );

  it("assembles protocol headers in one place", () => {
    expect(
      relayDiscoveryRequestHeaders({ protocol: "openai-responses", apiKey: "sk-key" }),
    ).toEqual({ accept: "application/json", authorization: "Bearer sk-key" });
    expect(relayDiscoveryRequestHeaders({ protocol: "anthropic", apiKey: "sk-key" })).toEqual({
      accept: "application/json",
      "x-api-key": "sk-key",
      "anthropic-version": ANTHROPIC_VERSION,
    });
    expect(
      relayDiscoveryRequestHeaders({
        protocol: "anthropic",
        apiKey: "sk-key",
        bearerFallback: true,
      }),
    ).toEqual({
      accept: "application/json",
      authorization: "Bearer sk-key",
      "anthropic-version": ANTHROPIC_VERSION,
    });
  });

  it.effect("maps every non-2xx status to its own reason", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [status: number, reason: string]> = [
        [401, "unauthorized"],
        [403, "forbidden"],
        [404, "not_found"],
        [429, "rate_limited"],
        [500, "upstream_error"],
        [502, "upstream_error"],
      ];
      for (const [status, reason] of cases) {
        const fetch = makeFetch(() => jsonResponse({ error: "nope" }, status));
        const error = yield* runFlip(
          {
            protocol: "openai-chat",
            baseUrl: "https://relay.example.com/v1",
            apiKey: "sk-status",
          },
          { fetch },
        );
        expect(error.reason, String(status)).toBe(reason);
        expect(error.status).toBe(status);
      }
    }),
  );

  it.effect("retries Anthropic 401/403 once with a bearer and keeps the version header", () =>
    Effect.gen(function* () {
      for (const status of [401, 403]) {
        const recorded: Array<RecordedRequest> = [];
        const fetch = makeFetch(({ url }) => {
          void url;
          return recorded.length === 1
            ? jsonResponse({ error: "use bearer" }, status)
            : jsonResponse(modelsBody(["m1"]));
        }, recorded);
        const result = yield* run(
          {
            protocol: "anthropic",
            baseUrl: "https://relay.example.com/v1",
            apiKey: "sk-anthropic",
          },
          { fetch },
        );
        expect(result.models.map((model) => model.id)).toEqual(["m1"]);
        expect(recorded).toHaveLength(2);
        expect(requestsHeaders(recorded[0]!)["x-api-key"]).toBe("sk-anthropic");
        expect(requestsHeaders(recorded[0]!).authorization).toBeUndefined();
        expect(requestsHeaders(recorded[1]!).authorization).toBe("Bearer sk-anthropic");
        expect(requestsHeaders(recorded[1]!)["x-api-key"]).toBeUndefined();
        expect(requestsHeaders(recorded[1]!)["anthropic-version"]).toBe(ANTHROPIC_VERSION);
      }
    }),
  );

  it.effect("does not retry a rejected OpenAI key", () =>
    Effect.gen(function* () {
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse({ error: "nope" }, 401), recorded);
      const error = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-bad" },
        { fetch },
      );
      expect(error.reason).toBe("unauthorized");
      expect(recorded).toHaveLength(1);
    }),
  );

  it.effect("times out after the configured budget and aborts the request", () =>
    // it.effect 默认提供 TestClock；这里验证真实时间预算，所以用 live 时钟。
    TestClock.withLive(
      Effect.gen(function* () {
        let aborted = false;
        const fetch = makeFetch(
          ({ init }) =>
            new Promise<Response>((_resolve, reject) => {
              init.signal?.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            }),
        );
        const error = yield* runFlip(
          { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-slow" },
          { fetch, timeoutMs: 50 },
        );
        expect(error.reason).toBe("network_error");
        expect(error.message).toContain("did not answer within 50 ms");
        expect(aborted).toBe(true);
        expect(RELAY_MODEL_DISCOVERY_TIMEOUT_MS).toBe(10_000);
      }),
    ),
  );

  it.effect("reports fetch failures as network errors without leaking the key", () =>
    Effect.gen(function* () {
      const fetch = makeFetch(() => {
        throw new Error("connect ECONNREFUSED for Bearer sk-context-token");
      });
      const error = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-network" },
        { fetch },
      );
      expect(error.reason).toBe("network_error");
      expect(error.message).not.toContain("sk-network");
      expect(error.message).not.toContain("sk-context-token");
      expect(error.message).toContain("[REDACTED]");
    }),
  );
});

describe("relay model discovery responses", () => {
  it.effect("reads data and models lists with common field spellings", () =>
    Effect.gen(function* () {
      const bodies: ReadonlyArray<unknown> = [
        {
          data: [
            { id: "openai-style", owned_by: "relay", context_length: 128_000, max_tokens: 8192 },
          ],
        },
        {
          models: [
            {
              name: "anthropic-style",
              display_name: "Claude Style",
              max_output_tokens: 16_384,
            },
          ],
        },
        {
          data: [
            {
              id: "camel-style",
              label: "Camel",
              ownedBy: "relay",
              contextWindow: 64_000,
              maxTokens: 4096,
            },
          ],
        },
      ];
      for (const body of bodies) {
        const fetch = makeFetch(() => jsonResponse(body));
        const result = yield* run(
          { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-body" },
          { fetch },
        );
        expect(result.models).toHaveLength(1);
      }
    }),
  );

  it("parses heterogeneous entries, skipping unusable ones", () => {
    expect(
      parseDiscoveredRelayModels({
        data: [
          { id: "a", display_name: "Alpha", owned_by: "relay", context_length: 1000 },
          { name: "b", max_output_tokens: 2000 },
          { id: "c", display_name: "c" },
          { label: "no identifier" },
          "not an object",
          { id: "   " },
          { id: "a", display_name: "Duplicate" },
        ],
      }),
    ).toEqual([
      { id: "a", label: "Alpha", ownedBy: "relay", contextWindow: 1000 },
      { id: "b", maxTokens: 2000 },
      { id: "c" },
    ]);
  });

  it.effect("rejects bodies without a model list", () =>
    Effect.gen(function* () {
      const bodies: ReadonlyArray<unknown> = [
        { error: "no models" },
        { data: "not a list" },
        { models: {} },
        ["array"],
      ];
      for (const body of bodies) {
        const fetch = makeFetch(() => jsonResponse(body));
        const error = yield* runFlip(
          { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-shape" },
          { fetch },
        );
        expect(error.reason).toBe("invalid_response");
      }
    }),
  );

  it.effect("rejects a body that is not JSON", () =>
    Effect.gen(function* () {
      const fetch = makeFetch(() => new Response("<html>nope</html>", { status: 200 }));
      const error = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-html" },
        { fetch },
      );
      expect(error.reason).toBe("invalid_response");
      assert.isFalse(error.message.includes("sk-html"));
    }),
  );

  it("∀ duplicated catalogs: ids stay unique and in first-seen order", () => {
    const entry = fc.record(
      {
        id: fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/u),
        label: fc.string({ maxLength: 8 }),
      },
      { requiredKeys: ["id"] },
    );
    fc.assert(
      fc.property(fc.array(entry, { maxLength: 20 }), (entries) => {
        const models = parseDiscoveredRelayModels({ data: entries });
        assert.isDefined(models);
        const ids = models.map((model) => model.id);
        expect(new Set(ids).size).toBe(ids.length);
        const firstSeen = [...new Set(entries.map((candidate) => candidate.id))];
        expect(ids).toEqual(firstSeen);
      }),
      { numRuns: 120 },
    );
  });
});

describe("relay model discovery redaction", () => {
  it("removes the key, bearer tokens and sk- tokens from a message", () => {
    const message = [
      "key=sk-live-plain",
      "header: Bearer sk-live-plain",
      "Authorization: Bearer abc.def.ghi",
      "x-api-key: sk-another-token",
      "leftover sk-proj-1234567890",
    ].join(" | ");
    const redacted = redactRelayCredentials(message, "sk-live-plain");
    expect(redacted).not.toContain("sk-live-plain");
    expect(redacted).not.toContain("abc.def.ghi");
    expect(redacted).not.toContain("sk-another-token");
    expect(redacted).not.toContain("sk-proj-1234567890");
    expect(redacted).toContain("[REDACTED]");
  });

  it("∀ secrets: a redacted message never carries the secret and is stable", () => {
    const secret = fc.stringMatching(/^sk-[a-z0-9]{8,24}$/u);
    fc.assert(
      fc.property(secret, fc.string({ maxLength: 80 }), (key, noise) => {
        const message = `${noise} Authorization: Bearer ${key} key=${key} ${noise}`;
        const redacted = redactRelayCredentials(message, key);
        expect(redacted).not.toContain(key);
        expect(redactRelayCredentials(redacted, key)).toBe(redacted);
      }),
      { numRuns: 120 },
    );
  });

  it.effect("∀ secrets: a failed request never echoes its key", () =>
    Effect.gen(function* () {
      for (const key of ["sk-abcdefgh", "sk-proj-0123456789", "Bearer-prefixed"]) {
        const fetch = makeFetch(() => {
          throw new Error(`upstream rejected ${key} (Authorization: Bearer ${key})`);
        });
        const error = yield* runFlip(
          { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: key },
          { fetch },
        );
        expect(error.message).not.toContain(key);
        expect(redactRelayCredentials(error.message, key)).toBe(error.message);
      }
    }),
  );

  it.effect("∀ bodies: a 401 body never reaches the error message", () =>
    Effect.gen(function* () {
      const fetch = makeFetch(() =>
        jsonResponse({ error: { message: "bad key sk-body-secret" } }, 401),
      );
      const error = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-body-key" },
        { fetch },
      );
      expect(error.message).not.toContain("sk-body-secret");
      expect(error.message).not.toContain("sk-body-key");
    }),
  );
});
