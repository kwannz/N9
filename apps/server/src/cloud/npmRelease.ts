// 职责：解析最新版本与迁移号，优先读取受信 Generic HTTPS Feed 的 latest-release.json，兼容旧 npm 回退。
// 边界：输出保持 ServerNpmRelease 契约不变；不改 wire 形状，不落盘、不执行发布。
// 不变量：Feed URL 必须通过受信校验，响应重定向不得跨域；非受信/非法/篡改元数据 fail-closed。
import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t4tools/contracts";
import {
  CLI_RELEASE_BASE_URL_ENV,
  cliReleaseChannelOf,
  isSameReleaseFeedOrigin,
  latestReleaseManifestUrl,
  npmReleaseDatabaseMigration,
  parseLatestReleaseMetadata,
  resolveServerReleaseFeed,
} from "@t4tools/shared/cliRelease";
import * as HostProcess from "@t4tools/shared/HostProcess";
import { resolveCommandPath } from "@t4tools/shared/shell";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient } from "effect/http";

import * as ProcessRunner from "../processRunner.ts";

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/));
const Manifest = Schema.Struct({ version: Version, t4code: Schema.optionalKey(Schema.Unknown) });
// npm prints a bare version string when the release has no `t4code` field.
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Manifest, Schema.Tuple([Manifest]), Version])),
);
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.String }) })),
);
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

function toRelease(spec: string, json: string) {
  const decoded = Option.getOrUndefined(decodeManifest(json));
  const manifest =
    typeof decoded === "string"
      ? { version: decoded }
      : decoded && ("version" in decoded ? decoded : decoded[0]);
  if (!manifest || (spec !== "latest" && spec !== "nightly" && manifest.version !== spec)) {
    return Effect.fail(
      new ServerNpmReleaseError({ reason: "npm returned invalid release metadata." }),
    );
  }
  const databaseMigration = npmReleaseDatabaseMigration(manifest);
  return Effect.succeed({
    version: manifest.version,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
  });
}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const http = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;

  const lookupFeed = Effect.fn("NpmRelease.lookupFeed")(function* (
    spec: string,
  ): Effect.fn.Return<ServerNpmRelease | null | undefined, ServerNpmReleaseError> {
    const feed = resolveServerReleaseFeed({
      envFeedUrl: environment[CLI_RELEASE_BASE_URL_ENV],
    });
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
      // A feed without the manifest falls back to the legacy npm lookup.
      if (response.status === 404) return undefined;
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

  const lookupPublic = Effect.fn("NpmRelease.lookupPublic")(function* (spec: string) {
    const unreachable = new ServerNpmReleaseError({
      reason: "npm is not installed and the public npm registry could not be reached.",
    });
    const json = yield* Effect.gen(function* () {
      const response = yield* http.get(`https://registry.npmjs.org/t4/${spec}`);
      if (response.status === 404) return Option.none<string>();
      if (response.status < 200 || response.status >= 300) return yield* unreachable;
      return Option.some(yield* response.text);
    }).pipe(
      Effect.timeout(Duration.seconds(15)),
      Effect.mapError(() => unreachable),
    );
    return Option.isNone(json) ? null : yield* toRelease(spec, json.value);
  });
  // npm loads the whole package history per lookup, so a burst of specs must not spawn one each.
  const npmPermits = yield* Semaphore.make(2);
  const lookupNpm = Effect.fn("NpmRelease.lookupNpm")(function* (spec: string) {
    // Without npm there is no configured registry to honor, so use the public one.
    const npmPath = yield* resolveCommandPath("npm");
    if (npmPath === null) return yield* lookupPublic(spec);
    const output = yield* npmPermits
      .withPermits(1)(
        runner.run({
          command: npmPath,
          // Named fields keep the output small; the full package document grows with every release.
          args: ["view", "--global", "--json", `t4@${spec}`, "version", "t4code"],
          timeout: Duration.seconds(15),
          maxOutputBytes: 256 * 1024,
        }),
      )
      .pipe(
        Effect.tapError((error) =>
          Effect.logInfo("npm release lookup failed", { tag: error._tag }),
        ),
        Effect.mapError(
          () => new ServerNpmReleaseError({ reason: "npm could not complete the lookup." }),
        ),
      );
    if (output.timedOut || output.stdoutTruncated || output.stdoutInvalidUtf8) {
      return yield* new ServerNpmReleaseError({ reason: "npm returned an incomplete response." });
    }
    if (output.code !== 0) {
      const error = Option.getOrUndefined(decodeError(output.stdout));
      if (error?.error.code === "E404") return null;
      yield* Effect.logInfo("npm release lookup failed", {
        exitCode: output.code,
        npmErrorCode: error?.error.code,
      });
      return yield* new ServerNpmReleaseError({ reason: "npm could not read release metadata." });
    }
    return yield* toRelease(spec, output.stdout);
  });
  const cache = yield* Cache.make({
    capacity: 32,
    timeToLive: Duration.minutes(1),
    lookup: Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      const fromFeed = yield* lookupFeed(spec);
      if (fromFeed !== undefined) return fromFeed;
      return yield* lookupNpm(spec);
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

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(ProcessRunner.layer));
