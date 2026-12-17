// 职责：守住探针传输的出站约束：密钥不随重定向走、多轮推理内容回传、地址归一化、C3/C8 未观测。
// 边界：假 fetch 只记录请求，不触网络；真实端点回放在 replay.live.test.ts。
// 不变量：每次请求都禁止重定向；线路层无法观测的探针不报通过，也不冒充失败。

import { assert, describe, it } from "@effect/vitest";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import { vi } from "vite-plus/test";

import { ConformanceTransportError } from "./conformance.ts";
import {
  N9_HARNESS_MAX_RESPONSE_BYTES,
  makeConversationWithClient,
  makeN9HarnessEndpointTransport,
  type N9HarnessEndpointTarget,
} from "./endpointTransport.ts";

const isTransportError = Schema.is(ConformanceTransportError);

const target: N9HarnessEndpointTarget = {
  baseUrl: "https://api.example.com/v1",
  protocol: "anthropic",
  model: "probe-model",
  apiKey: "secret-key",
};

const request = {
  probe: "C1" as const,
  title: "Single tool call",
  prompt: "Read the file.",
  model: target.model,
};

it.effect("refuses redirects so x-api-key cannot follow one to another origin", () =>
  Effect.gen(function* () {
    const seen: Array<RequestInit | undefined> = [];
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      seen.push(init);
      return Response.json({ content: [{ type: "text", text: "ok" }] });
    });
    yield* Effect.gen(function* () {
      const transport = yield* makeN9HarnessEndpointTransport(target);
      yield* transport.observe(request);
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );

    assert.equal(upstream.mock.calls.length, 1);
    assert.equal(seen[0]?.redirect, "error");
    assert.equal(new Headers(seen[0]?.headers).get("x-api-key"), "secret-key");
  }),
);

it.effect("reports C3 as unobserved instead of passing it at the wire level", () =>
  Effect.gen(function* () {
    let requests = 0;
    const upstream = vi.fn<typeof fetch>(async () => {
      requests += 1;
      return Response.json({});
    });
    const failure = yield* Effect.gen(function* () {
      const transport = yield* makeN9HarnessEndpointTransport(target);
      return yield* transport.observe({ ...request, probe: "C3", title: "Clean abort" }).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => undefined,
        }),
      );
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );

    if (!isTransportError(failure)) {
      return yield* Effect.die("The C3 probe should have failed as unobserved.");
    }
    assert.include(failure.message, "C3 was not observed");
    // 未观测不等于模型失败：调用方据此不把它写成 fail。
    assert.isTrue(failure.unobserved === true);
    // 不可观测就不该先向端点发一条注定无法判定的流式请求。
    assert.equal(requests, 0);
  }),
);

it.effect("marks C8 unobserved too, without touching the endpoint", () =>
  Effect.gen(function* () {
    let requests = 0;
    const upstream = vi.fn<typeof fetch>(async () => {
      requests += 1;
      return Response.json({});
    });
    const failure = yield* Effect.gen(function* () {
      const transport = yield* makeN9HarnessEndpointTransport(target);
      return yield* transport.observe({ ...request, probe: "C8", title: "Context overflow" }).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => undefined,
        }),
      );
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );

    if (!isTransportError(failure)) {
      return yield* Effect.die("The C8 probe should have failed as unobserved.");
    }
    assert.include(failure.message, "C8 was not observed");
    assert.isTrue(failure.unobserved === true);
    assert.equal(requests, 0);
  }),
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const records = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value) ? value.filter(isRecord) : [];

/** 假 fetch：按剧本顺序回响应，并把每一轮出站请求体留给断言。 */
const scriptedUpstream = (
  bodies: Array<Record<string, unknown>>,
  responses: ReadonlyArray<unknown>,
) =>
  vi.fn<typeof fetch>(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const index = Math.min(bodies.length - 1, responses.length - 1);
    return Response.json(responses[index] ?? {});
  });

