#!/usr/bin/env node
// 职责：发布门禁。发布前核对成品内 app-update.yml 的更新地址形态与内置 Berserk 网关在线，发布后核对线上 latest*.yml 可解析且版本一致。
// 边界：只读成品与公开 Feed；不改写产物，不发布。规则在此独立陈述，不复用构建脚本的归一化函数，以免同错同过。
// 不变量：GitHub Feed 必须是 /releases/latest/download；取不到 app-update.yml 或清单不可解析时一律失败。
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { fromYaml } from "@n9tools/shared/schemaYaml";

import { BERSERK_GATEWAY_ORIGIN } from "../packages/contracts/src/berserkOrigin.ts";

const APP_UPDATE_FILE = "app-update.yml";
const LIVE_MANIFESTS = ["latest.yml", "latest-mac.yml", "latest-linux.yml"] as const;
const GITHUB_UPDATER_PATH = /^\/[^/]+\/[^/]+\/releases\/latest\/download\/?$/u;

const decodeManifest = Schema.decodeEffect(
  fromYaml(
    Schema.Struct({
      version: Schema.NonEmptyString,
      files: Schema.NonEmptyArray(
        Schema.Struct({ url: Schema.NonEmptyString, sha512: Schema.NonEmptyString }),
      ),
    }),
  ),
);

class DesktopUpdateFeedError extends Schema.TaggedError<DesktopUpdateFeedError>()(
  "DesktopUpdateFeedError",
  { subject: Schema.String, problem: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return `${this.subject}: ${this.problem}`;
  }
}

/** Why an app carrying this app-update.yml could never update itself, or `null` when it can. */
export function appUpdateYmlProblem(raw: string): string | null {
  const field = (name: string) =>
    new RegExp(`^${name}:[ \\t]*(.+)$`, "mu")
      .exec(raw)?.[1]
      ?.trim()
      .replace(/^(['"])(.*)\1$/u, "$2");
  if (field("provider") !== "generic") return "the update provider is not generic";
  const url = URL.parse(field("url") ?? "");
  if (url === null) return "the update URL is missing or malformed";
  if (url.protocol !== "https:") return `the update URL is not HTTPS: ${url.origin}`;
  if (url.hostname === "github.com" && !GITHUB_UPDATER_PATH.test(url.pathname)) {
    return `GitHub serves no update manifests under ${url.pathname}; expected /<owner>/<repo>/releases/latest/download`;
  }
  return null;
}

const runText = Effect.fn("verifyReleaseFeed.runText")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(ChildProcess.make(command, args, { cwd }));
});

const readPackagedAppUpdateYml = Effect.fn("verifyReleaseFeed.readPackagedAppUpdateYml")(function* (
  artifact: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-feed-" });
  if (artifact.endsWith(".zip")) {
    return yield* runText(
      "unzip",
      ["-p", artifact, `*/Contents/Resources/${APP_UPDATE_FILE}`],
      cwd,
    );
  }
  if (artifact.endsWith(".AppImage")) {
    yield* runText(artifact, ["--appimage-extract", `resources/${APP_UPDATE_FILE}`], cwd);
    return yield* fs.readFileString(path.join(cwd, "squashfs-root", "resources", APP_UPDATE_FILE));
  }
  // The NSIS installer wraps the app in its own 7z archive.
  yield* runText("7z", ["e", "-y", artifact, "$PLUGINSDIR/app-64.7z"], cwd);
  return yield* runText("7z", ["e", "-so", "app-64.7z", `resources/${APP_UPDATE_FILE}`], cwd);
});

const verifyArtifacts = Effect.fn("verifyReleaseFeed.verifyArtifacts")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const artifacts = (yield* fs.readDirectory(directory)).filter((name) =>
    /\.(?:zip|AppImage|exe)$/u.test(name),
  );
  if (artifacts.length === 0) {
    return yield* new DesktopUpdateFeedError({
      subject: directory,
      problem: "no .zip, .AppImage or .exe to check",
    });
  }
  for (const name of artifacts) {
    const raw = yield* readPackagedAppUpdateYml(path.resolve(directory, name)).pipe(
      Effect.scoped,
      Effect.mapError(
        (cause) =>
          new DesktopUpdateFeedError({
            subject: name,
            problem: `could not read the packaged ${APP_UPDATE_FILE}`,
            cause,
          }),
      ),
    );
    const problem = appUpdateYmlProblem(raw);
    if (problem !== null) return yield* new DesktopUpdateFeedError({ subject: name, problem });
    yield* Console.log(`${name}: ${raw.trim().split("\n").join(", ")}`);
  }
});

