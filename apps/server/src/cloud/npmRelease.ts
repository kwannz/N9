// 职责：仅从受信 Generic HTTPS Feed 的 latest-release.json 解析最新版本与迁移号（默认 R2 优先、回退 GitHub Releases）。
// 边界：可选读取管理员 ManagedPolicy 镜像与 N9_RELEASE_BASE_URL/N9CODE_RELEASE_BASE_URL；保持 ServerNpmRelease 契约不变。
// 不变量：显式 Feed 校验与跨域重定向一律 fail-closed；默认模式仅在 404/通道不匹配/不可用/超时时回退候选源。
import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@n9tools/contracts";
import {
  cliReleaseChannelOf,
  isSameReleaseFeedOrigin,
  latestReleaseManifestUrl,
  parseLatestReleaseMetadata,
  resolveReleaseBaseUrlEnv,
  resolveServerReleaseFeedCandidates,
} from "@n9tools/shared/cliRelease";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror } from "../policy/managedUpdates.ts";

const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);
const isServerNpmReleaseError = Schema.is(ServerNpmReleaseError);

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("n9/cloud/npmRelease") {}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const policy = Option.getOrUndefined(yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy));
  const mirror = managedUpdateMirror(policy?.document);
  const resolveFeed = () =>
    resolveServerReleaseFeedCandidates({
      policyFeedUrl: mirror?.feedUrl,
      envFeedUrl: resolveReleaseBaseUrlEnv(environment),
    });

  type FeedLookupOutcome =
    | { readonly kind: "found"; readonly release: ServerNpmRelease }
    | { readonly kind: "not-found" | "mismatch" }
    | { readonly kind: "untrusted-redirect" | "error"; readonly error: ServerNpmReleaseError };

  const lookupSingleFeed = Effect.fn("NpmRelease.lookupSingleFeed")(function* (
    feedUrl: string,
    spec: string,
  ): Effect.fn.Return<FeedLookupOutcome> {
    const url = latestReleaseManifestUrl(feedUrl);
    return yield* Effect.gen(function* () {
      const response = yield* http.get(url);
      const finalUrl = response.url;
      if (finalUrl !== "" && !isSameReleaseFeedOrigin(finalUrl, feedUrl)) {
        return {
          kind: "untrusted-redirect",
          error: new ServerNpmReleaseError({
            reason: "The update feed redirected to an untrusted host.",
          }),
        } satisfies FeedLookupOutcome;
      }
      if (response.status === 404) return { kind: "not-found" } satisfies FeedLookupOutcome;
      if (response.status < 200 || response.status >= 300) {
        return {
          kind: "error",
          error: new ServerNpmReleaseError({
            reason: `The update feed returned HTTP ${response.status}.`,
          }),
        } satisfies FeedLookupOutcome;
      }
      const text = yield* response.text;
      const metadata = parseLatestReleaseMetadata(text);
      if (metadata === undefined) {
        return {
          kind: "error",
          error: new ServerNpmReleaseError({
            reason: "The update feed returned invalid release metadata.",
          }),
        } satisfies FeedLookupOutcome;
      }
      const matches =
        spec === "latest" ||
        (spec === "nightly"
          ? cliReleaseChannelOf(metadata.version) === "nightly"
          : metadata.version === spec);
      if (!matches) return { kind: "mismatch" } satisfies FeedLookupOutcome;
      return {
        kind: "found",
        release: {
          version: metadata.version,
          ...(metadata.databaseMigration === undefined
            ? {}
            : { databaseMigration: metadata.databaseMigration }),
        } satisfies ServerNpmRelease,
      } satisfies FeedLookupOutcome;
    }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(15),
        orElse: () =>
          Effect.fail(
            new ServerNpmReleaseError({
              reason: "The update feed did not respond in time.",
            }),
          ),
      }),
      Effect.catch((cause) =>
        Effect.succeed<FeedLookupOutcome>({
          kind: "error",
          error: isServerNpmReleaseError(cause)
            ? cause
            : new ServerNpmReleaseError({
                reason: "The update feed could not be reached.",
              }),
        }),
      ),
    );
  });

  const lookupFeed = Effect.fn("NpmRelease.lookupFeed")(function* (
    spec: string,
    feed: Extract<ReturnType<typeof resolveFeed>, { readonly ok: true }>,
  ): Effect.fn.Return<ServerNpmRelease | null, ServerNpmReleaseError> {
    let lastOutcome: FeedLookupOutcome = { kind: "not-found" };
    for (const feedUrl of feed.urls) {
      const outcome = yield* lookupSingleFeed(feedUrl, spec);
      if (outcome.kind === "found") return outcome.release;
      if (outcome.kind === "untrusted-redirect") return yield* outcome.error;
      lastOutcome = outcome;
      if (outcome.kind === "error" && !feed.isDefault) return yield* outcome.error;
    }
    if (lastOutcome.kind === "error") return yield* lastOutcome.error;
    return null;
  });

  const cache = yield* Cache.make({
    capacity: 32,
    timeToLive: Duration.minutes(1),
    lookup: Effect.fn("NpmRelease.lookup")(function* (key: string) {
      const separator = key.indexOf("\0");
      const spec = separator === -1 ? key : key.slice(separator + 1);
      const feed = resolveFeed();
      if (!feed.ok) return yield* new ServerNpmReleaseError({ reason: feed.reason });
      return yield* lookupFeed(spec, feed);
    }),
  });
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line n9code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      const feed = resolveFeed();
      if (!feed.ok) return yield* new ServerNpmReleaseError({ reason: feed.reason });
      const cacheKey = `${feed.isDefault ? "default" : "explicit"}:${feed.urls.join(",")}\0${spec}`;
      return yield* Cache.get(cache, cacheKey);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make());
