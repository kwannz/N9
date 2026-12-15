// 职责：守护 ServerNpmRelease：仅从受信 Generic Feed 的 latest-release.json 解析版本与迁移号。
// 边界：注入 HttpClient/可选 ManagedPolicy；不访问公网 npm registry 或本机 npm CLI。
// 不变量：管理员镜像优先于环境变量；404 直接返回 null；受信校验/跨域重定向/非法元数据 fail-closed。
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError, type ManagedPolicyDocument } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as NpmRelease from "./npmRelease.ts";

const feedBaseUrl = "http://127.0.0.1:4100/t4";
const policyFeedUrl = "https://updates.example.com/t4";

const responseJson = (
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  body: unknown,
  status = 200,
  finalUrl?: string,
) => {
  const response = HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), { status }),
  );
  return finalUrl === undefined
    ? response
    : (Object.create(response, {
        url: { value: finalUrl },
      }) as HttpClientResponse.HttpClientResponse);
};

const makeService = Effect.fnUntraced(
  function* (options: {
    readonly httpClient: HttpClient.HttpClient;
    readonly envFeedUrl?: string;
    readonly policy?: ManagedPolicyDocument;
  }) {
    const effect = NpmRelease.make().pipe(
      Effect.provideService(HttpClient.HttpClient, options.httpClient),
      Effect.provideService(HostProcess.Environment, {
        T4CODE_RELEASE_BASE_URL: options.envFeedUrl ?? feedBaseUrl,
      }),
    );
    if (options.policy === undefined) return yield* effect;
    return yield* effect.pipe(Effect.provide(ManagedPolicy.layerTest(options.policy)));
  },
  Effect.provide(Layer.mergeAll(NodeServices.layer, Layer.succeed(HostProcess.Platform, "linux"))),
);

it.effect.each([
  {
    name: "flat latest-release.json",
    spec: "latest",
    feed: { version: "0.1.6", databaseMigration: 42, releasedAt: "2026-12-14T00:00:00Z" },
    expected: { version: "0.1.6", databaseMigration: 42 },
  },
  {
    name: "legacy t4code.databaseMigration shape",
    spec: "0.1.6",
    feed: { version: "0.1.6", t4code: { databaseMigration: 42 } },
    expected: { version: "0.1.6", databaseMigration: 42 },
  },
  {
    name: "nightly feed metadata",
    spec: "nightly",
    feed: { version: "0.1.6-nightly.20261214.1", databaseMigration: 42 },
    expected: { version: "0.1.6-nightly.20261214.1", databaseMigration: 42 },
  },
])("reads $name from the trusted Generic Feed", (fixture) =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const service = yield* makeService({
      httpClient: HttpClient.make((request) => {
        urls.push(request.url);
        return Effect.succeed(responseJson(request, fixture.feed));
      }),
    });
    expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
    expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
    expect(urls).toEqual([`${feedBaseUrl}/latest-release.json`]);
    yield* TestClock.adjust("1 minute");
    expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
    expect(urls).toHaveLength(2);
  }),
);

it.effect("returns null for a track the single-track feed does not serve", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const service = yield* makeService({
      httpClient: HttpClient.make((request) => {
        urls.push(request.url);
        return Effect.succeed(responseJson(request, { version: "0.1.6", databaseMigration: 42 }));
      }),
    });
    expect(yield* service.get({ spec: "nightly" })).toBeNull();
    expect(urls).toEqual([`${feedBaseUrl}/latest-release.json`]);
  }),
);

it.effect("returns null on feed 404 without querying public npm or local npm CLI", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const service = yield* makeService({
      httpClient: HttpClient.make((request) => {
        urls.push(request.url);
        if (new URL(request.url).pathname.endsWith("/latest-release.json")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }
        return Effect.die(`unexpected npm or non-feed request: ${request.url}`);
      }),
    });
    expect(yield* service.get({ spec: "latest" })).toBeNull();
    expect(yield* service.get({ spec: "latest" })).toBeNull();
    expect(yield* service.get({ spec: "0.1.5" })).toBeNull();
    expect(urls).toEqual([
      `${feedBaseUrl}/latest-release.json`,
      `${feedBaseUrl}/latest-release.json`,
    ]);
    expect(urls.every((url) => !url.includes("registry.npmjs.org"))).toBe(true);
  }),
);

