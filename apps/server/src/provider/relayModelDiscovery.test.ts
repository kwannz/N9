// oxlint-disable effecttsgo/node-builtin-import -- Loopback HTTP fixture verifies default undici dispatcher pinning.
// 职责：守住中转站模型发现的安全与解析边界：URL 归一化、origin 锁死、密钥脱敏、异构响应。
// 边界：不触网络；注入 fetch 与设置层，所有断言都在本地完成。
// 不变量：origin 不一致时零 fetch；错误 message 永不出现密钥原文；归一化幂等；结果有序去重。

import * as NodeHttp from "node:http";

import {
  PROVIDER_RELAY_DISCOVERY_MAX_URL_LENGTH,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceEnvironment,
  type ProviderRelayDiscoveryProtocol,
  type SecretReference,
  SecretProviderId,
} from "@n9tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import * as ServerSettingsService from "../serverSettings.ts";
import {
  ANTHROPIC_VERSION,
  MAX_DISCOVERY_RESPONSE_BYTES,
  RELAY_MODEL_DISCOVERY_TIMEOUT_MS,
  type DiscoverProviderModelsOptions,
  discoverProviderModels,
  enrichDiscoveredRelayModels,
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

const fakeLookup = (
  addresses: ReadonlyArray<{ readonly address: string; readonly family: number }>,
  recorded?: Array<{ readonly hostname: string; readonly options: unknown }>,
): DiscoverProviderModelsOptions["lookup"] =>
  ((hostname: string, options: unknown) => {
    recorded?.push({ hostname, options });
    return Promise.resolve(addresses);
  }) as unknown as DiscoverProviderModelsOptions["lookup"];

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const cancellableResponse = (input: {
  readonly body: ReadableStream<Uint8Array> | null;
  readonly status?: number | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly onCancel: () => void;
}): Response => {
  const stream =
    input.body === null
      ? null
      : new ReadableStream<Uint8Array>({
          start(controller) {
            const reader = input.body!.getReader();
            void (async () => {
              for (;;) {
                const next = await reader.read();
                if (next.done) {
                  controller.close();
                  return;
                }
                controller.enqueue(next.value);
              }
            })().catch(() => {});
          },
          cancel() {
            input.onCancel();
          },
        });
  return {
    status: input.status ?? 200,
    headers: new Headers({
      "content-type": "application/json",
      ...input.headers,
    }),
    body: stream,
    text: async () => "",
    json: async () => ({}),
  } as unknown as Response;
};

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

const resolverLayer = (
  secrets: Readonly<Record<string, string>> = {},
  reads?: Array<ReadonlyArray<SecretReference>>,
) =>
  Layer.succeed(SecretResolver.SecretResolver, {
    label: (provider) => Effect.succeed(provider),
    read: (references) =>
      Effect.sync(() => {
        reads?.push(references);
        return references.map((reference) => secrets[reference.reference]);
      }),
    invalidate: () => Effect.void,
  });

const testLayer = (
  providerInstances: ProviderInstanceConfigMap = {},
  secrets: Readonly<Record<string, string>> = {},
  reads?: Array<ReadonlyArray<SecretReference>>,
) => Layer.orDie(Layer.mergeAll(settingsLayer(providerInstances), resolverLayer(secrets, reads)));

/** 按驱动的真实存储位置写入已存密钥与（可选的）已存 Base URL。 */
const storedCredentialInstance = (input: {
  readonly driver: "t4" | "claudeAgent" | "codex";
  readonly savedBaseUrl: string | undefined;
  readonly credential: string | SecretReference;
}): ProviderInstanceConfig => {
  switch (input.driver) {
    case "t4":
      return t4Instance({
        baseUrl: input.savedBaseUrl ?? "",
        apiKey: input.credential,
      });
    case "claudeAgent":
      return instance({
        driver: "claudeAgent",
        environment: [
          ...(input.savedBaseUrl === undefined
            ? []
            : [literalEnvironment("ANTHROPIC_BASE_URL", input.savedBaseUrl)]),
          secretReferenceEnvironment("ANTHROPIC_AUTH_TOKEN", input.credential),
        ],
      });
    case "codex":
      return instance({
        driver: "codex",
        environment: [
          ...(input.savedBaseUrl === undefined
            ? []
            : [literalEnvironment("OPENAI_BASE_URL", input.savedBaseUrl)]),
          secretReferenceEnvironment("OPENAI_API_KEY", input.credential),
        ],
      });
  }
};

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
  const NON_ANTHROPIC_PROTOCOLS: ReadonlyArray<ProviderRelayDiscoveryProtocol> = [
    "openai-chat",
    "openai-responses",
  ];

  it("derives one /models address per endpoint spelling for OpenAI protocols", () => {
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
      // hash 不是端点身份的一部分，丢弃。
      ["https://host/v1#fragment", "https://host/v1", "https://host/v1/models"],
    ];
    for (const protocol of NON_ANTHROPIC_PROTOCOLS) {
      for (const [baseUrl, normalizedBaseUrl, endpointUrl] of cases) {
        assert.deepEqual(
          resolveRelayModelsEndpoint(baseUrl, protocol),
          { normalizedBaseUrl, endpointUrl },
          `${protocol} ${baseUrl}`,
        );
      }
    }
    // 两种 OpenAI 协议算出完全相同的端点身份。
    for (const baseUrl of ["https://host", "https://host/v1/messages", "https://host/api/v1"]) {
      assert.deepEqual(
        resolveRelayModelsEndpoint(baseUrl, "openai-chat"),
        resolveRelayModelsEndpoint(baseUrl, "openai-responses"),
      );
    }
  });

  it("strips the trailing /v1 from the anthropic normalized base URL only", () => {
    // Anthropic 客户端自己会补 /v1/messages，normalizedBaseUrl 必须能直接回填到设置。
    const cases: ReadonlyArray<
      readonly [baseUrl: string, normalizedBaseUrl: string, endpointUrl: string]
    > = [
      ["https://host", "https://host", "https://host/v1/models"],
      ["https://host/", "https://host", "https://host/v1/models"],
      ["https://host/v1", "https://host", "https://host/v1/models"],
      ["https://host/v1/", "https://host", "https://host/v1/models"],
      ["https://host/v1///", "https://host", "https://host/v1/models"],
      ["https://host/v1/models", "https://host", "https://host/v1/models"],
      ["https://host/v1/chat/completions", "https://host", "https://host/v1/models"],
      ["https://host/v1/messages", "https://host", "https://host/v1/models"],
      ["https://host/messages", "https://host", "https://host/v1/models"],
      ["https://host/anthropic/v1", "https://host/anthropic", "https://host/anthropic/v1/models"],
      [
        "https://host/anthropic/v1/messages",
        "https://host/anthropic",
        "https://host/anthropic/v1/models",
      ],
      [
        "https://host/anthropic/v1/messages/",
        "https://host/anthropic",
        "https://host/anthropic/v1/models",
      ],
      [
        "https://host/prefix/v1/chat/completions",
        "https://host/prefix",
        "https://host/prefix/v1/models",
      ],
      ["https://host/api/v1", "https://host/api", "https://host/api/v1/models"],
      // 其它版本段（v1beta）不被当成 /v1 剥离。
      ["https://host/v1beta", "https://host/v1beta", "https://host/v1beta/models"],
      // 重复的 /v1 段一次到不动点，否则再次归一化还会继续剥。
      ["https://host/v1/v1", "https://host", "https://host/v1/models"],
      [
        "https://host/anthropic/v1/v1",
        "https://host/anthropic",
        "https://host/anthropic/v1/models",
      ],
      ["https://host/v1#fragment", "https://host", "https://host/v1/models"],
    ];
    for (const [baseUrl, normalizedBaseUrl, endpointUrl] of cases) {
      assert.deepEqual(
        resolveRelayModelsEndpoint(baseUrl, "anthropic"),
        { normalizedBaseUrl, endpointUrl },
        baseUrl,
      );
    }
  });

  it("normalizes custom gateway subpaths such as Cloudflare AI Gateway without duplicating /models", () => {
    const gateway = "https://gateway.ai.cloudflare.com/v1/acct-1/gw-1";
    const cases: ReadonlyArray<readonly [url: string, normalized: string, endpoint: string]> = [
      [`${gateway}/openai/models`, `${gateway}/openai`, `${gateway}/openai/models`],
      [`${gateway}/openai/chat/completions`, `${gateway}/openai`, `${gateway}/openai/models`],
      [`${gateway}/custom/messages`, `${gateway}/custom`, `${gateway}/custom/models`],
      [`${gateway}/custom/responses`, `${gateway}/custom`, `${gateway}/custom/models`],
    ];
    for (const protocol of ["openai-chat", "openai-responses"] as const) {
      for (const [url, normalized, endpoint] of cases) {
        const resolved = resolveRelayModelsEndpoint(url, protocol);
        assert.deepEqual(resolved, { normalizedBaseUrl: normalized, endpointUrl: endpoint }, url);
        const repeated = resolveRelayModelsEndpoint(resolved!.normalizedBaseUrl, protocol);
        assert.deepEqual(repeated, resolved, `idempotent ${url}`);
        const fromEndpoint = resolveRelayModelsEndpoint(resolved!.endpointUrl, protocol);
        assert.deepEqual(fromEndpoint, resolved, `endpoint idempotent ${url}`);
      }
    }
    for (const suffix of ["/models", "/chat/completions", "/messages", "/responses"]) {
      const resolved = resolveRelayModelsEndpoint(`${gateway}/custom${suffix}`, "anthropic");
      assert.deepEqual(resolved, {
        normalizedBaseUrl: `${gateway}/custom`,
        endpointUrl: `${gateway}/custom/models`,
      });
      assert.deepEqual(
        resolveRelayModelsEndpoint(resolved!.normalizedBaseUrl, "anthropic"),
        resolved,
      );
    }
    const anthropicGateway = `${gateway}/anthropic`;
    const expectedAnthropic = {
      normalizedBaseUrl: anthropicGateway,
      endpointUrl: `${anthropicGateway}/v1/models`,
    };
    for (const suffix of ["", "/", "/v1", "/v1/", "/v1/models", "/v1/messages", "/models"]) {
      const resolved = resolveRelayModelsEndpoint(`${anthropicGateway}${suffix}`, "anthropic");
      assert.deepEqual(resolved, expectedAnthropic, suffix);
      assert.deepEqual(
        resolveRelayModelsEndpoint(resolved!.normalizedBaseUrl, "anthropic"),
        resolved,
        `idempotent ${suffix}`,
      );
      assert.deepEqual(
        resolveRelayModelsEndpoint(resolved!.endpointUrl, "anthropic"),
        resolved,
        `endpoint idempotent ${suffix}`,
      );
    }
  });

  it("∀ Cloudflare AI Gateway paths: anthropic provider segment adds /v1 while custom keeps its shape", () => {
    const segment = fc.stringMatching(/^[a-z][a-z0-9-]{1,15}$/u);
    fc.assert(
      fc.property(segment, segment, (account, gateway) => {
        const base = `https://gateway.ai.cloudflare.com/v1/${account}/${gateway}`;
        const expectedAnthropic = {
          normalizedBaseUrl: `${base}/anthropic`,
          endpointUrl: `${base}/anthropic/v1/models`,
        };
        for (const suffix of ["", "/", "/v1", "/v1/", "/v1/models", "/v1/messages", "/models"]) {
          const resolved = resolveRelayModelsEndpoint(`${base}/anthropic${suffix}`, "anthropic");
          assert.deepEqual(resolved, expectedAnthropic, `${base}/anthropic${suffix}`);
          assert.deepEqual(
            resolveRelayModelsEndpoint(resolved!.normalizedBaseUrl, "anthropic"),
            resolved,
          );
          assert.deepEqual(
            resolveRelayModelsEndpoint(resolved!.endpointUrl, "anthropic"),
            resolved,
          );
        }
        const expectedCustom = {
          normalizedBaseUrl: `${base}/custom`,
          endpointUrl: `${base}/custom/models`,
        };
        for (const suffix of ["", "/models", "/messages", "/responses", "/v1"]) {
          const resolved = resolveRelayModelsEndpoint(`${base}/custom${suffix}`, "anthropic");
          assert.deepEqual(resolved, expectedCustom, `${base}/custom${suffix}`);
          assert.deepEqual(
            resolveRelayModelsEndpoint(resolved!.normalizedBaseUrl, "anthropic"),
            resolved,
          );
          assert.deepEqual(
            resolveRelayModelsEndpoint(resolved!.endpointUrl, "anthropic"),
            resolved,
          );
        }
      }),
      { numRuns: 250 },
    );
  });

  it("blocks cloud metadata, unspecified, and IPv6 link-local hosts while keeping self-hosted endpoints", () => {
    const blocked = [
      "http://169.254.169.254/latest/meta-data",
      "http://169.254.170.2/v2/credentials",
      "http://169.254.1.2/v1",
      "http://0.0.0.0/v1",
      "http://0.12.34.56/v1",
      "http://[fd00:ec2::254]/v1",
      "http://[fd00:0ec2::0254]/v1",
      "http://[fd00:ec2:0:0:0:0:0:254]/v1",
      "http://[fd00:0ec2:0000:0000:0000:0000:0000:0254]/v1",
      "http://[::]/v1",
      "http://[0:0:0:0:0:0:0:0]/v1",
      "http://[fe80::1]/v1",
      "http://[febf::ffff]/v1",
      "http://[::ffff:169.254.169.254]/v1",
      "http://[::ffff:a9fe:a9fe]/v1",
      "http://[::ffff:0:a9fe:a9fe]/v1",
      "http://[::ffff:0:169.254.169.254]/v1",
      "http://[64:ff9b::a9fe:a9fe]/v1",
      "http://[64:ff9b::169.254.169.254]/v1",
      "http://[64:ff9b:1::a9fe:a9fe]/v1",
      "http://[2002:a9fe:a9fe::1]/v1",
      "http://[::a9fe:a9fe]/v1",
      "http://[::ffff:0.0.0.0]/v1",
      "http://[::ffff:0.1.2.3]/v1",
      "http://[64:ff9b::0.0.0.0]/v1",
      "http://[2002:0000:0000::1]/v1",
      "http://[::0.0.0.2]/v1",
      "http://metadata.google.internal/computeMetadata/v1",
      "http://metadata.google.internal./computeMetadata/v1",
      "https://100.100.100.200/latest/meta-data",
    ];
    for (const url of blocked) {
      expect(resolveRelayModelsEndpoint(url, "openai-chat"), url).toBeUndefined();
      expect(resolveRelayModelsEndpoint(url, "anthropic"), url).toBeUndefined();
    }
    for (const url of [
      "http://127.0.0.1:11434/v1",
      "http://localhost:11434/v1",
      "http://[::1]:11434/v1",
      "http://[::ffff:7f00:1]:11434/v1",
      "http://[::ffff:127.0.0.1]:11434/v1",
      "http://10.0.0.12:11434/v1",
      "http://172.17.0.1:11434/v1",
      "http://192.168.1.50:11434/v1",
      "http://100.64.0.1:11434/v1",
      "http://100.100.100.201:11434/v1",
      "http://[fd12:3456::1]:11434/v1",
      "http://[fc00::1]:11434/v1",
      "http://[fd00:0ec2::253]:11434/v1",
      "http://[::ffff:10.0.0.12]:11434/v1",
    ]) {
      assert.isDefined(resolveRelayModelsEndpoint(url, "openai-chat"), url);
    }
  });

  it("rejects anything that is not a plain absolute http(s) URL without a query", () => {
    for (const baseUrl of [
      "",
      "   ",
      "not a url",
      "file:///etc/passwd",
      "ftp://host/v1",
      "ws://host/v1",
      "https://user:pass@host/v1",
      "https://sk-live-key@host/v1",
      // 查询串会被设置校验拒绝，也不能成为端点身份的一部分。
      "https://host/v1?route=eu",
      "https://host/v1/?route=eu",
      "https://host?key=secret",
      "https://host/v1/models?api_key=secret",
      "https://host/v1?route=eu#frag",
    ]) {
      expect(resolveRelayModelsEndpoint(baseUrl), baseUrl).toBeUndefined();
    }
  });

  it("∀ endpoints and protocols: normalization is strictly idempotent and keeps the origin", () => {
    const endpoint = fc.tuple(
      fc.constantFrom("http:", "https:"),
      fc.stringMatching(/^[a-z][a-z0-9-]{1,15}\.example\.com$/u),
      fc.array(fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/u), { maxLength: 3 }),
      fc.array(fc.constantFrom("/models", "/chat/completions", "/messages", "/responses", ""), {
        maxLength: 2,
      }),
      fc.integer({ min: 1, max: 3 }),
    );
    const protocols: ReadonlyArray<ProviderRelayDiscoveryProtocol> = [
      "openai-chat",
      "anthropic",
      "openai-responses",
    ];
    fc.assert(
      fc.property(
        fc.constantFrom(...protocols),
        endpoint,
        (protocol, [scheme, host, segments, suffixes, slashes]) => {
          const base = `${scheme}//${host}${segments
            .map((segment) => `/${segment}`)
            .join("")}${suffixes.join("")}${"/".repeat(slashes)}`;
          const resolved = resolveRelayModelsEndpoint(base, protocol);
          assert.isDefined(resolved);
          const fromBase = resolveRelayModelsEndpoint(resolved.normalizedBaseUrl, protocol);
          const fromEndpoint = resolveRelayModelsEndpoint(resolved.endpointUrl, protocol);
          assert.isDefined(fromBase);
          assert.isDefined(fromEndpoint);
          // 归一化结果与探测地址再归一化都必须回到同一个结果。
          expect(fromBase.normalizedBaseUrl, protocol).toBe(resolved.normalizedBaseUrl);
          expect(fromBase.endpointUrl, protocol).toBe(resolved.endpointUrl);
          expect(fromEndpoint.normalizedBaseUrl, protocol).toBe(resolved.normalizedBaseUrl);
          expect(fromEndpoint.endpointUrl, protocol).toBe(resolved.endpointUrl);
          expect(new URL(resolved.endpointUrl).origin).toBe(new URL(base).origin);
          expect(resolved.endpointUrl.endsWith("/models")).toBe(true);
          expect(resolved.normalizedBaseUrl.includes("?")).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("∀ query strings: a URL carrying a query is rejected", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("http:", "https:"),
        fc.stringMatching(/^[a-z][a-z0-9-]{1,15}\.example\.com$/u),
        fc.array(fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/u), { maxLength: 2 }),
        fc.constantFrom("key", "api_key", "route", "x"),
        fc.stringMatching(/^[a-z0-9]{1,12}$/u),
        (scheme, host, segments, parameter, value) => {
          const base = `${scheme}//${host}${segments.map((segment) => `/${segment}`).join("")}`;
          expect(resolveRelayModelsEndpoint(`${base}?${parameter}=${value}`)).toBeUndefined();
        },
      ),
      { numRuns: 80 },
    );
  });

  it("∀ strings: admitting a URL admits only a credential-free, query-free http(s) origin", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.webUrl()), (value) => {
        const resolved = resolveRelayModelsEndpoint(value);
        if (resolved === undefined) return;
        for (const url of [resolved.normalizedBaseUrl, resolved.endpointUrl]) {
          const parsed = new URL(url);
          expect(parsed.protocol === "http:" || parsed.protocol === "https:").toBe(true);
          expect(parsed.username).toBe("");
          expect(parsed.password).toBe("");
          expect(parsed.search).toBe("");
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

  it.effect("refuses a stored credential with no saved base URL, before reading the secret", () =>
    Effect.gen(function* () {
      const recorded: Array<RecordedRequest> = [];
      const reads: Array<ReadonlyArray<SecretReference>> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      for (const driver of ["t4", "claudeAgent", "codex"] as const) {
        const instanceId = ProviderInstanceId.make(`no-base-url-${driver}`);
        const layer = testLayer(
          {
            [instanceId]: storedCredentialInstance({
              driver,
              savedBaseUrl: undefined,
              credential: secretReference,
            }),
          },
          { [secretReference.reference]: "sk-stored" },
          reads,
        );
        const error = yield* runFlip(
          {
            protocol: "openai-chat",
            baseUrl: "https://relay.example.com/v1",
            instanceId,
          },
          { fetch },
          layer,
        );
        expect(error.reason, driver).toBe("origin_mismatch");
      }
      expect(recorded).toHaveLength(0);
      expect(reads).toHaveLength(0);
    }),
  );

  it("∀ driver/saved-origin/request: a stored credential never crosses origins", async () => {
    const request = fc
      .tuple(
        fc.array(fc.stringMatching(/^[a-z][a-z0-9_-]{0,6}$/u), { maxLength: 3 }),
        fc.array(fc.constantFrom("/models", "/messages", "/responses", "/chat/completions", ""), {
          maxLength: 2,
        }),
        fc.constantFrom<ProviderRelayDiscoveryProtocol>(
          "openai-chat",
          "anthropic",
          "openai-responses",
        ),
      )
      .map(([segments, suffixes, protocol]) => ({
        protocol,
        baseUrl: `https://relay.example.com${segments.map((segment) => `/${segment}`).join("")}${suffixes.join("")}/v1`,
      }));
    const savedBaseUrl = fc.constantFrom<string | undefined>(
      undefined,
      "not a url",
      "https://saved.example.com/v1",
      // 同主机不同 scheme / 不同端口都是不同 origin。
      "http://relay.example.com/v1",
      "https://relay.example.com:9443/v1",
    );
    const scenario = fc.tuple(
      fc.constantFrom<"t4" | "claudeAgent" | "codex">("t4", "claudeAgent", "codex"),
      savedBaseUrl,
      fc.constantFrom<string>("secret", "literal"),
      request,
    );
    await fc.assert(
      fc.asyncProperty(scenario, async ([driver, storedBaseUrl, credentialKind, target]) => {
        const instanceId = ProviderInstanceId.make("relay-origin-probe");
        const recorded: Array<RecordedRequest> = [];
        const reads: Array<ReadonlyArray<SecretReference>> = [];
        const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
        const layer = testLayer(
          {
            [instanceId]: storedCredentialInstance({
              driver,
              savedBaseUrl: storedBaseUrl,
              credential: credentialKind === "secret" ? secretReference : "sk-literal-key",
            }),
          },
          { [secretReference.reference]: "sk-stored" },
          reads,
        );
        // oxlint-disable-next-line t4code/no-manual-effect-runtime-in-tests -- 每个属性样本需要独立的 fetch 与 SecretResolver 计数。
        const error = await Effect.runPromise(
          runFlip(
            {
              protocol: target.protocol,
              baseUrl: target.baseUrl,
              instanceId,
            },
            { fetch },
            layer,
          ),
        );
        assert.equal(
          error.reason,
          "origin_mismatch",
          `${driver} saved=${String(storedBaseUrl)} request=${target.baseUrl}`,
        );
        assert.equal(recorded.length, 0);
        assert.equal(reads.length, 0);
      }),
      { numRuns: 60 },
    );
  });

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

  it.effect("falls back to ANTHROPIC_API_KEY when ANTHROPIC_AUTH_TOKEN is blank", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claude-blank-token");
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const layer = testLayer(
        {
          [instanceId]: instance({
            driver: "claudeAgent",
            environment: [
              literalEnvironment("ANTHROPIC_BASE_URL", "https://relay.example.com"),
              literalEnvironment("ANTHROPIC_AUTH_TOKEN", "   "),
              secretReferenceEnvironment("ANTHROPIC_API_KEY", secretReference),
            ],
          }),
        },
        { [secretReference.reference]: "sk-anthropic-api-key" },
      );
      yield* run(
        { protocol: "anthropic", baseUrl: "https://relay.example.com/v1", instanceId },
        { fetch },
        layer,
      );
      expect(requestsHeaders(recorded[0]!)["x-api-key"]).toBe("sk-anthropic-api-key");
    }),
  );

  it.effect("falls back to ANTHROPIC_API_KEY when ANTHROPIC_AUTH_TOKEN is empty", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claude-empty-token");
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const layer = testLayer(
        {
          [instanceId]: instance({
            driver: "claudeAgent",
            environment: [
              literalEnvironment("ANTHROPIC_BASE_URL", "https://relay.example.com"),
              literalEnvironment("ANTHROPIC_AUTH_TOKEN", ""),
              literalEnvironment("ANTHROPIC_API_KEY", "sk-claude-fallback"),
            ],
          }),
        },
        {},
      );
      yield* run(
        { protocol: "anthropic", baseUrl: "https://relay.example.com/v1", instanceId },
        { fetch },
        layer,
      );
      expect(requestsHeaders(recorded[0]!)["x-api-key"]).toBe("sk-claude-fallback");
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
    // 空串/空白的令牌等于没配，不能阻断向后一个变量回退。
    expect(
      relayInstanceCredentialSource(
        instance({
          driver: "claudeAgent",
          environment: [
            literalEnvironment("ANTHROPIC_AUTH_TOKEN", "   "),
            secretReferenceEnvironment("ANTHROPIC_API_KEY", secretReference),
          ],
        }),
      ),
    ).toEqual({ baseUrl: undefined, apiKey: secretReference });
    expect(
      relayInstanceCredentialSource(
        instance({
          driver: "claudeAgent",
          environment: [
            literalEnvironment("ANTHROPIC_AUTH_TOKEN", ""),
            literalEnvironment("ANTHROPIC_API_KEY", "sk-claude"),
          ],
        }),
      ),
    ).toEqual({ baseUrl: undefined, apiKey: "sk-claude" });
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

  it.effect("rejects cloud metadata endpoints as invalid_url without fetching", () =>
    Effect.gen(function* () {
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const error = yield* runFlip(
        {
          protocol: "openai-chat",
          baseUrl: "http://169.254.169.254/latest/meta-data",
          apiKey: "sk-meta",
        },
        { fetch },
      );
      expect(error.reason).toBe("invalid_url");
      expect(recorded).toHaveLength(0);
    }),
  );

  it.effect("rejects hostnames resolving to metadata addresses without fetching", () =>
    Effect.gen(function* () {
      const recorded: Array<RecordedRequest> = [];
      const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const lookup = fakeLookup(
        [
          { address: "93.184.216.34", family: 4 },
          { address: "::ffff:169.254.169.254", family: 6 },
        ],
        lookupCalls,
      );
      const error = yield* runFlip(
        {
          protocol: "openai-chat",
          baseUrl: "https://relay.example.test/v1",
          apiKey: "sk-dns-meta",
        },
        { fetch, lookup },
      );
      expect(error.reason).toBe("invalid_url");
      expect(recorded).toHaveLength(0);
      expect(lookupCalls).toEqual([
        { hostname: "relay.example.test", options: { all: true, verbatim: true } },
      ]);
    }),
  );

  it.effect("fetches only after every DNS address is public, and skips DNS for IP literals", () =>
    Effect.gen(function* () {
      const recorded: Array<RecordedRequest> = [];
      const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const lookup = fakeLookup(
        [
          { address: "93.184.216.34", family: 4 },
          { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        ],
        lookupCalls,
      );
      const result = yield* run(
        {
          protocol: "openai-chat",
          baseUrl: "https://relay.example.test/v1",
          apiKey: "sk-dns-public",
        },
        { fetch, lookup },
      );
      expect(result.models.map((model) => model.id)).toEqual(["m1"]);
      expect(recorded).toHaveLength(1);
      expect(lookupCalls).toEqual([
        { hostname: "relay.example.test", options: { all: true, verbatim: true } },
      ]);

      const ipRecorded: Array<RecordedRequest> = [];
      const ipLookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
      const ipFetch = makeFetch(() => jsonResponse(modelsBody(["m2"])), ipRecorded);
      const ipLookup = fakeLookup([{ address: "169.254.169.254", family: 4 }], ipLookupCalls);
      const ipResult = yield* run(
        {
          protocol: "openai-chat",
          baseUrl: "https://93.184.216.34/v1",
          apiKey: "sk-ip-literal",
        },
        { fetch: ipFetch, lookup: ipLookup },
      );
      expect(ipResult.models.map((model) => model.id)).toEqual(["m2"]);
      expect(ipLookupCalls).toHaveLength(0);
    }),
  );

  it.effect("keeps injected test fetch working without DNS lookup", () =>
    Effect.gen(function* () {
      const recorded: Array<RecordedRequest> = [];
      const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
      const result = yield* run(
        {
          protocol: "openai-chat",
          baseUrl: "https://relay.example.test/v1",
          apiKey: "sk-test-fetch",
        },
        { fetch },
      );
      expect(result.models.map((model) => model.id)).toEqual(["m1"]);
      expect(recorded).toHaveLength(1);
    }),
  );

  it("∀ hostnames resolving to a metadata address: rejected without fetching", async () => {
    const hostname = fc.stringMatching(/^[a-z][a-z0-9-]{1,12}\.example\.test$/u);
    const metadataAddress = fc.oneof(
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => `169.254.${c}.${d}`),
      fc.constant("100.100.100.200"),
      fc
        .tuple(
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.constantFrom("mapped", "nat64", "compatible"),
        )
        .map(([c, d, kind]) => {
          const high = (0xa9fe).toString(16);
          const low = ((c << 8) | d).toString(16);
          return kind === "mapped"
            ? `::ffff:${high}:${low}`
            : kind === "nat64"
              ? `64:ff9b::${high}:${low}`
              : `::${high}:${low}`;
        }),
    );
    await fc.assert(
      fc.asyncProperty(hostname, metadataAddress, async (resolvedHostname, address) => {
        const recorded: Array<RecordedRequest> = [];
        const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
        const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
        const lookup = fakeLookup(
          [
            { address: "93.184.216.34", family: 4 },
            { address, family: address.includes(":") ? 6 : 4 },
          ],
          lookupCalls,
        );
        // oxlint-disable-next-line t4code/no-manual-effect-runtime-in-tests -- 每个属性样本需要独立的 fetch 与 lookup 记录器。
        const error = await Effect.runPromise(
          runFlip(
            {
              protocol: "openai-chat",
              baseUrl: `https://${resolvedHostname}/v1`,
              apiKey: "sk-dns-property",
            },
            { fetch, lookup },
          ),
        );
        assert.equal(error.reason, "invalid_url");
        assert.equal(recorded.length, 0);
        assert.equal(lookupCalls.length, 1);
        assert.equal(lookupCalls[0]!.hostname, resolvedHostname);
        assert.deepEqual(lookupCalls[0]!.options, { all: true, verbatim: true });
      }),
      { numRuns: 250 },
    );
  });

  it.effect("times out after 10 seconds and aborts the request", () =>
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
      const fiber = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-slow" },
        { fetch },
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("10 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error.reason).toBe("network_error");
      expect(error.message).toContain(
        `did not answer within ${RELAY_MODEL_DISCOVERY_TIMEOUT_MS} ms`,
      );
      expect(aborted).toBe(true);
      expect(RELAY_MODEL_DISCOVERY_TIMEOUT_MS).toBe(10_000);
    }),
  );

  it.effect("aborts a slowloris body after the full 10 second budget", () =>
    Effect.gen(function* () {
      let capturedSignal: AbortSignal | null | undefined;
      let cancelled = false;
      const fetch = makeFetch(({ init }) => {
        capturedSignal = init.signal;
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      const fiber = yield* runFlip(
        {
          protocol: "openai-chat",
          baseUrl: "https://relay.example.com/v1",
          apiKey: "sk-slow-body",
        },
        { fetch },
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("10 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error.reason).toBe("network_error");
      expect(error.message).toContain("did not answer within 10000 ms");
      expect(capturedSignal?.aborted).toBe(true);
      assert.isTrue(cancelled);
    }),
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

  it("falls back to max_context_window only when context_window is absent", () => {
    expect(
      parseDiscoveredRelayModels({
        data: [
          { id: "declared", context_window: 400_000, max_context_window: 1_000_000 },
          { id: "max-only", max_context_window: 1_000_000 },
          { id: "unknown", context_window: null, max_context_window: 1_000_000 },
        ],
      }),
    ).toEqual([
      { id: "declared", contextWindow: 400_000 },
      { id: "max-only", contextWindow: 1_000_000 },
      { id: "unknown" },
    ]);
  });

  it.effect("rejects a content-length above 4 MiB and cancels the body", () =>
    Effect.gen(function* () {
      let cancelled = false;
      const response = cancellableResponse({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(1));
          },
        }),
        headers: { "content-length": String(MAX_DISCOVERY_RESPONSE_BYTES + 1) },
        onCancel: () => {
          cancelled = true;
        },
      });
      const fetch = makeFetch(() => response);
      const error = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-length" },
        { fetch },
      );
      expect(error.reason).toBe("invalid_response");
      expect(error.message).toContain("byte limit");
      assert.isTrue(cancelled);
    }),
  );

  it.effect("rejects a chunked body above 4 MiB and cancels the reader", () =>
    Effect.gen(function* () {
      let cancelled = false;
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls > 8) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
        cancel() {
          cancelled = true;
        },
      });
      const response = new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      expect(response.headers.get("content-length")).toBeNull();
      const fetch = makeFetch(() => response);
      const error = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-chunk" },
        { fetch },
      );
      expect(error.reason).toBe("invalid_response");
      expect(error.message).toContain("byte limit");
      assert.isTrue(cancelled);
      assert.isAtMost(pulls, 6);
    }),
  );

  it.effect("decodes multibyte UTF-8 split across response chunks", () =>
    Effect.gen(function* () {
      const encoded = new TextEncoder().encode(JSON.stringify({ data: [{ id: "模型-α" }] }));
      const split = encoded.indexOf(0xe6) + 1;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoded.slice(0, split));
          controller.enqueue(encoded.slice(split));
          controller.close();
        },
      });
      const fetch = makeFetch(
        () =>
          new Response(body, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      const result = yield* run(
        { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-utf8" },
        { fetch },
      );
      expect(result.models.map((model) => model.id)).toEqual(["模型-α"]);
    }),
  );

  it("keeps at most the first 2000 unique models", () => {
    const entries = Array.from({ length: 2_050 }, (_, index) => ({
      id: `model-${String(index).padStart(4, "0")}`,
    }));
    entries.splice(5, 0, { id: "model-0000" }, { id: "model-0001" });
    const models = parseDiscoveredRelayModels({ data: entries });
    assert.isDefined(models);
    assert.lengthOf(models, 2_000);
    assert.strictEqual(models[0]!.id, "model-0000");
    assert.strictEqual(models[1]!.id, "model-0001");
    assert.strictEqual(models[2]!.id, "model-0002");
    assert.strictEqual(models.at(-1)!.id, "model-1999");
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

  it("∀ link-local IPv4 addresses in 169.254/16: metadata SSRF is rejected", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), (c, d) => {
        expect(resolveRelayModelsEndpoint(`http://169.254.${c}.${d}/v1`)).toBeUndefined();
      }),
      { numRuns: 250 },
    );
  });

  it("∀ embedded IPv6 metadata variants: NAT64, 6to4, SIIT and IPv4-compatible are rejected", () => {
    const blockedIpv4 = fc.oneof(
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => [169, 254, c, d] as const),
      fc.constant([100, 100, 100, 200] as const),
    );
    fc.assert(
      fc.property(blockedIpv4, (octets) => {
        const [a, b, c, d] = octets;
        const high = ((a << 8) | b).toString(16);
        const low = ((c << 8) | d).toString(16);
        const hosts = [
          `::ffff:${high}:${low}`,
          `::ffff:0:${high}:${low}`,
          `64:ff9b::${high}:${low}`,
          `64:ff9b:1::${high}:${low}`,
          `2002:${high}:${low}::1`,
          `::${high}:${low}`,
        ];
        for (const host of hosts) {
          const url = `http://[${host}]/v1`;
          expect(resolveRelayModelsEndpoint(url, "openai-chat"), url).toBeUndefined();
          expect(resolveRelayModelsEndpoint(url, "anthropic"), url).toBeUndefined();
        }
      }),
      { numRuns: 250 },
    );
  });

  it("∀ URLs above the length limit: rejected immediately even with repeated suffixes", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: PROVIDER_RELAY_DISCOVERY_MAX_URL_LENGTH + 1, max: 16_384 }),
        (length) => {
          const url = `https://host${`/v1`.repeat(Math.ceil(length / 3))}`;
          assert.isAbove(url.length, PROVIDER_RELAY_DISCOVERY_MAX_URL_LENGTH);
          expect(resolveRelayModelsEndpoint(url, "openai-chat")).toBeUndefined();
          expect(resolveRelayModelsEndpoint(url, "anthropic")).toBeUndefined();
        },
      ),
      { numRuns: 250 },
    );
    const huge = `https://host${`/v1/models`.repeat(100_000)}`;
    assert.isAbove(huge.length, PROVIDER_RELAY_DISCOVERY_MAX_URL_LENGTH);
    expect(resolveRelayModelsEndpoint(huge, "anthropic")).toBeUndefined();
  });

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
      { numRuns: 200 },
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
    expect(redacted).toContain("Authorization: Bearer [REDACTED]");
    expect(redacted).not.toContain("[REDACTED] [REDACTED]");
  });

  it("redacts the percent-encoded form of a secret carrying +, / and =", () => {
    const secret = "a+b/c=";
    const encoded = encodeURIComponent(secret);
    expect(encoded).not.toBe(secret);
    const redacted = redactRelayCredentials(`raw ${secret} encoded ${encoded}`, secret);
    expect(redacted).not.toContain(secret);
    expect(redacted).not.toContain(encoded);
  });

  it("redacts credential values in URL query parameters", () => {
    const redacted = redactRelayCredentials(
      "GET https://relay.example.com/v1/models?key=rawkey&token=tok123&api_key=k2&route=eu",
    );
    expect(redacted).not.toContain("rawkey");
    expect(redacted).not.toContain("tok123");
    expect(redacted).not.toContain("k2");
    expect(redacted).toContain("key=[REDACTED]");
    expect(redacted).toContain("&token=[REDACTED]");
    expect(redacted).toContain("&api_key=[REDACTED]");
    expect(redacted).toContain("&route=eu");
  });

  it("redacts Authorization: Bearer once without swallowing the scheme", () => {
    expect(redactRelayCredentials("Authorization: Bearer abc.def.ghi", "other")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(redactRelayCredentials("Authorization: Basic dXNlcjpwYXNz", "other")).toBe(
      "Authorization: Basic [REDACTED]",
    );
    // 裸令牌仍会被脱敏。
    expect(redactRelayCredentials("Authorization: raw-token-value", "other")).toBe(
      "Authorization: [REDACTED]",
    );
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

  it("∀ symbol secrets: neither raw nor percent-encoded form survives", () => {
    const secret = fc
      .tuple(
        fc.stringMatching(/^[a-z0-9]{4,8}$/u),
        fc.stringMatching(/^[+/=]{1,3}$/u),
        fc.stringMatching(/^[a-z0-9]{4,8}$/u),
      )
      .map(([head, symbols, tail]) => `${head}${symbols}${tail}`);
    fc.assert(
      fc.property(secret, (key) => {
        const encoded = encodeURIComponent(key);
        expect(encoded).not.toBe(key);
        const redacted = redactRelayCredentials(`Bearer ${key} encoded=${encoded}`, key);
        expect(redacted).not.toContain(key);
        expect(redacted).not.toContain(encoded);
        expect(redacted).toContain("Bearer [REDACTED]");
        expect(redacted).not.toContain("[REDACTED] [REDACTED]");
        expect(redactRelayCredentials(redacted, key)).toBe(redacted);
      }),
      { numRuns: 100 },
    );
  });

  it("∀ bearer tokens: Authorization: Bearer <token> collapses to one [REDACTED]", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9._-]{6,24}$/u), (token) => {
        const redacted = redactRelayCredentials(`Authorization: Bearer ${token}`, token);
        expect(redacted).toBe("Authorization: Bearer [REDACTED]");
        expect(redacted).not.toContain("[REDACTED] [REDACTED]");
      }),
      { numRuns: 100 },
    );
  });

  it("∀ query credentials: key/token parameters are redacted and stay redacted", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("key", "api_key", "api-key", "token", "access_token"),
        fc.stringMatching(/^[a-z0-9]{3,8}-[a-z0-9]{3,8}$/u),
        (name, value) => {
          const message = `https://relay.example.com/v1/models?${name}=${value}&route=eu`;
          const redacted = redactRelayCredentials(message);
          expect(redacted).not.toContain(value);
          expect(redacted).toContain(`${name}=[REDACTED]`);
          expect(redacted).toContain("&route=eu");
          expect(redactRelayCredentials(redacted)).toBe(redacted);
        },
      ),
      { numRuns: 80 },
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