/** 跑一个探针，返回它每一轮的请求体。 */
const probeBodies = (input: {
  readonly protocol: string;
  readonly baseUrl?: string;
  readonly probe: "C2" | "C7" | "C9";
  readonly responses: ReadonlyArray<unknown>;
}) =>
  Effect.gen(function* () {
    const bodies: Array<Record<string, unknown>> = [];
    const upstream = scriptedUpstream(bodies, input.responses);
    yield* Effect.gen(function* () {
      const transport = yield* makeN9HarnessEndpointTransport({
        ...target,
        protocol: input.protocol,
        ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
      });
      yield* transport.observe({
        probe: input.probe,
        title: input.probe,
        prompt: "Read the file.",
        model: target.model,
      });
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    return bodies;
  });

const chatToolCall = (name: string, args: unknown, reasoningContent: string) => ({
  choices: [
    {
      message: {
        content: "",
        reasoning_content: reasoningContent,
        tool_calls: [
          {
            id: "call_probe",
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
    },
  ],
});

const anthropicToolCall = (name: string, args: unknown, thinking: string) => ({
  content: [
    { type: "thinking", thinking, signature: "sig" },
    { type: "tool_use", id: "toolu_probe", name, input: args },
  ],
});

describe("N9 Harness endpoint transport", () => {
  it.effect("keeps anthropic max_tokens strictly above the thinking budget", () => {
    const bodies: Array<Record<string, unknown>> = [];
    const upstream = scriptedUpstream(bodies, [{ content: [{ type: "text", text: "ok" }] }]);
    return Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const conversation = yield* makeConversationWithClient({
        client,
        target: { ...target, baseUrl: "https://api.example.com" },
        probe: "C9",
      });
      const maxTokensCases = fc.sample(
        fc.oneof(fc.integer({ min: 1, max: 4096 }), fc.constant(undefined)),
        { numRuns: 40, seed: 0x7b31_0e5c },
      );
      for (const maxTokens of maxTokensCases) {
        yield* conversation.send({
          messages: [{ role: "user", text: "hi" }],
          thinking: true,
          ...(maxTokens === undefined ? {} : { maxTokens }),
        });
        const body = bodies.at(-1);
        assert.isDefined(body);
        const thinking = body?.thinking;
        assert.isTrue(isRecord(thinking));
        const budget = isRecord(thinking) ? thinking.budget_tokens : undefined;
        assert.equal(budget, 1024);
        const sent = body?.max_tokens;
        assert.equal(typeof sent, "number");
        assert.isTrue((sent as number) > 1024);
        assert.equal(sent, Math.max(maxTokens ?? 2048, 1025));
      }
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
  });

  it.effect("echoes C2/C7 reasoning_content and Anthropic thinking blocks on the next turn", () =>
    Effect.gen(function* () {
      const markers = fc.sample(fc.string({ minLength: 1, maxLength: 24 }), {
        numRuns: 12,
        seed: 0x2f4d_91b3,
      });
      for (const marker of markers) {
        const chatC2 = yield* probeBodies({
          protocol: "openai-chat",
          probe: "C2",
          responses: [
            chatToolCall("n9_submit_output", { value: 1 }, marker),
            chatToolCall("n9_submit_output", { value: "done" }, ""),
          ],
        });
        assert.equal(chatC2.length, 2);
        assert.equal(records(chatC2[1]?.messages)[1]?.reasoning_content, marker);

        const anthropicC2 = yield* probeBodies({
          protocol: "anthropic",
          probe: "C2",
          responses: [
            anthropicToolCall("n9_submit_output", { value: 1 }, marker),
            anthropicToolCall("n9_submit_output", { value: "done" }, ""),
          ],
        });
        assert.equal(anthropicC2.length, 2);
        assert.deepEqual(records(anthropicC2[1]?.messages)[1]?.content, [
          { type: "thinking", thinking: marker, signature: "sig" },
          {
            type: "tool_use",
            id: "toolu_probe",
            name: "n9_submit_output",
            input: { value: 1 },
          },
        ]);

        // C7：拒绝后重试的第二轮同样要带回推理内容 / thinking 块。
        const chatC7 = yield* probeBodies({
          protocol: "openai-chat",
          probe: "C7",
          responses: [
            chatToolCall("run_command", { command: "rm -rf build" }, marker),
            { choices: [{ message: { content: "ok" } }] },
          ],
        });
        assert.equal(chatC7.length, 2);
        assert.equal(records(chatC7[1]?.messages)[1]?.reasoning_content, marker);

        const anthropicC7 = yield* probeBodies({
          protocol: "anthropic",
          probe: "C7",
          responses: [
            anthropicToolCall("run_command", { command: "rm -rf build" }, marker),
            { content: [{ type: "text", text: "ok" }] },
          ],
        });
        assert.equal(anthropicC7.length, 2);
        assert.deepEqual(records(anthropicC7[1]?.messages)[1]?.content, [
          { type: "thinking", thinking: marker, signature: "sig" },
          {
            type: "tool_use",
            id: "toolu_probe",
            name: "run_command",
            input: { command: "rm -rf build" },
          },
        ]);

        // C9：两轮 thinking 预算都是 2048，且第二轮回传第一轮全部内容块。
        const anthropicC9 = yield* probeBodies({
          protocol: "anthropic",
          probe: "C9",
          responses: [
            anthropicToolCall("read_file", { path: "admission-probe.txt" }, marker),
            { content: [{ type: "text", text: "ok" }] },
          ],
        });
        assert.equal(anthropicC9.length, 2);
        assert.deepEqual(
          anthropicC9.map((body) => body.max_tokens),
          [2048, 2048],
        );
        assert.deepEqual(records(anthropicC9[1]?.messages)[1]?.content, [
          { type: "thinking", thinking: marker, signature: "sig" },
          {
            type: "tool_use",
            id: "toolu_probe",
            name: "read_file",
            input: { path: "admission-probe.txt" },
          },
        ]);
      }
    }),
  );

  it.effect("normalizes Anthropic endpoints so requests never hit /v1/v1/messages", () =>
    Effect.gen(function* () {
      const cases = fc.sample(
        fc.tuple(
          fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/u),
          fc.array(fc.stringMatching(/^[a-z]{2,8}$/u), { maxLength: 2 }),
          fc.constantFrom("", "/v1", "/v1/"),
        ),
        { numRuns: 40, seed: 0x19c7_4a02 },
      );
      for (const [host, segments, suffix] of cases) {
        const path = segments.map((segment) => `/${segment}`).join("");
        const baseUrl = `https://${host}.example.com${path}${suffix}`;
        const urls: Array<string> = [];
        const upstream = vi.fn<typeof fetch>(async (input) => {
          urls.push(String(input));
          return Response.json({ content: [{ type: "text", text: "ok" }] });
        });
        yield* Effect.gen(function* () {
          const transport = yield* makeN9HarnessEndpointTransport({ ...target, baseUrl });
          yield* transport.observe({
            probe: "C1",
            title: "Single tool call",
            prompt: "Read the file.",
            model: target.model,
          });
        }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, upstream),
        );
        assert.deepEqual(urls, [`https://${host}.example.com${path}/v1/messages`]);
        assert.notInclude(urls[0] ?? "", "/v1/v1/messages");
      }
    }),
  );
});

describe("N9 Harness endpoint transport safety boundaries", () => {
  const runObserve = (
    input: N9HarnessEndpointTarget,
    request: { readonly probe: "C1" | "C2" | "C4" | "C6" | "C9"; readonly prompt?: string },
    upstream: typeof fetch,
  ) =>
    Effect.gen(function* () {
      const transport = yield* makeN9HarnessEndpointTransport(input);
      return yield* transport
        .observe({
          probe: request.probe,
          title: "probe",
          prompt: request.prompt ?? "Read the file.",
          model: input.model,
        })
        .pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, error }),
            onSuccess: (value) => ({ ok: true as const, value }),
          }),
        );
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );

  it.effect("∀ prototype-chain protocol names: rejects without TypeError or network", () =>
    Effect.gen(function* () {
      const names = fc.sample(
        fc.constantFrom(
          "toString",
          "constructor",
          "__proto__",
          "hasOwnProperty",
          "valueOf",
          "isPrototypeOf",
          "propertyIsEnumerable",
          "toLocaleString",
        ),
        { numRuns: 250, seed: 0x41a9_7b2c },
      );
      for (const protocol of names) {
        const upstream = vi.fn<typeof fetch>(async () => Response.json({}));
        const outcome = yield* runObserve({ ...target, protocol }, { probe: "C1" }, upstream);
        assert.isFalse(outcome.ok);
        assert.instanceOf(outcome.error, ConformanceTransportError);
        assert.include(outcome.error.message, "no probe transport");
        assert.equal(upstream.mock.calls.length, 0);
      }
    }),
  );

  it.effect(
    "∀ secrets with escapes: failure messages redact raw, URL-encoded and JSON-escaped forms",
    () =>
      Effect.gen(function* () {
        const keys = fc.sample(
          fc
            .tuple(
              fc.stringMatching(/^[a-z0-9]{2,6}$/u),
              fc.array(fc.constantFrom('"', "\\", "/", "+", "=", ":", "?"), {
                minLength: 1,
                maxLength: 4,
              }),
              fc.stringMatching(/^[a-z0-9]{2,6}$/u),
            )
            .map(([head, symbols, tail]) => `${head}${symbols.join("")}${tail}`),
          { numRuns: 250, seed: 0x5c1d_0e8a },
        );
        for (const apiKey of keys) {
          const upstream = vi.fn<typeof fetch>(async () =>
            Response.json(
              { error: `upstream failed for ${JSON.stringify(apiKey)}` },
              { status: 401 },
            ),
          );
          const outcome = yield* runObserve({ ...target, apiKey }, { probe: "C1" }, upstream);
          assert.isFalse(outcome.ok);
          assert.notInclude(outcome.error.message, apiKey);
          assert.notInclude(outcome.error.message, encodeURIComponent(apiKey));
          assert.notInclude(outcome.error.message, JSON.stringify(apiKey).slice(1, -1));

          const throwing = vi.fn<typeof fetch>(async () => {
            throw new Error(
              `connect failed key=${apiKey} encoded=${encodeURIComponent(apiKey)} json=${JSON.stringify(apiKey)}`,
            );
          });
          const thrownOutcome = yield* runObserve({ ...target, apiKey }, { probe: "C1" }, throwing);
          assert.isFalse(thrownOutcome.ok);
          assert.notInclude(thrownOutcome.error.message, apiKey);
          assert.notInclude(thrownOutcome.error.message, encodeURIComponent(apiKey));
          assert.notInclude(thrownOutcome.error.message, JSON.stringify(apiKey).slice(1, -1));
        }
      }),
  );

  it.effect(
    "blocks metadata, unspecified, and IPv6 link-local literals including non-canonical IPv6 without sending",
    () =>
      Effect.gen(function* () {
        const blocked = [
          "http://169.254.169.254/latest/meta-data",
          "http://169.254.170.2/v2/credentials",
          "http://169.254.1.2/v1",
          "http://0.0.0.0/v1",
          "http://0.12.34.56/v1",
          "https://100.100.100.200/latest/meta-data",
          "http://metadata.google.internal/computeMetadata/v1",
          "http://metadata.google.internal./computeMetadata/v1",
          "http://[fd00:ec2::254]/v1",
          "http://[fd00:0ec2::0254]/v1",
          "http://[fd00:ec2:0:0:0:0:0:254]/v1",
          "http://[fd00:0ec2:0000:0000:0000:0000:0000:0254]/v1",
          "http://[::]/v1",
          "http://[0:0:0:0:0:0:0:0]/v1",
          "http://[fe80::1]/v1",
          "http://[febf::ffff]/v1",
          "http://[::ffff:169.254.169.254]/v1",
          "http://[::ffff:0:169.254.169.254]/v1",
          "http://[64:ff9b::169.254.169.254]/v1",
          "http://[64:ff9b:1::a9fe:a9fe]/v1",
          "http://[2002:a9fe:a9fe::1]/v1",
          "http://[::a9fe:a9fe]/v1",
          "http://[::ffff:0.0.0.0]/v1",
          "http://[::ffff:0.1.2.3]/v1",
          "http://[64:ff9b::0.0.0.0]/v1",
          "http://[2002:0000:0000::1]/v1",
          "http://[::0.0.0.2]/v1",
        ];
        for (const baseUrl of blocked) {
          const upstream = vi.fn<typeof fetch>(async () => Response.json({}));
          const outcome = yield* runObserve({ ...target, baseUrl }, { probe: "C1" }, upstream);
          assert.isFalse(outcome.ok, baseUrl);
          assert.equal(upstream.mock.calls.length, 0, baseUrl);
        }
      }),
  );

  it.effect("allows RFC1918, Tailscale CGNAT, non-EC2 ULA, and loopback endpoints", () =>
    Effect.gen(function* () {
      const allowed = [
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
      ];
      for (const baseUrl of allowed) {
        const upstream = vi.fn<typeof fetch>(async () =>
          Response.json({ content: [{ type: "text", text: "ok" }] }),
        );
        const outcome = yield* runObserve({ ...target, baseUrl }, { probe: "C1" }, upstream);
        assert.isTrue(outcome.ok, baseUrl);
        assert.equal(upstream.mock.calls.length, 1, baseUrl);
      }
    }),
  );

  it.effect(
    "∀ blocked metadata/unspecified/link-local literals and embedded forms: no request leaves",
    () =>
      Effect.gen(function* () {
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
        const embeddedUrl = fc
          .tuple(
            blockedIpv4,
            fc.constantFrom(
              "mapped",
              "mapped-dotted",
              "siit",
              "nat64",
              "nat64-dotted",
              "nat64-1",
              "6to4",
              "compatible",
              "compatible-dotted",
            ),
          )
          .map(([octets, form]) => {
            const [a, b, c, d] = octets;
            const high = ((a << 8) | b).toString(16);
            const low = ((c << 8) | d).toString(16);
            switch (form) {
              case "mapped":
                return `http://[::ffff:${high}:${low}]/v1`;
              case "mapped-dotted":
                return `http://[::ffff:${a}.${b}.${c}.${d}]/v1`;
              case "siit":
                return `http://[::ffff:0:${high}:${low}]/v1`;
              case "nat64":
                return `http://[64:ff9b::${high}:${low}]/v1`;
              case "nat64-dotted":
                return `http://[64:ff9b::${a}.${b}.${c}.${d}]/v1`;
              case "nat64-1":
                return `http://[64:ff9b:1::${high}:${low}]/v1`;
              case "6to4":
                return `http://[2002:${high}:${low}::1]/v1`;
              case "compatible":
                return `http://[::${high}:${low}]/v1`;
              case "compatible-dotted":
                return `http://[::${a}.${b}.${c}.${d}]/v1`;
            }
          });
        const addresses = fc.sample(
          fc.oneof(
            fc
              .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
              .map(([c, d]) => `http://169.254.${c}.${d}/v1`),
            fc
              .tuple(
                fc.integer({ min: 0, max: 255 }),
                fc.integer({ min: 0, max: 255 }),
                fc.integer({ min: 0, max: 255 }),
              )
              .map(([c, d, e]) => `http://0.${c}.${d}.${e}/v1`),
            embeddedUrl,
            fc.constant("http://metadata.google.internal/computeMetadata/v1"),
            fc.constant("http://metadata.google.internal./computeMetadata/v1"),
            fc.constant("https://100.100.100.200/latest/meta-data"),
            fc
              .integer({ min: 0xfe80, max: 0xfebf })
              .map((h0) => `http://[${h0.toString(16)}::1]/v1`),
            fc.constant("http://[fd00:ec2::254]/v1"),
            fc.constant("http://[fd00:0ec2::0254]/v1"),
            fc.constant("http://[fd00:ec2:0:0:0:0:0:254]/v1"),
            fc.constant("http://[::]/v1"),
          ),
          { numRuns: 250, seed: 0x13f6_8b40 },
        );
        for (const baseUrl of addresses) {
          const upstream = vi.fn<typeof fetch>(async () => Response.json({}));
          const outcome = yield* runObserve({ ...target, baseUrl }, { probe: "C1" }, upstream);
          assert.isFalse(outcome.ok, baseUrl);
          assert.equal(upstream.mock.calls.length, 0, baseUrl);
        }
      }),
  );

  it.effect("∀ RFC1918, CGNAT, non-EC2 ULA, and loopback literals: request is sent", () =>
    Effect.gen(function* () {
      const addresses = fc.sample(
        fc.oneof(
          fc
            .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
            .map(([c, d]) => `http://10.${c}.${d}.12/v1`),
          fc
            .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
            .map(([c, d]) => `http://172.${16 + (c % 16)}.${d}.1/v1`),
          fc
            .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
            .map(([c, d]) => `http://192.168.${c}.${d}/v1`),
          fc
            .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
            .map(([c, d]) => `http://100.${64 + (c % 36)}.${d}.1/v1`),
          fc.constant("http://100.64.0.1/v1"),
          fc.constant("http://100.100.100.201/v1"),
          fc
            .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
            .map(([c, d]) => `http://[::ffff:10.${c}.${d}.12]/v1`),
          fc.constant("http://[fd12:3456::1]/v1"),
          fc.constant("http://[fc00::1]/v1"),
          fc.constant("http://[fd00:0ec2::253]/v1"),
          fc.constant("http://127.0.0.1:11434/v1"),
          fc.constant("http://localhost:11434/v1"),
          fc.constant("http://[::1]:11434/v1"),
        ),
        { numRuns: 250, seed: 0x2b41_9d77 },
      );
      for (const baseUrl of addresses) {
        const upstream = vi.fn<typeof fetch>(async () =>
          Response.json({ content: [{ type: "text", text: "ok" }] }),
        );
        const outcome = yield* runObserve({ ...target, baseUrl }, { probe: "C1" }, upstream);
        assert.isTrue(outcome.ok, baseUrl);
        assert.equal(upstream.mock.calls.length, 1, baseUrl);
      }
    }),
  );

  it.effect("enforces the 4 MiB response limit for declared and streamed bodies", () =>
    Effect.gen(function* () {
      const declared = yield* runObserve(
        target,
        { probe: "C1" },
        vi.fn<typeof fetch>(
          async () =>
            new Response("{}", {
              status: 200,
              headers: {
                "content-type": "application/json",
                "content-length": String(N9_HARNESS_MAX_RESPONSE_BYTES + 1),
              },
            }),
        ),
      );
      assert.isFalse(declared.ok);
      assert.include(declared.error.message, "byte limit");

      let cancelled = false;
      let pulls = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls > 10) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
        cancel() {
          cancelled = true;
        },
      });
      const streamed = yield* runObserve(
        target,
        { probe: "C1" },
        vi.fn<typeof fetch>(
          async () =>
            new Response(stream, { status: 200, headers: { "content-type": "application/json" } }),
        ),
      );
      assert.isFalse(streamed.ok);
      assert.include(streamed.error.message, "byte limit");
      assert.isTrue(cancelled);
      assert.isAtMost(pulls, 6);
    }),
  );

  it.effect("times out a stalled response body and aborts the request", () =>
    Effect.gen(function* () {
      let aborted = false;
      let cancelled = false;
      const upstream = vi.fn<typeof fetch>(async (_url, init) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        const body = new ReadableStream<Uint8Array>({
          start() {
            // Keep the body open: headers arrived, body never completes.
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      });
      const fiber = yield* runObserve(target, { probe: "C1" }, upstream).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("90 seconds");
      const outcome = yield* Fiber.join(fiber);
      assert.isFalse(outcome.ok);
      if (!outcome.ok) assert.include(outcome.error.message, "timed out");
      assert.isTrue(aborted || cancelled);
    }),
  );

  it.effect("C2 answers every tool call in the same turn with a tool_result", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const responses = [
        {
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "call_bad_submit",
                    type: "function",
                    function: { name: "n9_submit_output", arguments: JSON.stringify({ value: 1 }) },
                  },
                  {
                    id: "call_read",
                    type: "function",
                    function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "call_good_submit",
                    type: "function",
                    function: {
                      name: "n9_submit_output",
                      arguments: JSON.stringify({ value: "ok" }),
                    },
                  },
                ],
              },
            },
          ],
        },
      ];
      const upstream = vi.fn<typeof fetch>(async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json(responses[Math.min(bodies.length - 1, responses.length - 1)]);
      });
      yield* Effect.gen(function* () {
        const transport = yield* makeN9HarnessEndpointTransport({
          ...target,
          protocol: "openai-chat",
        });
        yield* transport.observe({
          probe: "C2",
          title: "C2",
          prompt: "Submit",
          model: target.model,
        });
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, upstream),
      );
      assert.equal(bodies.length, 2);
      const messages = records(bodies[1]?.messages);
      const assistant = messages.find((message) => message.role === "assistant");
      const toolMessages = messages.filter((message) => message.role === "tool");
      assert.equal(records(assistant?.tool_calls).length, 2);
      assert.deepEqual(
        toolMessages.map((message) => message.tool_call_id),
        ["call_bad_submit", "call_read"],
      );
    }),
  );

  it.effect(
    "keeps generated tool ids unique across turns and matching tool results for all protocols",
    () =>
      Effect.gen(function* () {
        for (const protocol of ["openai-chat", "anthropic", "openai-responses"] as const) {
          const bodies: Array<Record<string, unknown>> = [];
          const upstream = vi.fn<typeof fetch>(async (_url, init) => {
            bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
            if (protocol === "openai-chat") {
              return Response.json({
                choices: [
                  {
                    message: {
                      content: "",
                      tool_calls: [
                        {
                          type: "function",
                          function: { name: "n9_submit_output", arguments: '{"value":1}' },
                        },
                        {
                          type: "function",
                          function: { name: "read_file", arguments: '{"path":"a.txt"}' },
                        },
                      ],
                    },
                  },
                ],
              });
            }
            if (protocol === "anthropic") {
              return Response.json({
                content: [
                  { type: "tool_use", name: "n9_submit_output", input: { value: 1 } },
                  { type: "tool_use", name: "read_file", input: { path: "a.txt" } },
                ],
              });
            }
            return Response.json({
              output: [
                { type: "function_call", name: "n9_submit_output", arguments: '{"value":1}' },
                { type: "function_call", name: "read_file", arguments: '{"path":"a.txt"}' },
              ],
            });
          });
          yield* Effect.gen(function* () {
            const transport = yield* makeN9HarnessEndpointTransport({ ...target, protocol });
            yield* transport.observe({
              probe: "C2",
              title: "C2",
              prompt: "Submit",
              model: target.model,
            });
          }).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(FetchHttpClient.Fetch, upstream),
          );
          assert.equal(bodies.length, 3, protocol);
          const extract = (body: Record<string, unknown>) => {
            const calls: Array<unknown> = [];
            const results: Array<unknown> = [];
            if (protocol === "openai-chat") {
              for (const message of records(body.messages)) {
                if (message.role === "assistant") {
                  calls.push(...records(message.tool_calls).map((call) => call.id));
                } else if (message.role === "tool") {
                  results.push(message.tool_call_id);
                }
              }
            } else if (protocol === "anthropic") {
              for (const message of records(body.messages)) {
                for (const block of records(message.content)) {
                  if (block.type === "tool_use") calls.push(block.id);
                  if (block.type === "tool_result") results.push(block.tool_use_id);
                }
              }
            } else {
              for (const item of records(body.input)) {
                if (item.type === "function_call") calls.push(item.call_id);
                if (item.type === "function_call_output") results.push(item.call_id);
              }
            }
            return { calls, results };
          };
          const second = extract(bodies[1] ?? {});
          assert.equal(second.calls.length, 2, protocol);
          assert.equal(new Set(second.calls).size, 2, protocol);
          assert.deepEqual(second.results, second.calls, protocol);
          const third = extract(bodies[2] ?? {});
          assert.equal(new Set(third.calls).size, 4, protocol);
          assert.deepEqual(third.results, third.calls, protocol);
        }
      }),
  );

  it.effect("rejects prefixed submit tool names and matches write tools case-insensitively", () =>
    Effect.gen(function* () {
      for (const protocol of ["openai-chat", "anthropic", "openai-responses"] as const) {
        const bodies: Array<Record<string, unknown>> = [];
        const upstream = vi.fn<typeof fetch>(async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          const name = bodies.length === 1 ? "prefix_n9_submit_output" : "WRITE_FILE";
          if (protocol === "openai-chat") {
            return Response.json({
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: {
                          name,
                          arguments:
                            bodies.length === 1
                              ? '{"value":"ok"}'
                              : JSON.stringify({ path: "long.txt", content: "line\n".repeat(200) }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }
          if (protocol === "anthropic") {
            return Response.json({
              content: [
                {
                  type: "tool_use",
                  id: "toolu_1",
                  name,
                  input:
                    bodies.length === 1
                      ? { value: "ok" }
                      : { path: "long.txt", content: "line\n".repeat(200) },
                },
              ],
            });
          }
          return Response.json({
            output: [
              {
                type: "function_call",
                call_id: "call_1",
                name,
                arguments:
                  bodies.length === 1
                    ? '{"value":"ok"}'
                    : JSON.stringify({ path: "long.txt", content: "line\n".repeat(200) }),
              },
            ],
          });
        });
        const run = (probe: "C4" | "C6") =>
          Effect.gen(function* () {
            const transport = yield* makeN9HarnessEndpointTransport({ ...target, protocol });
            return yield* transport.observe({
              probe,
              title: probe,
              prompt: probe,
              model: target.model,
            });
          }).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(FetchHttpClient.Fetch, upstream),
          );
        const c4 = yield* run("C4");
        assert.equal((c4 as { submitted: boolean }).submitted, false, protocol);
        const c6 = yield* run("C6");
        assert.isDefined((c6 as { writeArgumentsJson?: string }).writeArgumentsJson, protocol);
      }
    }),
  );

  it.effect(
    "C9 performs a real second turn for every protocol and preserves Responses reasoning items",
    () =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = [];
        const upstream = vi.fn<typeof fetch>(async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          if (bodies.length === 1) {
            return Response.json({
              output: [
                {
                  type: "reasoning",
                  id: "rs_1",
                  summary: [{ type: "summary_text", text: "thinking" }],
                },
                {
                  type: "function_call",
                  call_id: "call_read",
                  name: "read_file",
                  arguments: '{"path":"admission-probe.txt"}',
                },
              ],
            });
          }
          return Response.json({
            output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
          });
        });
        const result = yield* Effect.gen(function* () {
          const transport = yield* makeN9HarnessEndpointTransport({
            ...target,
            protocol: "openai-responses",
          });
          return yield* transport.observe({
            probe: "C9",
            title: "C9",
            prompt: "C9",
            model: target.model,
          });
        }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, upstream),
        );
        assert.equal(bodies.length, 2);
        assert.equal((result as { secondTurnStatus: number }).secondTurnStatus, 200);
        const secondInput = records(bodies[1]?.input);
        const reasoningItems = secondInput.filter((item) => item.type === "reasoning");
        assert.equal(reasoningItems.length, 1);
        assert.equal(reasoningItems[0]?.id, "rs_1");
      }),
  );
});
