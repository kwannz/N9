// 职责：守住 T4 Harness 探针传输的出站约束：密钥不随重定向离开保存的源；不可观测的 C3 记失败。
// 边界：假 fetch 只记录请求，不触网络；真实端点回放在 replay.live.test.ts。
// 不变量：每次请求都禁止重定向；线路层无法观测悬挂工具时 C3 不得报通过。

import { assert, it } from "@effect/vitest";
import { FetchHttpClient } from "effect/http";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { ConformanceTransportError } from "./conformance.ts";
import {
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
    // 不可观测就不该先向端点发一条注定无法判定的流式请求。
    assert.equal(requests, 0);
  }),
);
