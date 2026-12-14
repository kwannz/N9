// 职责：守住探针传输的出站约束：密钥不随重定向走、多轮推理内容回传、地址归一化、C3/C8 未观测。
// 边界：假 fetch 只记录请求，不触网络；真实端点回放在 replay.live.test.ts。
// 不变量：每次请求都禁止重定向；线路层无法观测的探针不报通过，也不冒充失败。

import { assert, describe, it } from "@effect/vitest";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";
import { vi } from "vite-plus/test";

import { ConformanceTransportError } from "./conformance.ts";
import {
  makeConversationWithClient,
  makeT4HarnessEndpointTransport,
  type T4HarnessEndpointTarget,
} from "./endpointTransport.ts";

const isTransportError = Schema.is(ConformanceTransportError);

const target: T4HarnessEndpointTarget = {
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
      const transport = yield* makeT4HarnessEndpointTransport(target);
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
      const transport = yield* makeT4HarnessEndpointTransport(target);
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
      const transport = yield* makeT4HarnessEndpointTransport(target);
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
      const transport = yield* makeT4HarnessEndpointTransport({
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

describe("T4 Harness endpoint transport", () => {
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
            chatToolCall("t4_submit_output", { value: 1 }, marker),
            chatToolCall("t4_submit_output", { value: "done" }, ""),
          ],
        });
        assert.equal(chatC2.length, 2);
        assert.equal(records(chatC2[1]?.messages)[1]?.reasoning_content, marker);

        const anthropicC2 = yield* probeBodies({
          protocol: "anthropic",
          probe: "C2",
          responses: [
            anthropicToolCall("t4_submit_output", { value: 1 }, marker),
            anthropicToolCall("t4_submit_output", { value: "done" }, ""),
          ],
        });
        assert.equal(anthropicC2.length, 2);
        assert.deepEqual(records(anthropicC2[1]?.messages)[1]?.content, [
          { type: "thinking", thinking: marker, signature: "sig" },
          {
            type: "tool_use",
            id: "toolu_probe",
            name: "t4_submit_output",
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
          const transport = yield* makeT4HarnessEndpointTransport({ ...target, baseUrl });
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
