// 职责：验证 SSH 本地归档多候选回退、跨域重定向 fail-closed 与 Issue #1 低速熔断不变量。
// 边界：使用内存 HttpClient 桩与临时缓存目录，不访问外网或真实 ~/.n9/userdata。
// 不变量：R2 成功不得触碰 GitHub；404/5xx/stall/错校验和回退下一候选；跨域重定向劫持必立即终止不回退。
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_MIRROR_RELEASE_FEED_URL,
  DEFAULT_RELEASE_FEED_URL,
} from "@n9tools/shared/cliRelease";
import * as fc from "fast-check";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ReleaseArchive from "./releaseArchive.ts";

const VERSION = "1.2.3";
const PLATFORM_KEY = "linux-x64" as const;
const ARCHIVE_NAME = `n9-${VERSION}-${PLATFORM_KEY}.tar.gz`;
const ARCHIVE_BYTES = new TextEncoder().encode("verified-release-archive-bytes");
const MIRROR_CANDIDATES = [DEFAULT_MIRROR_RELEASE_FEED_URL, DEFAULT_RELEASE_FEED_URL] as const;

type MirrorMode = "ok" | "404" | "500" | "block-page" | "bad-checksum" | "redirect-evil";

function makeResponse(
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  body: Uint8Array | string,
  options: { readonly status?: number; readonly url?: string } = {},
) {
  const web = new Response(typeof body === "string" ? body : Buffer.from(body), {
    status: options.status ?? 200,
  });
  if (options.url !== undefined) {
    Object.defineProperty(web, "url", { value: options.url });
  }
  return HttpClientResponse.fromWeb(request, web);
}

function makeFeedHttpClient(input: {
  readonly sha256: string;
  readonly mirrorMode: MirrorMode;
  readonly githubMode: "ok" | "404" | "redirect-evil";
  readonly requestedUrls: string[];
}) {
  return HttpClient.make((request) => {
    input.requestedUrls.push(request.url);
    const isMirror = request.url.startsWith(DEFAULT_MIRROR_RELEASE_FEED_URL);
    const isSums = request.url.endsWith("/SHA256SUMS");
    const mode = isMirror ? input.mirrorMode : input.githubMode;
    if (mode === "404") return Effect.succeed(makeResponse(request, "missing", { status: 404 }));
    if (mode === "500") return Effect.succeed(makeResponse(request, "boom", { status: 500 }));
    if (mode === "redirect-evil") {
      return Effect.succeed(
        makeResponse(request, isSums ? `${input.sha256}  ${ARCHIVE_NAME}\n` : ARCHIVE_BYTES, {
          url: "https://evil.example/hijacked",
        }),
      );
    }
    if (mode === "block-page") {
      return Effect.succeed(makeResponse(request, "<html>Blocked</html>", { status: 200 }));
    }
    if (isSums) {
      return Effect.succeed(
        makeResponse(request, `${input.sha256}  ${ARCHIVE_NAME}\n`, { url: request.url }),
      );
    }
    if (mode === "bad-checksum") {
      return Effect.succeed(
        makeResponse(request, new TextEncoder().encode("corrupted-bytes"), { url: request.url }),
      );
    }
    return Effect.succeed(
      makeResponse(request, ARCHIVE_BYTES, {
        url: isMirror
          ? request.url
          : `https://release-assets.githubusercontent.com/assets/${ARCHIVE_NAME}`,
      }),
    );
  });
}

