// 职责：守护 ServerNpmRelease：仅从受信 Generic Feed 的 latest-release.json 解析版本与迁移号。
// 边界：注入 HttpClient/可选 ManagedPolicy；不访问公网 npm registry 或本机 npm CLI。
// 不变量：管理员镜像优先于环境变量；404 直接返回 null；受信校验/跨域重定向/非法元数据 fail-closed。
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError, type ManagedPolicyDocument } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import {
  DEFAULT_MIRROR_RELEASE_FEED_URL,
  DEFAULT_RELEASE_FEED_URL,
} from "@n9tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as NpmRelease from "./npmRelease.ts";

const feedBaseUrl = "http://127.0.0.1:4100/n9";
const policyFeedUrl = "https://updates.example.com/n9";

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
    readonly env?: Record<string, string | undefined>;
    readonly policy?: ManagedPolicyDocument;
  }) {
    const effect = NpmRelease.make().pipe(
      Effect.provideService(HttpClient.HttpClient, options.httpClient),
      Effect.provideService(
        HostProcess.Environment,
        options.env ?? { N9CODE_RELEASE_BASE_URL: options.envFeedUrl ?? feedBaseUrl },
      ),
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
    name: "legacy n9code.databaseMigration shape",
    spec: "0.1.6",
    feed: { version: "0.1.6", n9code: { databaseMigration: 42 } },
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
      envFeedUrl: "https://evil.example/n9",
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
        limits: { updates: { mode: "auto", feedUrl: "http://evil.example/n9" } },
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
        envFeedUrl: "https://evil.example/n9",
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

it.effect(
  "prefers N9_RELEASE_BASE_URL over N9CODE_RELEASE_BASE_URL and fails closed when untrusted",
  () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const overridden = yield* makeService({
        env: {
          N9_RELEASE_BASE_URL: "http://127.0.0.1:4200/preferred",
          N9CODE_RELEASE_BASE_URL: feedBaseUrl,
        },
        httpClient: HttpClient.make((request) => {
          requested.push(request.url);
          return Effect.succeed(responseJson(request, { version: "0.2.0", databaseMigration: 50 }));
        }),
      });
      expect(yield* overridden.get({ spec: "latest" })).toEqual({
        version: "0.2.0",
        databaseMigration: 50,
      });
      expect(requested).toEqual(["http://127.0.0.1:4200/preferred/latest-release.json"]);

      const evilRequested: string[] = [];
      const rejected = yield* makeService({
        env: {
          N9_RELEASE_BASE_URL: "https://evil.example/n9",
          N9CODE_RELEASE_BASE_URL: feedBaseUrl,
        },
        httpClient: HttpClient.make((request) => {
          evilRequested.push(request.url);
          return Effect.die("untrusted N9_RELEASE_BASE_URL must fail closed");
        }),
      });
      const failed = yield* rejected.get({ spec: "latest" }).pipe(Effect.result);
      expect(Result.isFailure(failed)).toBe(true);
      if (Result.isFailure(failed)) {
        expect(failed.failure.reason).toContain("trusted HTTPS");
      }
      expect(evilRequested).toEqual([]);
    }),
);