const verifyLiveManifest = Effect.fn("verifyReleaseFeed.verifyLiveManifest")(function* (
  feedUrl: string,
  file: string,
  version: string,
) {
  const url = `${feedUrl.replace(/\/+$/u, "")}/${file}`;
  const text = yield* HttpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.mapError(
      (cause) => new DesktopUpdateFeedError({ subject: url, problem: "could not be read", cause }),
    ),
  );
  const manifest = yield* decodeManifest(text).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopUpdateFeedError({ subject: url, problem: "is not an update manifest", cause }),
    ),
  );
  if (manifest.version !== version) {
    return yield* new DesktopUpdateFeedError({
      subject: url,
      problem: `offers ${manifest.version}, not ${version}`,
    });
  }
  yield* Console.log(`${url}: ${manifest.version}`);
});

const verifyLiveFeed = Effect.fn("verifyReleaseFeed.verifyLiveFeed")(function* (
  feedUrl: string,
  version: string,
) {
  yield* Effect.forEach(LIVE_MANIFESTS, (file) => verifyLiveManifest(feedUrl, file, version), {
    discard: true,
  });
});

const decodeGatewaySettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literal(0),
      data: Schema.Struct({ registration_enabled: Schema.Boolean }),
    }),
  ),
);

/** Why this answer to `/api/v1/settings/public` is not the Berserk sign-in API, or null when it is. */
export const gatewaySettingsProblem = (status: number, body: string): string | null => {
  if (status !== 200) return `answered HTTP ${status}`;
  return decodeGatewaySettings(body)._tag === "Some" ? null : "is not the sign-in API's settings";
};

// 0.3.4 to 0.5.0 each shipped a default gateway that stopped answering, and nothing noticed
// until users could not sign in. A release now needs the address it bakes in to answer.
const verifyGateway = Effect.fn("verifyReleaseFeed.verifyGateway")(function* (origin: string) {
  const read = (path: string) =>
    HttpClient.get(`${origin}${path}`).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (text) => ({ status: response.status, text })),
      ),
      Effect.mapError(
        (cause) =>
          new DesktopUpdateFeedError({
            subject: `${origin}${path}`,
            problem: "could not be reached",
            cause,
          }),
      ),
    );
  const settings = yield* read("/api/v1/settings/public");
  const problem = gatewaySettingsProblem(settings.status, settings.text);
  if (problem !== null) {
    return yield* new DesktopUpdateFeedError({
      subject: `${origin}/api/v1/settings/public`,
      problem,
    });
  }
  const page = yield* read("/device");
  if (page.status !== 200) {
    return yield* new DesktopUpdateFeedError({
      subject: `${origin}/device`,
      problem: `answered HTTP ${page.status}, so browser sign-in has no page`,
    });
  }
  yield* Console.log(`${origin}: sign-in API and browser sign-in page answer`);
});

const artifacts = Command.make(
  "artifacts",
  { directory: Argument.String("directory") },
  ({ directory }) => verifyArtifacts(directory),
).pipe(Command.withDescription("Check the update URL packed into built desktop artifacts."));

const live = Command.make(
  "live",
  { feedUrl: Flag.String("feed-url"), version: Flag.String("version") },
  ({ feedUrl, version }) =>
    // GitHub can serve the previous release's redirect for a short while after publishing.
    verifyLiveFeed(feedUrl, version).pipe(
      Effect.tapError((error) => Console.warn(error.message)),
      Effect.retry({ schedule: Schedule.spaced("10 seconds"), times: 12 }),
    ),
).pipe(Command.withDescription("Check that the published manifests parse and offer a version."));

const gateway = Command.make(
  "gateway",
  { origin: Flag.String("origin").pipe(Flag.withDefault(BERSERK_GATEWAY_ORIGIN)) },
  ({ origin }) =>
    // A restart on Berserk's side should not fail a release; an address that is gone should.
    verifyGateway(origin).pipe(
      Effect.tapError((error) => Console.warn(error.message)),
      Effect.retry({ schedule: Schedule.spaced("10 seconds"), times: 6 }),
    ),
).pipe(Command.withDescription("Check that the Berserk gateway this build signs in to answers."));

const command = Command.make("verify-release-feed").pipe(
  Command.withDescription("Release gate for the desktop app's update feed."),
  Command.withSubcommands([artifacts, live, gateway]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain,
  );
}