const layerBase = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("ensureReleaseArchiveFromCandidates", () => {
  it.effect(
    "prefers R2 mirror without touching GitHub and falls back on non-redirect failures",
    () =>
      Effect.gen(function* () {
        const sha256 = yield* (yield* Digest.Digest).digestHex(Digest.sha256, ARCHIVE_BYTES);
        const fs = yield* FileSystem.FileSystem;
        const witnesses = {
          mirrorOk: 0,
          fallbackOk: 0,
          allFailed: 0,
          redirectBlocked: 0,
        };
        const cases = fc.sample(
          fc.tuple(
            fc.constantFrom<MirrorMode>("ok", "404", "block-page", "bad-checksum", "redirect-evil"),
            fc.constantFrom<"ok" | "404" | "redirect-evil">("ok", "404", "redirect-evil"),
          ),
          60,
        );
        yield* Effect.forEach(
          cases,
          Effect.fnUntraced(function* ([mirrorMode, githubMode]) {
            const requestedUrls: string[] = [];
            const client = makeFeedHttpClient({
              sha256,
              mirrorMode,
              githubMode,
              requestedUrls,
            });
            const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-arch-prop-" });
            const outcome = yield* ReleaseArchive.ensureReleaseArchiveFromCandidates({
              version: VERSION,
              platformKey: PLATFORM_KEY,
              releaseBaseUrls: MIRROR_CANDIDATES,
              cacheDir,
            }).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.result);
            const hitMirror = requestedUrls.some((url) =>
              url.startsWith(DEFAULT_MIRROR_RELEASE_FEED_URL),
            );
            const hitGithub = requestedUrls.some((url) => url.startsWith(DEFAULT_RELEASE_FEED_URL));
            assert.isTrue(hitMirror);
            if (mirrorMode === "ok") {
              assert.equal(outcome._tag, "Success");
              assert.isFalse(hitGithub);
              witnesses.mirrorOk += 1;
            } else if (mirrorMode === "redirect-evil") {
              assert.equal(outcome._tag, "Failure");
              assert.isFalse(hitGithub);
              if (outcome._tag === "Failure") {
                assert.isTrue(outcome.failure.untrustedRedirect);
                assert.include(outcome.failure.message, "untrusted host");
              }
              witnesses.redirectBlocked += 1;
            } else if (githubMode === "redirect-evil") {
              assert.equal(outcome._tag, "Failure");
              assert.isTrue(hitGithub);
              if (outcome._tag === "Failure") {
                assert.isTrue(outcome.failure.untrustedRedirect);
                assert.include(outcome.failure.message, "untrusted host");
              }
              witnesses.redirectBlocked += 1;
            } else if (githubMode === "ok") {
              assert.equal(outcome._tag, "Success");
              assert.isTrue(hitGithub);
              if (outcome._tag === "Success") {
                assert.equal(outcome.success.sha256, sha256);
              }
              witnesses.fallbackOk += 1;
            } else {
              assert.equal(outcome._tag, "Failure");
              assert.isTrue(hitGithub);
              if (outcome._tag === "Failure") {
                assert.include(outcome.failure.message, DEFAULT_MIRROR_RELEASE_FEED_URL);
                assert.include(outcome.failure.message, DEFAULT_RELEASE_FEED_URL);
              }
              witnesses.allFailed += 1;
            }
          }, Effect.scoped),
        );
        assert.isAbove(witnesses.mirrorOk, 0);
        assert.isAbove(witnesses.fallbackOk, 0);
        assert.isAbove(witnesses.allFailed, 0);
        assert.isAbove(witnesses.redirectBlocked, 0);
      }).pipe(Effect.provide(layerBase)),
  );

  it.effect("falls back to GitHub after mirror HTTP 500 retries exhaust", () =>
    Effect.gen(function* () {
      const sha256 = yield* (yield* Digest.Digest).digestHex(Digest.sha256, ARCHIVE_BYTES);
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-arch-500-" });
      const requestedUrls: string[] = [];
      const client = makeFeedHttpClient({
        sha256,
        mirrorMode: "500",
        githubMode: "ok",
        requestedUrls,
      });
      const fiber = yield* ReleaseArchive.ensureReleaseArchiveFromCandidates({
        version: VERSION,
        platformKey: PLATFORM_KEY,
        releaseBaseUrls: MIRROR_CANDIDATES,
        cacheDir,
      }).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(30));
      const verified = yield* Fiber.join(fiber);
      assert.equal(verified.sha256, sha256);
      assert.isTrue(requestedUrls.some((url) => url.startsWith(DEFAULT_MIRROR_RELEASE_FEED_URL)));
      assert.isTrue(requestedUrls.some((url) => url.startsWith(DEFAULT_RELEASE_FEED_URL)));
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
  );

  it.effect(
    "falls back to GitHub when R2 stalls past download timeout and keeps single-source errors intact",
    () =>
      Effect.gen(function* () {
        const sha256 = yield* (yield* Digest.Digest).digestHex(Digest.sha256, ARCHIVE_BYTES);
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-arch-stall-" });
        const requestedUrls: string[] = [];
        const tracker = ReleaseArchive.createDownloadThroughputTracker(0);
        assert.isTrue(tracker.record(19_000, 1024).ok);
        assert.isFalse(tracker.record(20_000, 1024).ok);
        const fiber = yield* ReleaseArchive.ensureReleaseArchiveFromCandidates({
          version: VERSION,
          platformKey: PLATFORM_KEY,
          releaseBaseUrls: MIRROR_CANDIDATES,
          cacheDir,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              requestedUrls.push(request.url);
              const isMirror = request.url.startsWith(DEFAULT_MIRROR_RELEASE_FEED_URL);
              if (isMirror) {
                return Effect.sleep(Duration.seconds(25)).pipe(
                  Effect.andThen(Effect.succeed(makeResponse(request, ARCHIVE_BYTES))),
                );
              }
              if (request.url.endsWith("/SHA256SUMS")) {
                return Effect.succeed(
                  makeResponse(request, `${sha256}  ${ARCHIVE_NAME}\n`, { url: request.url }),
                );
              }
              return Effect.succeed(
                makeResponse(request, ARCHIVE_BYTES, {
                  url: `https://release-assets.githubusercontent.com/assets/${ARCHIVE_NAME}`,
                }),
              );
            }),
          ),
          Effect.forkChild,
        );
        for (let step = 0; step < 10 && fiber.pollUnsafe() === undefined; step += 1) {
          yield* TestClock.adjust(Duration.seconds(25));
        }
        const verified = yield* Fiber.join(fiber);
        assert.equal(verified.sha256, sha256);
        assert.isTrue(requestedUrls.some((url) => url.startsWith(DEFAULT_MIRROR_RELEASE_FEED_URL)));
        assert.isTrue(requestedUrls.some((url) => url.startsWith(DEFAULT_RELEASE_FEED_URL)));

        const singleCacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-arch-single-" });
        const singleError = yield* ReleaseArchive.ensureReleaseArchiveFromCandidates({
          version: VERSION,
          platformKey: PLATFORM_KEY,
          releaseBaseUrls: ["https://berserkapi.com/n9"],
          cacheDir: singleCacheDir,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(makeResponse(request, "missing", { status: 404 })),
            ),
          ),
          Effect.flip,
        );
        assert.equal(singleError.message, "the server answered HTTP 404");
      }).pipe(Effect.scoped, Effect.provide(layerBase)),
  );
});