it.effect("uses R2 mirror first by default and falls back to GitHub on non-security errors", () =>
  Effect.gen(function* () {
    const mirrorUrl = `${DEFAULT_MIRROR_RELEASE_FEED_URL}/latest-release.json`;
    const githubUrl = `${DEFAULT_RELEASE_FEED_URL}/latest/download/latest-release.json`;
    const stableFeed = { version: "0.1.6", databaseMigration: 42 };
    const nightlyFeed = { version: "0.1.6-nightly.20261214.1", databaseMigration: 43 };

    const seenR2 = { ok: false, mismatch: false, notFound: false, error: false, redirect: false };
    const cases = fc.sample(
      fc.tuple(
        fc.constantFrom("latest", "nightly", "0.1.6"),
        fc.constantFrom("ok-match", "ok-mismatch", "404", "503", "redirect-hijack"),
      ),
      { numRuns: 50 },
    );
    for (const [spec, mode] of cases) {
      const urls: string[] = [];
      const service = yield* makeService({
        env: {},
        httpClient: HttpClient.make((request) => {
          urls.push(request.url);
          const isMirror = request.url === mirrorUrl;
          if (isMirror) {
            if (mode === "ok-match") {
              seenR2.ok = true;
              return Effect.succeed(
                responseJson(request, spec === "nightly" ? nightlyFeed : stableFeed),
              );
            }
            if (mode === "ok-mismatch") {
              seenR2.mismatch = true;
              return Effect.succeed(
                responseJson(
                  request,
                  spec === "nightly" ? stableFeed : { version: "0.1.5", databaseMigration: 41 },
                ),
              );
            }
            if (mode === "404") {
              seenR2.notFound = true;
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
              );
            }
            if (mode === "503") {
              seenR2.error = true;
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("down", { status: 503 })),
              );
            }
            seenR2.redirect = true;
            return Effect.succeed(
              responseJson(request, stableFeed, 200, "https://evil.example/latest-release.json"),
            );
          }
          return Effect.succeed(
            responseJson(request, spec === "nightly" ? nightlyFeed : stableFeed),
          );
        }),
      });
      const result = yield* service.get({ spec }).pipe(Effect.result);
      if (mode === "ok-match") {
        expect(Result.isSuccess(result)).toBe(true);
        expect(urls).toEqual([mirrorUrl]);
      } else if (mode === "redirect-hijack") {
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.reason).toContain("untrusted host");
        }
        expect(urls).toEqual([mirrorUrl]);
      } else if (mode === "ok-mismatch" && spec === "latest") {
        expect(Result.isSuccess(result)).toBe(true);
        expect(urls).toEqual([mirrorUrl]);
      } else {
        expect(Result.isSuccess(result)).toBe(true);
        expect(urls).toEqual([mirrorUrl, githubUrl]);
      }
    }
    expect(seenR2).toEqual({
      ok: true,
      mismatch: true,
      notFound: true,
      error: true,
      redirect: true,
    });

    const timeoutUrls: string[] = [];
    const timeoutService = yield* makeService({
      env: {},
      httpClient: HttpClient.make((request) => {
        timeoutUrls.push(request.url);
        if (request.url === mirrorUrl) return Effect.never;
        return Effect.succeed(responseJson(request, stableFeed));
      }),
    });
    const timeoutFiber = yield* timeoutService.get({ spec: "latest" }).pipe(Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    expect(yield* Fiber.join(timeoutFiber)).toEqual(stableFeed);
    expect(timeoutUrls).toEqual([mirrorUrl, githubUrl]);

    const ghErrorService = yield* makeService({
      env: {},
      httpClient: HttpClient.make((request) =>
        request.url === mirrorUrl
          ? Effect.succeed(responseJson(request, stableFeed))
          : Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("down", { status: 503 })),
            ),
      ),
    });
    const ghError = yield* ghErrorService.get({ spec: "nightly" }).pipe(Effect.result);
    expect(Result.isFailure(ghError)).toBe(true);

    const gh404Service = yield* makeService({
      env: {},
      httpClient: HttpClient.make((request) =>
        request.url === mirrorUrl
          ? Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("down", { status: 503 })),
            )
          : Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 404 }))),
      ),
    });
    expect(yield* gh404Service.get({ spec: "latest" })).toBeNull();
  }),
);

it.effect("reflects environment feed updates arriving after service startup", () =>
  Effect.gen(function* () {
    const env: Record<string, string | undefined> = {
      N9CODE_RELEASE_BASE_URL: "http://127.0.0.1:4100/n9",
    };
    const requested: string[] = [];
    const service = yield* makeService({
      env,
      httpClient: HttpClient.make((request) => {
        requested.push(request.url);
        return Effect.succeed(
          responseJson(
            request,
            request.url.startsWith("http://127.0.0.1:4200/")
              ? { version: "2.0.0" }
              : { version: "1.0.0" },
          ),
        );
      }),
    });
    expect(yield* service.get({ spec: "latest" })).toEqual({ version: "1.0.0" });
    env.N9CODE_RELEASE_BASE_URL = "http://127.0.0.1:4200/n9";
    expect(yield* service.get({ spec: "latest" })).toEqual({ version: "2.0.0" });
    env.N9CODE_RELEASE_BASE_URL = "https://evil.example/n9";
    const rejected = yield* service.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(rejected)).toBe(true);
    expect(requested).toEqual([
      "http://127.0.0.1:4100/n9/latest-release.json",
      "http://127.0.0.1:4200/n9/latest-release.json",
    ]);
  }),
);