describe("relay model discovery DNS rebinding hardening", () => {
  it.effect("default fetch pins validated DNS addresses through undici and never re-resolves", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requests: Array<{ readonly host: string | undefined }> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve, reject) => {
                const created = NodeHttp.createServer((request, response) => {
                  requests.push({ host: request.headers.host });
                  response.writeHead(200, { "content-type": "application/json" });
                  response.end(JSON.stringify({ data: [{ id: "pinned-model" }] }));
                });
                created.once("error", reject);
                created.listen(0, "127.0.0.1", () => resolve(created));
              }),
          ),
          (created) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  created.close(() => resolve());
                }),
            ),
        );
        const address = server.address();
        if (address === null || typeof address === "string") {
          throw new Error("Loopback test server did not bind a TCP port.");
        }
        const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
        // 第二次解析若被调用会返回元数据地址：钉住已校验地址后根本不应发生第二次解析。
        const lookup = ((hostname: string, options: unknown) => {
          lookupCalls.push({ hostname, options });
          return Promise.resolve(
            lookupCalls.length === 1
              ? [{ address: "127.0.0.1", family: 4 }]
              : [{ address: "169.254.169.254", family: 4 }],
          );
        }) as unknown as DiscoverProviderModelsOptions["lookup"];

        const result = yield* run(
          {
            protocol: "openai-chat",
            baseUrl: `http://rebind.example.test:${address.port}/v1`,
            apiKey: "sk-rebind-check",
          },
          { lookup, timeoutMs: 5_000 },
          testLayer(),
        );
        expect(result.models.map((model) => model.id)).toEqual(["pinned-model"]);
        expect(lookupCalls).toEqual([
          { hostname: "rebind.example.test", options: { all: true, verbatim: true } },
        ]);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.host).toBe(`rebind.example.test:${address.port}`);
      }),
    ),
  );

  it.effect("rejects metadata DNS answers on the default fetch path before any request", () =>
    Effect.gen(function* () {
      const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
      const lookup = fakeLookup([{ address: "169.254.169.254", family: 4 }], lookupCalls);
      const error = yield* runFlip(
        {
          protocol: "openai-chat",
          baseUrl: "https://rebind-metadata.example.test/v1",
          apiKey: "sk-default-meta",
        },
        { lookup, timeoutMs: 500 },
        testLayer(),
      );
      expect(error.reason).toBe("invalid_url");
      expect(lookupCalls).toHaveLength(1);
    }),
  );

  it.effect("cancels the reader when streaming the response body fails", () =>
    Effect.gen(function* () {
      let cancelled = false;
      const response = {
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        body: {
          getReader: () => ({
            read: async () => {
              throw new Error("stream broke");
            },
            cancel: async () => {
              cancelled = true;
            },
          }),
        },
      } as unknown as Response;
      const fetch = makeFetch(() => response);
      const error = yield* runFlip(
        { protocol: "openai-chat", baseUrl: "https://relay.example.com/v1", apiKey: "sk-stream" },
        { fetch },
      );
      expect(error.reason).toBe("network_error");
      assert.isTrue(cancelled);
    }),
  );

  it("∀ blocked metadata, unspecified, and IPv6 link-local resolved addresses: rejected without fetching", async () => {
    const hostname = fc.stringMatching(/^[a-z][a-z0-9-]{1,12}\.example\.test$/u);
    const blockedIpv4 = fc.oneof(
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => [169, 254, c, d] as const),
      fc.constant([100, 100, 100, 200] as const),
      fc
        .tuple(
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
        )
        .map(([c, d, e]) => [0, 1 + (c % 255), d, e] as const),
      fc.constant([0, 0, 0, 0] as const),
    );
    const embeddedForm = fc.constantFrom(
      "mapped",
      "mapped-dotted",
      "siit",
      "nat64",
      "nat64-dotted",
      "nat64-1",
      "6to4",
      "compatible",
      "compatible-dotted",
    );
    const embeddedAddress = fc.tuple(blockedIpv4, embeddedForm).map(([octets, form]) => {
      const [a, b, c, d] = octets;
      const high = ((a << 8) | b).toString(16);
      const low = ((c << 8) | d).toString(16);
      switch (form) {
        case "mapped":
          return `::ffff:${high}:${low}`;
        case "mapped-dotted":
          return `::ffff:${a}.${b}.${c}.${d}`;
        case "siit":
          return `::ffff:0:${high}:${low}`;
        case "nat64":
          return `64:ff9b::${high}:${low}`;
        case "nat64-dotted":
          return `64:ff9b::${a}.${b}.${c}.${d}`;
        case "nat64-1":
          return `64:ff9b:1::${high}:${low}`;
        case "6to4":
          return `2002:${high}:${low}::1`;
        case "compatible":
          return `::${high}:${low}`;
        case "compatible-dotted":
          return `::${a}.${b}.${c}.${d}`;
      }
    });
    const blockedAddress = fc.oneof(
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => `169.254.${c}.${d}`),
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => `0.${1 + (c % 255)}.${d}.${c}`),
      fc.constant("100.100.100.200"),
      fc.constant("::"),
      fc.constant("0:0:0:0:0:0:0:0"),
      fc.integer({ min: 0xfe80, max: 0xfebf }).map((h0) => `${h0.toString(16)}::1`),
      fc.constant("fe80::ffff:169.254.169.254"),
      fc.constant("fd00:ec2::254"),
      fc.constant("fd00:0ec2::0254"),
      fc.constant("fd00:ec2:0:0:0:0:0:254"),
      fc.constant("fd00:0ec2:0000:0000:0000:0000:0000:0254"),
      embeddedAddress,
    );
    await fc.assert(
      fc.asyncProperty(hostname, blockedAddress, async (resolvedHostname, address) => {
        const recorded: Array<RecordedRequest> = [];
        const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
        const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
        const lookup = fakeLookup(
          [
            { address: "93.184.216.34", family: 4 },
            { address, family: address.includes(":") ? 6 : 4 },
          ],
          lookupCalls,
        );
        // oxlint-disable-next-line t4code/no-manual-effect-runtime-in-tests -- 每个属性样本需要独立的 fetch 与 lookup 记录器。
        const error = await Effect.runPromise(
          runFlip(
            {
              protocol: "openai-chat",
              baseUrl: `https://${resolvedHostname}/v1`,
              apiKey: "sk-dns-blocked",
            },
            { fetch, lookup },
          ),
        );
        assert.equal(error.reason, "invalid_url", address);
        assert.equal(recorded.length, 0, address);
        assert.equal(lookupCalls.length, 1, address);
      }),
      { numRuns: 250 },
    );
  });

  it("∀ RFC1918, Tailscale CGNAT, non-EC2 ULA, and loopback resolved addresses: fetch proceeds", async () => {
    const hostname = fc.stringMatching(/^[a-z][a-z0-9-]{1,12}\.example\.test$/u);
    const allowedAddress = fc.oneof(
      fc
        .tuple(
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
        )
        .map(([c, d, e]) => `10.${c}.${d}.${e}`),
      fc
        .tuple(
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
        )
        .map(([c, d, e]) => `172.${16 + (c % 16)}.${d}.${e}`),
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => `192.168.${c}.${d}`),
      fc
        .tuple(
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
        )
        .map(([c, d, e]) => `100.${64 + (c % 36)}.${d}.${e}`),
      fc.constant("100.64.0.1"),
      fc.constant("100.100.100.201"),
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => `::ffff:10.${c}.${d}.12`),
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => `::ffff:100.64.${c}.${d}`),
      fc.constant("::1"),
      fc.integer({ min: 1, max: 0xffff }).map((value) => `fd12:${value.toString(16)}::1`),
      fc.constant("fc00::1"),
      fc.constant("fd00:0ec2::253"),
    );
    await fc.assert(
      fc.asyncProperty(hostname, allowedAddress, async (resolvedHostname, address) => {
        const recorded: Array<RecordedRequest> = [];
        const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
        const fetch = makeFetch(() => jsonResponse(modelsBody(["m1"])), recorded);
        const lookup = fakeLookup(
          [
            { address: "93.184.216.34", family: 4 },
            { address, family: address.includes(":") ? 6 : 4 },
          ],
          lookupCalls,
        );
        // oxlint-disable-next-line t4code/no-manual-effect-runtime-in-tests -- 每个属性样本需要独立的 fetch 与 lookup 记录器。
        const result = await Effect.runPromise(
          run(
            {
              protocol: "openai-chat",
              baseUrl: `https://${resolvedHostname}/v1`,
              apiKey: "sk-dns-allowed",
            },
            { fetch, lookup },
          ),
        );
        assert.equal(result.models[0]?.id, "m1", address);
        assert.equal(recorded.length, 1, address);
        assert.equal(lookupCalls.length, 1, address);
      }),
      { numRuns: 250 },
    );
  });

  it("allows RFC1918, Tailscale CGNAT, non-EC2 ULA, and loopback model literals", () => {
    for (const url of [
      "http://127.0.0.1:11434/v1",
      "http://localhost:11434/v1",
      "http://[::1]:11434/v1",
      "http://10.0.0.12:11434/v1",
      "http://172.17.0.1:11434/v1",
      "http://192.168.1.50:11434/v1",
      "http://100.64.0.1:11434/v1",
      "http://100.100.100.201:11434/v1",
      "http://[fd12:3456::1]:11434/v1",
      "http://[fc00::1]:11434/v1",
      "http://[fd00:0ec2::253]:11434/v1",
      "http://[::ffff:10.0.0.12]:11434/v1",
    ]) {
      assert.isDefined(resolveRelayModelsEndpoint(url, "openai-chat"), url);
      assert.isDefined(resolveRelayModelsEndpoint(url, "anthropic"), url);
    }
  });
});