it.effect("prefers the managed policy mirror over an untrusted environment URL", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: { updates: { mode: "auto", feedUrl: policyFeedUrl } },
    };
    const service = yield* makeService({
      policy,
      envFeedUrl: "https://evil.example/t4",
      httpClient: HttpClient.make((request) => {
        urls.push(request.url);
        return Effect.succeed(responseJson(request, { version: "0.9.0", databaseMigration: 140 }));
      }),
    });
    expect(yield* service.get({ spec: "latest" })).toEqual({
      version: "0.9.0",
      databaseMigration: 140,
    });
    expect(urls).toEqual([`${policyFeedUrl}/latest-release.json`]);
  }),
);

it.effect("fails closed on an invalid managed policy mirror before requesting any feed", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const service = yield* makeService({
      policy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { updates: { mode: "auto", feedUrl: "http://evil.example/t4" } },
      },
      envFeedUrl: feedBaseUrl,
      httpClient: HttpClient.make((request) => {
        requested.push(request.url);
        return Effect.die("invalid policy feed must not be requested");
      }),
    });
    const result = yield* service.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(result.failure.reason).toContain("managed update mirror URL");
    }
    expect(requested).toEqual([]);
  }),
);

it.effect(
  "fails closed on untrusted env feeds, cross-origin redirects, and malformed metadata",
  () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const untrusted = yield* makeService({
        envFeedUrl: "https://evil.example/t4",
        httpClient: HttpClient.make((request) => {
          requested.push(request.url);
          return Effect.die("untrusted feed URL must not be requested");
        }),
      });
      const untrustedResult = yield* untrusted.get({ spec: "latest" }).pipe(Effect.result);
      expect(Result.isFailure(untrustedResult)).toBe(true);
      if (Result.isFailure(untrustedResult)) {
        expect(untrustedResult.failure).toBeInstanceOf(ServerNpmReleaseError);
        expect(untrustedResult.failure.reason).toContain("trusted HTTPS");
      }
      expect(requested).toEqual([]);

      const redirected = yield* makeService({
        httpClient: HttpClient.make((request) =>
          Effect.succeed(
            responseJson(
              request,
              { version: "0.1.6", databaseMigration: 42 },
              200,
              "https://evil.example/latest-release.json",
            ),
          ),
        ),
      });
      const redirectedResult = yield* redirected.get({ spec: "latest" }).pipe(Effect.result);
      expect(Result.isFailure(redirectedResult)).toBe(true);
      if (Result.isFailure(redirectedResult)) {
        expect(redirectedResult.failure).toBeInstanceOf(ServerNpmReleaseError);
        expect(redirectedResult.failure.reason).toContain("untrusted host");
      }

      const malformed = yield* makeService({
        httpClient: HttpClient.make((request) =>
          Effect.succeed(responseJson(request, { version: "not-semver" })),
        ),
      });
      const malformedResult = yield* malformed.get({ spec: "latest" }).pipe(Effect.result);
      expect(Result.isFailure(malformedResult)).toBe(true);
      if (Result.isFailure(malformedResult)) {
        expect(malformedResult.failure).toBeInstanceOf(ServerNpmReleaseError);
        expect(malformedResult.failure.reason).toContain("invalid release metadata");
      }
    }),
);

it.effect("fails closed when the trusted feed is unavailable instead of falling back", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const service = yield* makeService({
      httpClient: HttpClient.make((request) => {
        urls.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("upstream error", { status: 503 })),
        );
      }),
    });
    const failed = yield* service.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(failed)).toBe(true);
    if (Result.isFailure(failed)) {
      expect(failed.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(failed.failure.reason).toContain("HTTP 503");
    }
    expect(urls).toEqual([`${feedBaseUrl}/latest-release.json`]);
  }),
);

it.effect("times out a stalled feed lookup rather than falling back", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      httpClient: HttpClient.make(() => Effect.never),
    });
    const stalled = yield* service.get({ spec: "latest" }).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    expect(Result.isFailure(yield* Fiber.join(stalled))).toBe(true);
  }),
);

it.effect.each(["--registry=https://example.com"])(
  "rejects invalid release specs before requesting the feed: %s",
  (spec) =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const service = yield* makeService({
        httpClient: HttpClient.make((request) => {
          urls.push(request.url);
          return Effect.die("invalid specs must not request the feed");
        }),
      });
      expect(Result.isFailure(yield* service.get({ spec }).pipe(Effect.result))).toBe(true);
      expect(urls).toEqual([]);
    }),
);
