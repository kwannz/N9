// 职责：仅从受信 Generic HTTPS Feed 的 latest-release.json 解析最新版本与迁移号。
// 边界：可选读取管理员 ManagedPolicy 镜像；输出保持 ServerNpmRelease 契约不变，不触碰公网 npm 或本机 npm CLI。
// 不变量：Feed URL 必须通过受信校验，响应重定向不得跨域；404 返回 null，非受信/非法/篡改均 fail-closed。
import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@n9tools/contracts";
import {
  CLI_RELEASE_BASE_URL_ENV,
  cliReleaseChannelOf,
  isSameReleaseFeedOrigin,
  latestReleaseManifestUrl,
  parseLatestReleaseMetadata,
  resolveServerReleaseFeed,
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
>()("t4/cloud/npmRelease") {}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const policy = Option.getOrUndefined(yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy));
  const mirror = managedUpdateMirror(policy?.document);
  const feed = resolveServerReleaseFeed({
    policyFeedUrl: mirror?.feedUrl,
    envFeedUrl: environment[CLI_RELEASE_BASE_URL_ENV],
  });

  const lookupFeed = Effect.fn("NpmRelease.lookupFeed")(function* (
    spec: string,
  ): Effect.fn.Return<ServerNpmRelease | null, ServerNpmReleaseError> {
    if (!feed.ok) return yield* new ServerNpmReleaseError({ reason: feed.reason });
    const url = latestReleaseManifestUrl(feed.url);
    return yield* Effect.gen(function* () {
      const response = yield* http.get(url);
      const finalUrl = response.url;
      if (finalUrl !== "" && !isSameReleaseFeedOrigin(finalUrl, feed.url)) {
        return yield* new ServerNpmReleaseError({
          reason: "The update feed redirected to an untrusted host.",
        });
      }
      if (response.status === 404) return null;
      if (response.status < 200 || response.status >= 300) {
        return yield* new ServerNpmReleaseError({
          reason: `The update feed returned HTTP ${response.status}.`,
        });
      }
      const text = yield* response.text;
      const metadata = parseLatestReleaseMetadata(text);
      if (metadata === undefined) {
        return yield* new ServerNpmReleaseError({
          reason: "The update feed returned invalid release metadata.",
        });
      }
      const matches =
        spec === "latest" ||
        (spec === "nightly"
          ? cliReleaseChannelOf(metadata.version) === "nightly"
          : metadata.version === spec);
      if (!matches) return null;
      return {
        version: metadata.version,
        ...(metadata.databaseMigration === undefined
          ? {}
          : { databaseMigration: metadata.databaseMigration }),
      } satisfies ServerNpmRelease;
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
      Effect.mapError((cause) =>
        isServerNpmReleaseError(cause)
          ? cause
          : new ServerNpmReleaseError({
              reason: "The update feed could not be reached.",
            }),
      ),
    );
  });

  const cache = yield* Cache.make({
    capacity: 32,
    timeToLive: Duration.minutes(1),
    lookup: Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      return yield* lookupFeed(spec);
    }),
  });
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t4code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make());