describe("DeepSeek Anthropic model discovery enrichment", () => {
  it("adds DeepSeek's official Claude Code models first with 1M context and dedupes", () => {
    const enriched = enrichDiscoveredRelayModels(
      [
        { id: "deepseek-chat", label: "Chat" },
        { id: "deepseek-flash", ownedBy: "deepseek" },
        { id: "deepseek-flash[1m]", contextWindow: 128_000, label: "1M" },
        { id: "DEEPSEEK-FLASH", ownedBy: "duplicate" },
      ],
      { hostname: "api.deepseek.com", protocol: "anthropic" },
    );
    assert.deepStrictEqual(enriched, [
      { id: "deepseek-flash[1m]", contextWindow: 1_000_000, label: "1M" },
      { id: "deepseek-flash", ownedBy: "deepseek" },
      { id: "deepseek-v4-pro" },
      { id: "deepseek-chat", label: "Chat" },
    ]);
  });

  it("enriches DeepSeek subdomains under anthropic after normalizing case and trailing dots", () => {
    const models = [{ id: "deepseek-chat" }];
    for (const hostname of [
      "api.deepseek.com",
      "API.DEEPSEEK.COM.",
      "eu.api.deepseek.com",
      "EU.API.DEEPSEEK.COM..",
      "relay.deepseek.com",
    ]) {
      const enriched = enrichDiscoveredRelayModels(models, { hostname, protocol: "anthropic" });
      assert.deepStrictEqual(
        enriched.map((model) => model.id),
        ["deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro", "deepseek-chat"],
        hostname,
      );
    }
  });

  it("leaves non-DeepSeek or non-Anthropic endpoints untouched", () => {
    const models = [{ id: "model-a" }];
    assert.strictEqual(
      enrichDiscoveredRelayModels(models, {
        hostname: "api.deepseek.com",
        protocol: "openai-chat",
      }),
      models,
    );
    assert.strictEqual(
      enrichDiscoveredRelayModels(models, {
        hostname: "eu.api.deepseek.com",
        protocol: "openai-responses",
      }),
      models,
    );
    for (const hostname of [
      "api.anthropic.com",
      "gateway.example.test",
      "fake-deepseek.com",
      "notdeepseek.com",
      "deepseek.com",
    ]) {
      assert.strictEqual(
        enrichDiscoveredRelayModels(models, { hostname, protocol: "anthropic" }),
        models,
        hostname,
      );
    }
  });

  it.effect("enriches discoverProviderModels results for a DeepSeek subdomain", () =>
    Effect.gen(function* () {
      const result = yield* run(
        {
          protocol: "anthropic",
          baseUrl: "https://EU.API.DEEPSEEK.COM/anthropic",
          apiKey: "test-token",
        },
        {
          fetch: makeFetch(() => jsonResponse(modelsBody(["deepseek-chat"]))),
        },
      );
      assert.strictEqual(result.endpointUrl, "https://eu.api.deepseek.com/anthropic/v1/models");
      assert.deepStrictEqual(
        result.models.map((model) => model.id),
        ["deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro", "deepseek-chat"],
      );
    }),
  );

  it.effect("enriches discoverProviderModels results for https://api.deepseek.com/anthropic", () =>
    Effect.gen(function* () {
      const result = yield* run(
        {
          protocol: "anthropic",
          baseUrl: "https://api.deepseek.com/anthropic",
          apiKey: "test-token",
        },
        {
          fetch: makeFetch(() =>
            jsonResponse(modelsBody(["deepseek-chat", "deepseek-flash", "deepseek-chat"])),
          ),
        },
      );
      assert.strictEqual(result.endpointUrl, "https://api.deepseek.com/anthropic/v1/models");
      assert.deepStrictEqual(
        result.models.map((model) => model.id),
        ["deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro", "deepseek-chat"],
      );
      assert.strictEqual(result.models[0]?.contextWindow, 1_000_000);
    }),
  );

  it("keeps enriched models unique and ordered for arbitrary discovered inventories", () => {
    const idArb = fc.constantFrom(
      "deepseek-flash[1m]",
      "deepseek-flash",
      "deepseek-v4-pro",
      "DEEPSEEK-FLASH",
      "deepseek-chat",
      "deepseek-reasoner",
      "model-a",
      "MODEL-B",
    );
    const optionalLabel = fc.option(fc.stringMatching(/^[a-zA-Z0-9 -]{0,10}$/u), {
      nil: undefined,
    });
    const optionalWindow = fc.option(fc.integer({ min: 0, max: 2_000_000 }), { nil: undefined });
    const modelsArb = fc.array(
      fc.record({ id: idArb, label: optionalLabel, contextWindow: optionalWindow }),
      { maxLength: 12 },
    );
    const hostnameArb = fc.constantFrom(
      "api.deepseek.com",
      "API.DEEPSEEK.COM",
      "api.deepseek.com.",
      "eu.api.deepseek.com",
      "EU.API.DEEPSEEK.COM..",
      "relay.deepseek.com",
      "fake-deepseek.com",
      "notdeepseek.com",
      "deepseek.com",
      "api.anthropic.com",
      "gateway.example.test",
      undefined,
    );
    const protocolArb = fc.constantFrom<ProviderRelayDiscoveryProtocol>(
      "anthropic",
      "openai-chat",
      "openai-responses",
    );
    fc.assert(
      fc.property(modelsArb, hostnameArb, protocolArb, (rawModels, hostname, protocol) => {
        const models = rawModels.map((model) => ({
          id: model.id,
          ...(model.label === undefined ? {} : { label: model.label }),
          ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        }));
        const enriched = enrichDiscoveredRelayModels(models, { hostname, protocol });
        const normalizedHostname = hostname?.trim().toLowerCase().replace(/\.+$/u, "");
        if (
          protocol !== "anthropic" ||
          normalizedHostname === undefined ||
          !(
            normalizedHostname === "api.deepseek.com" ||
            normalizedHostname.endsWith(".deepseek.com")
          )
        ) {
          assert.strictEqual(enriched, models);
          return;
        }
        const officialIds = ["deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro"];
        const loweredIds = enriched.map((model) => model.id.toLowerCase());
        assert.deepStrictEqual([...new Set(loweredIds)], loweredIds);
        assert.deepStrictEqual(
          enriched.slice(0, 3).map((model) => model.id),
          officialIds,
        );
        assert.strictEqual(enriched[0]?.contextWindow, 1_000_000);
        const officialSet = new Set(officialIds);
        const seenExtras = new Set<string>();
        const expectedExtras: Array<string> = [];
        for (const model of models) {
          const key = model.id.toLowerCase();
          if (officialSet.has(key) || seenExtras.has(key)) continue;
          seenExtras.add(key);
          expectedExtras.push(model.id);
        }
        assert.deepStrictEqual(
          enriched.slice(3).map((model) => model.id),
          expectedExtras,
        );
      }),
      { numRuns: 250 },
    );
  });
});
