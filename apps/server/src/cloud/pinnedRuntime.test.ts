// 职责：守护 pinnedRuntime 的运行时下载校验、断点续传、环境变量优先级、R2 优先回退与裁剪逻辑。
// 边界：本地临时目录与 mock HttpClient/ProcessRunner；不访问公网或真实 N9 用户数据。
// 不变量：N9_RELEASE_BASE_URL 严格按 readN9Env 优先于 N9CODE_RELEASE_BASE_URL；重定向劫持绝不回退，校验和不匹配（如认证页）允许回退并重验 HTTPS SHA256SUMS。
// oxlint-disable-next-line effecttsgo/node-builtin-import -- only Node can create the NTFS junction this test needs.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous writes keep a download on the test clock.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@n9tools/shared/HostProcess";
import {
  CLI_RELEASE_BASE_URL_ALIAS_ENV,
  CLI_RELEASE_BASE_URL_ENV,
  DEFAULT_MIRROR_RELEASE_FEED_URL,
  DEFAULT_RELEASE_FEED_URL,
  resolveReleaseBaseUrlEnv,
  resolveServerReleaseFeedCandidates,
} from "@n9tools/shared/cliRelease";
import * as fc from "fast-check";

import * as ProcessRunner from "../processRunner.ts";
import {
  ensurePinnedRuntimeInstalled,
  pinnedRuntimeCommand,
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  pointServicePathAtRuntime,
  type PinnedRuntimeProgress,
  prunePinnedRuntimes,
} from "./pinnedRuntime.ts";
import { SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

const version = "1.2.3";
const archiveName = `n9-${version}-linux-x64.tar.gz`;
const archiveBytes = new TextEncoder().encode("not really a tarball");
const archiveHex = (bytes: Uint8Array<ArrayBuffer>) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );
const validChecksums = archiveHex(archiveBytes).pipe(
  Effect.map((hex) => `${hex}  ${archiveName}\n`),
);
const releaseHttpClient = (checksums: string, requests: string[] = []) =>
  HttpClient.make((request) => {
    requests.push(request.url);
    const body = new URL(request.url).pathname.endsWith("/SHA256SUMS") ? checksums : archiveBytes;
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
  });
/** Archive writes that end within the step that makes them, so one clock adjust reaches the next wait. */
const syncWrites = (fs: FileSystem.FileSystem): FileSystem.FileSystem => ({
  ...fs,
  open: (filePath) =>
    fs.open(filePath, { flag: "w" }).pipe(
      Effect.map((file) => ({
        ...file,
        writeAll: (chunk) => Effect.sync(() => NodeFS.appendFileSync(filePath, chunk)),
        truncate: () => Effect.sync(() => NodeFS.truncateSync(filePath)),
      })),
    ),
});
/** Checks that what is unpacked is the release's archive, byte for byte. */
const unpackingRunner = (fs: FileSystem.FileSystem, path: Path.Path, archive: Uint8Array) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.sync(() =>
        assert.isTrue(NodeFS.readFileSync(input.args[1]!).equals(Buffer.from(archive))),
      ).pipe(Effect.andThen(extractingRunner(fs, path).run(input))),
  });
const extractingRunner = (fs: FileSystem.FileSystem, path: Path.Path, commands: string[] = []) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        commands.push(input.command);
        const targetIndex = input.args.indexOf("-C");
        const stagingDir = input.args[targetIndex + 1];
        if (input.command !== "tar" || stagingDir === undefined) {
          return yield* Effect.die(`unexpected command ${input.command}`);
        }
        yield* fs.writeFileString(path.join(stagingDir, "n9"), "#!/bin/sh\n").pipe(Effect.orDie);
        return {
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });

it.layer(NodeServices.layer)("ensurePinnedRuntimeInstalled", (it) => {
  it.effect("installs the verified release archive as the runtime executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-archive-" });
      const requests: string[] = [];
      const commands: string[] = [];
      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests),
        releaseBaseUrl: "http://127.0.0.1:4100/feed",
        runner: extractingRunner(fs, path, commands),
        validate: (staging) =>
          fs.exists(staging.entryPath).pipe(
            Effect.flatMap((exists) => (exists ? Effect.void : Effect.die("missing runtime"))),
            Effect.orDie,
          ),
      });
      assert.equal(paths.entryPath, path.join(paths.versionDir, "n9"));
      assert.deepEqual(pinnedRuntimeCommand(paths), { command: paths.entryPath, args: [] });
      assert.deepEqual(requests, [
        `http://127.0.0.1:4100/feed/v${version}/SHA256SUMS`,
        `http://127.0.0.1:4100/feed/v${version}/${archiveName}`,
      ]);
      assert.deepEqual(commands, ["tar"]);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.deepEqual(yield* fs.readDirectory(path.dirname(paths.versionDir)), [version]);
    }),
  );

  it.effect.each([
    { name: "body fails after the host answered", first: "body fails", honorsRange: true },
    {
      name: "body stalls and its resume ends early",
      first: "body stalls",
      honorsRange: true,
      shortResume: true,
    },
    { name: "body stalls on a host that ignores Range", first: "body stalls", honorsRange: false },
    { name: "response headers stall", first: "headers stall", honorsRange: true },
    {
      name: "whole body arrives and then stalls",
      first: "body stalls",
      honorsRange: true,
      wholeArchive: true,
    },
  ] as const)("resumes a release archive download when its $name", (row) =>
    Effect.gen(function* () {
      const { first, honorsRange } = row;
      const shortResume = "shortResume" in row;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-retry-body-" });
      const checksums = yield* validChecksums;
      const ranges: Array<string | undefined> = [];
      const checksumRanges: Array<string | undefined> = [];
      const progress: PinnedRuntimeProgress[] = [];
      const checksumsRequested = yield* Deferred.make<void>();
      const archiveRequested = yield* Deferred.make<void>();
      const shortResumeRequested = yield* Deferred.make<void>();
      const total = archiveBytes.length;
      const heldBytes = "wholeArchive" in row ? archiveBytes : archiveBytes.slice(0, 4);
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs: syncWrites(fs),
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          if (request.url.endsWith("/SHA256SUMS")) {
            checksumRanges.push(request.headers["range"]);
            const response = HttpClientResponse.fromWeb(request, new Response(checksums));
            if (checksumRanges.length > 1) return Effect.succeed(response);
            Deferred.doneUnsafe(checksumsRequested, Effect.void);
            // The checksums fail once after a prefix, which their retry must not resume from.
            const failingBody = Stream.concat(
              Stream.make(new TextEncoder().encode(checksums).slice(0, 8)),
              Stream.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.DecodeError({ request, response }),
                }),
              ),
            );
            return Effect.sleep("1 second").pipe(
              Effect.as<HttpClientResponse.HttpClientResponse>(
                Object.create(response, { stream: { value: failingBody } }),
              ),
            );
          }
          const range = request.headers["range"];
          ranges.push(range);
          if (ranges.length > 1) {
            const start = honorsRange ? Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0) : 0;
            // A short resume stops one byte early; the next retry asks for that byte.
            const end = shortResume && ranges.length === 2 ? total - 1 : total;
            const response = HttpClientResponse.fromWeb(
              request,
              start >= total
                ? new Response("", {
                    status: 416,
                    headers: { "content-range": `bytes */${total}` },
                  })
                : start > 0
                  ? new Response(archiveBytes.slice(start, end), {
                      status: 206,
                      headers: { "content-range": `bytes ${start}-${end - 1}/${total}` },
                    })
                  : new Response(archiveBytes, { headers: { "content-length": `${total}` } }),
            );
            if (end === total) return Effect.succeed(response);
            Deferred.doneUnsafe(shortResumeRequested, Effect.void);
            // An Effect stream keeps the body, and so the retry wait after it, on the test clock.
            const body = Stream.make(archiveBytes.slice(start, end));
            return Effect.sleep("1 second").pipe(
              Effect.as<HttpClientResponse.HttpClientResponse>(
                Object.create(response, { stream: { value: body } }),
              ),
            );
          }
          Deferred.doneUnsafe(archiveRequested, Effect.void);
          if (first === "headers stall") return Effect.never;
          const response = HttpClientResponse.fromWeb(
            request,
            new Response(archiveBytes, { headers: { "content-length": `${total}` } }),
          );
          const failingBody = Stream.concat(
            Stream.make(heldBytes),
            first === "body stalls"
              ? Stream.never
              : Stream.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.DecodeError({ request, response }),
                  }),
                ),
          );
          // TestClock follows the work a woken sleep starts, so one adjust reaches the retry wait.
          return Effect.sleep("1 second").pipe(
            Effect.as<HttpClientResponse.HttpClientResponse>(
              Object.create(response, { stream: { value: failingBody } }),
            ),
          );
        }),
        runner: unpackingRunner(fs, path, archiveBytes),
        validate: () => Effect.void,
        onProgress: (event) => progress.push(event),
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(checksumsRequested);
      yield* TestClock.adjust(Duration.seconds(3));
      yield* Deferred.await(archiveRequested);
      // The one-minute stall bound, then the first two-second retry backoff.
      yield* TestClock.adjust(Duration.seconds(first === "body fails" ? 3 : 63));
      if (shortResume) {
        yield* Deferred.await(shortResumeRequested);
        // Its one-second delay, then the second, four-second backoff.
        yield* TestClock.adjust(Duration.seconds(5));
      }
      const paths = yield* Fiber.join(install);
      assert.deepEqual(checksumRanges, [undefined, undefined]);
      assert.deepEqual(ranges, [
        undefined,
        first === "headers stall" ? undefined : `bytes=${heldBytes.length}-`,
        ...(shortResume ? [`bytes=${total - 1}-`] : []),
      ]);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.deepEqual(
        progress.findLast((event) => event.stage === "download"),
        {
          stage: "download",
          received: total,
          total,
        },
      );
    }),
  );

  it.effect("reconnects a trickling archive and resumes it past the retry budget", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-trickle-" });
      const slice = 128 * 1024;
      const archive = new Uint8Array(32 * slice);
      const total = archive.length;
      const ranges: Array<string | undefined> = [];
      const requested = yield* Deferred.make<void>();
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs: syncWrites(fs),
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          if (request.url.endsWith("/SHA256SUMS")) {
            return archiveHex(archive).pipe(
              Effect.map((hex) =>
                HttpClientResponse.fromWeb(request, new Response(`${hex}  ${archiveName}\n`)),
              ),
            );
          }
          ranges.push(request.headers["range"]);
          Deferred.doneUnsafe(requested, Effect.void);
          const start = Number(/^bytes=(\d+)-$/.exec(request.headers["range"] ?? "")?.[1] ?? 0);
          const response = HttpClientResponse.fromWeb(
            request,
            new Response(null, {
              status: start > 0 ? 206 : 200,
              headers:
                start > 0
                  ? { "content-range": `bytes ${start}-${total - 1}/${total}` }
                  : { "content-length": `${total}` },
            }),
          );
          // Every connection is slow: one 128 KiB slice each 20 seconds, never stalling.
          const slices = Array.from({ length: (total - start) / slice }, (_, index) =>
            archive.slice(start + index * slice, start + (index + 1) * slice),
          );
          const trickle = Stream.fromIterable(slices).pipe(
            Stream.mapEffect((bytes) => Effect.sleep("20 seconds").pipe(Effect.as(bytes))),
          );
          return Effect.succeed(Object.create(response, { stream: { value: trickle } }));
        }),
        runner: unpackingRunner(fs, path, archive),
        validate: () => Effect.void,
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(requested);
      yield* TestClock.adjust(Duration.minutes(15));
      const installed = yield* Fiber.join(install);
      assert.equal(yield* fs.readFileString(installed.sentinelPath), `${version}\n`);
      // Four slices per one-minute window, so eight connections, each resuming the last.
      assert.deepEqual(
        ranges,
        Array.from({ length: 8 }, (_, index) =>
          index === 0 ? undefined : `bytes=${index * 4 * slice}-`,
        ),
      );
    }),
  );

  it.effect("keeps a lengthless archive whose last window is slow", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-lengthless-" });
      const unit = 256 * 1024;
      const archive = new Uint8Array(32 * unit);
      const checksums = yield* archiveHex(archive).pipe(
        Effect.map((hex) => `${hex}  ${archiveName}\n`),
      );
      // A mirror without a length: 7.5 MiB in the first window, then 0.5 MiB across the
      // second one, which ends the stream right after it closes.
      const body = Stream.concat(
        Stream.make(archive.slice(0, 26 * unit)),
        Stream.concat(
          Stream.fromEffect(
            Effect.sleep("30 seconds").pipe(Effect.as(archive.slice(26 * unit, 28 * unit))),
          ),
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep("30 seconds").pipe(Effect.as(archive.slice(28 * unit, 30 * unit))),
            ),
            Stream.concat(
              Stream.fromEffect(
                Effect.sleep("30 seconds").pipe(Effect.as(archive.slice(30 * unit, 31 * unit))),
              ),
              Stream.fromEffect(
                Effect.sleep("30 seconds").pipe(Effect.as(archive.slice(31 * unit))),
              ),
            ),
          ),
        ),
      );
      const requested = yield* Deferred.make<void>();
      const progress: PinnedRuntimeProgress[] = [];
      let downloads = 0;
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs: syncWrites(fs),
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          if (request.url.endsWith("/SHA256SUMS")) {
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(checksums)));
          }
          downloads += 1;
          Deferred.doneUnsafe(requested, Effect.void);
          const response = HttpClientResponse.fromWeb(request, new Response(null));
          return Effect.succeed(Object.create(response, { stream: { value: body } }));
        }),
        runner: unpackingRunner(fs, path, archive),
        validate: () => Effect.void,
        onProgress: (event) => progress.push(event),
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(requested);
      yield* TestClock.adjust(Duration.seconds(30));
      yield* TestClock.adjust(Duration.minutes(4));
      const installed = yield* Fiber.join(install);
      assert.equal(yield* fs.readFileString(installed.sentinelPath), `${version}\n`);
      // A complete archive must not be thrown away and fetched again.
      assert.equal(downloads, 1);
      assert.deepEqual(
        progress.findLast((event) => event.stage === "download"),
        {
          stage: "download",
          received: archive.length,
          total: archive.length,
        },
      );
    }),
  );

  it.effect("refuses an archive whose checksum does not match the release", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-archive-bad-" });
      const commands: string[] = [];
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(`${"0".repeat(64)}  ${archiveName}\n`),
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate an unverified archive"),
      }).pipe(Effect.flip);
      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.equal(error.step, "verifying the N9 release archive checksum");
      assert.deepEqual(commands, []);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("validates a staging tree before atomically publishing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-runtime-test-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      let validatedDirectory = "";

      const installed = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: (staging) =>
          Effect.gen(function* () {
            validatedDirectory = staging.versionDir;
            assert.isFalse(yield* fs.exists(finalPaths.versionDir));
            assert.isTrue(yield* fs.exists(staging.entryPath));
          }).pipe(Effect.orDie),
      });

      assert.notEqual(validatedDirectory, finalPaths.versionDir);
      assert.deepEqual(installed, finalPaths);
      assert.isTrue(yield* fs.exists(finalPaths.entryPath));
      assert.equal(yield* fs.readFileString(finalPaths.sentinelPath), `${version}\n`);
    }),
  );

  it.effect("removes staging and leaves no final runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-runtime-test-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");

      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: () =>
          Effect.fail(new PinnedRuntimeInstallError({ step: "validating the staged runtime" })),
      }).pipe(Effect.flip);

      assert.isFalse(yield* fs.exists(finalPaths.versionDir));
      assert.deepEqual(
        (yield* fs.readDirectory(path.dirname(finalPaths.versionDir))).filter((entry) =>
          entry.startsWith(".staging-"),
        ),
        [],
      );
    }),
  );

  it.effect("replaces an incomplete pinned runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-runtime-repair-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(finalPaths.versionDir, { recursive: true });
      yield* fs.writeFileString(path.join(finalPaths.versionDir, "partial"), "incomplete\n");

      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      });

      assert.isFalse(yield* fs.exists(path.join(finalPaths.versionDir, "partial")));
      assert.isTrue(yield* fs.exists(finalPaths.entryPath));
    }),
  );
});

it.layer(NodeServices.layer)("pinned runtime feed trust", (it) => {
  it.effect("rejects an untrusted release feed host before any download", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-feed-trust-" });
      const requested: string[] = [];
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        releaseBaseUrl: "https://evil.example/n9",
        httpClient: HttpClient.make((request) => {
          requested.push(request.url);
          return Effect.die("untrusted host must not be requested");
        }),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      }).pipe(Effect.flip);
      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.equal(error.step, "validating the N9 release feed URL");
      assert.equal(error.downloadHost, "evil.example");
      assert.deepEqual(requested, []);
      assert.isFalse(yield* fs.exists(path.join(baseDir, "runtime", "versions")));
    }),
  );

  it.effect("fails closed when the feed redirects to another origin", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-feed-redirect-" });
      const commands: string[] = [];
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        releaseBaseUrl: "http://127.0.0.1:4100/feed",
        httpClient: HttpClient.make((request) => {
          const response = HttpClientResponse.fromWeb(
            request,
            new Response("moved", { status: 200 }),
          );
          return Effect.succeed(
            Object.create(response, {
              url: { value: "https://evil.example/feed/v1.2.3/SHA256SUMS" },
            }) as HttpClientResponse.HttpClientResponse,
          );
        }),
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.void,
      }).pipe(Effect.flip);
      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.include(error.step, "untrusted redirect");
      assert.equal(error.downloadHost, "evil.example");
      assert.deepEqual(commands, []);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect(
    "uses R2 mirror first by default, falls back to GitHub on non-security or checksum mismatch failures, and never falls back on redirect hijack",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checksums = yield* validChecksums;
        const mirrorOrigin = new URL(DEFAULT_MIRROR_RELEASE_FEED_URL).origin;
        const githubOrigin = new URL(DEFAULT_RELEASE_FEED_URL).origin;
        const runMode = (
          mode: "r2-ok" | "r2-404" | "r2-503" | "r2-missing-entry" | "r2-redirect" | "r2-bad-sum",
        ) =>
          Effect.gen(function* () {
            const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: `n9-mirror-${mode}-` });
            const requested: string[] = [];
            const saw503 = yield* Deferred.make<void>();
            const effect = ensurePinnedRuntimeInstalled({
              baseDir,
              version,
              fs,
              path,
              platform: "linux",
              arch: "x64",
              httpClient: HttpClient.make((request) => {
                requested.push(request.url);
                const isMirror = new URL(request.url).origin === mirrorOrigin;
                const isChecksums = new URL(request.url).pathname.endsWith("/SHA256SUMS");
                if (isMirror) {
                  if (mode === "r2-404") {
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
                    );
                  }
                  if (mode === "r2-503") {
                    Deferred.doneUnsafe(saw503, Effect.void);
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(request, new Response("down", { status: 503 })),
                    );
                  }
                  if (mode === "r2-missing-entry" && isChecksums) {
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(
                        request,
                        new Response(`${"a".repeat(64)}  other-archive.tar.gz\n`),
                      ),
                    );
                  }
                  if (mode === "r2-redirect") {
                    const response = HttpClientResponse.fromWeb(
                      request,
                      new Response("moved", { status: 200 }),
                    );
                    return Effect.succeed(
                      Object.create(response, {
                        url: { value: `https://evil.example/v${version}/SHA256SUMS` },
                      }) as HttpClientResponse.HttpClientResponse,
                    );
                  }
                  if (mode === "r2-bad-sum" && isChecksums) {
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(
                        request,
                        new Response(`${"0".repeat(64)}  ${archiveName}\n`),
                      ),
                    );
                  }
                }
                const body = isChecksums ? checksums : archiveBytes;
                return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
              }),
              runner: extractingRunner(fs, path),
              validate: () => Effect.void,
            });
            if (mode !== "r2-503") {
              const result = yield* effect.pipe(Effect.result);
              return { result, requested };
            }
            const fiber = yield* effect.pipe(Effect.result, Effect.forkScoped);
            yield* Deferred.await(saw503);
            yield* TestClock.adjust("14 seconds");
            return { result: yield* Fiber.join(fiber), requested };
          });

        const ok = yield* runMode("r2-ok");
        assert.isTrue(Result.isSuccess(ok.result));
        assert.deepEqual(ok.requested, [
          `${DEFAULT_MIRROR_RELEASE_FEED_URL}/v${version}/SHA256SUMS`,
          `${DEFAULT_MIRROR_RELEASE_FEED_URL}/v${version}/${archiveName}`,
        ]);

        for (const mode of ["r2-404", "r2-503", "r2-missing-entry"] as const) {
          const fallback = yield* runMode(mode);
          assert.isTrue(Result.isSuccess(fallback.result));
          assert.isTrue(fallback.requested.some((url) => url.startsWith(mirrorOrigin)));
          assert.deepEqual(
            fallback.requested.filter((url) => url.startsWith(githubOrigin)),
            [
              `${DEFAULT_RELEASE_FEED_URL}/download/v${version}/SHA256SUMS`,
              `${DEFAULT_RELEASE_FEED_URL}/download/v${version}/${archiveName}`,
            ],
          );
        }

        const redirect = yield* runMode("r2-redirect");
        assert.isTrue(Result.isFailure(redirect.result));
        if (Result.isFailure(redirect.result)) {
          assert.instanceOf(redirect.result.failure, PinnedRuntimeInstallError);
          assert.include(redirect.result.failure.step, "untrusted redirect");
        }
        assert.deepEqual(
          redirect.requested.filter((url) => url.startsWith(githubOrigin)),
          [],
        );

        const badSum = yield* runMode("r2-bad-sum");
        assert.isTrue(Result.isSuccess(badSum.result));
        assert.deepEqual(
          badSum.requested.filter((url) => url.startsWith(githubOrigin)),
          [
            `${DEFAULT_RELEASE_FEED_URL}/download/v${version}/SHA256SUMS`,
            `${DEFAULT_RELEASE_FEED_URL}/download/v${version}/${archiveName}`,
          ],
        );

        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-both-bad-" });
        const bothBad = yield* ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  new URL(request.url).pathname.endsWith("/SHA256SUMS")
                    ? `${"0".repeat(64)}  ${archiveName}\n`
                    : "<html>captive-portal</html>",
                ),
              ),
            ),
          ),
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
        }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(bothBad));
        if (Result.isFailure(bothBad)) {
          assert.instanceOf(bothBad.failure, PinnedRuntimeInstallError);
          assert.equal(bothBad.failure.step, "verifying the N9 release archive checksum");
        }
      }),
  );

  it("∀ (N9_RELEASE_BASE_URL, N9CODE_RELEASE_BASE_URL): readN9Env precedence and fail-closed validation", () => {
    const trustedPool = [
      DEFAULT_MIRROR_RELEASE_FEED_URL,
      DEFAULT_RELEASE_FEED_URL,
      "http://127.0.0.1:4100/feed",
    ];
    const untrustedPool = [
      "https://evil.example/feed",
      "http://download.berserkapi.com",
      "not-a-url",
    ];
    const blankPool = [undefined, "", "   \t  "];
    let sawPreferredOverrideFailClosed = false;
    let sawBlankPreferredOverridesLegacy = false;
    let sawLegacyFallback = false;
    let sawDefaultMirrorFirst = false;

    fc.assert(
      fc.property(
        fc.constantFrom(...trustedPool, ...untrustedPool, ...blankPool),
        fc.constantFrom(...trustedPool, ...untrustedPool, ...blankPool),
        (preferred, legacy) => {
          const envFeedUrl = resolveReleaseBaseUrlEnv({
            [CLI_RELEASE_BASE_URL_ALIAS_ENV]: preferred,
            [CLI_RELEASE_BASE_URL_ENV]: legacy,
          });
          const resolved = resolveServerReleaseFeedCandidates({ envFeedUrl });
          const legacyTrimmed = legacy?.trim() ?? "";
          if (preferred !== undefined) {
            const preferredTrimmed = preferred.trim();
            if (preferredTrimmed === "") {
              assert.isUndefined(envFeedUrl);
              assert.isTrue(resolved.ok);
              if (resolved.ok) {
                assert.isTrue(resolved.isDefault);
                assert.deepEqual(resolved.urls, [
                  DEFAULT_MIRROR_RELEASE_FEED_URL,
                  DEFAULT_RELEASE_FEED_URL,
                ]);
              }
              if (legacyTrimmed !== "") sawBlankPreferredOverridesLegacy = true;
              else sawDefaultMirrorFirst = true;
            } else {
              assert.equal(envFeedUrl, preferredTrimmed);
              if (untrustedPool.includes(preferredTrimmed)) {
                assert.isFalse(resolved.ok);
                sawPreferredOverrideFailClosed = true;
              } else {
                assert.isTrue(resolved.ok);
                if (resolved.ok) {
                  assert.isFalse(resolved.isDefault);
                  assert.equal(resolved.urls.length, 1);
                }
              }
            }
          } else if (legacyTrimmed !== "") {
            assert.equal(envFeedUrl, legacyTrimmed);
            sawLegacyFallback = true;
            if (untrustedPool.includes(legacyTrimmed)) {
              assert.isFalse(resolved.ok);
            } else {
              assert.isTrue(resolved.ok);
              if (resolved.ok) {
                assert.isFalse(resolved.isDefault);
                assert.equal(resolved.urls.length, 1);
              }
            }
          } else {
            assert.isUndefined(envFeedUrl);
            assert.isTrue(resolved.ok);
            if (resolved.ok) {
              assert.isTrue(resolved.isDefault);
              assert.deepEqual(resolved.urls, [
                DEFAULT_MIRROR_RELEASE_FEED_URL,
                DEFAULT_RELEASE_FEED_URL,
              ]);
              sawDefaultMirrorFirst = true;
            }
          }
        },
      ),
      { numRuns: 100 },
    );
    assert.isTrue(sawPreferredOverrideFailClosed);
    assert.isTrue(sawBlankPreferredOverridesLegacy);
    assert.isTrue(sawLegacyFallback);
    assert.isTrue(sawDefaultMirrorFirst);
  });
});

it.layer(NodeServices.layer)("prunePinnedRuntimes", (it) => {
  const lsofRunner = (stdout: string) =>
    ProcessRunner.ProcessRunner.of({
      run: () =>
        Effect.succeed({
          stdout,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    });

  const setup = Effect.fn(function* (versions: ReadonlyArray<string>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-pinned-prune-" });
    const versionsDir = path.join(baseDir, "runtime", "versions");
    const now = Duration.toMillis(Duration.days(1));
    yield* TestClock.setTime(now);
    const install = Effect.fn(function* (
      version: string,
      completed: "long ago" | "just now" | "never" = "long ago",
    ) {
      const directory = path.join(versionsDir, version);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "n9"), "");
      if (completed === "never") return;
      const sentinel = path.join(directory, ".install-complete");
      yield* fs.writeFileString(sentinel, `${version}\n`);
      const at = completed === "just now" ? now : 0;
      yield* fs.utimes(sentinel, at, at);
    });
    for (const version of versions) yield* install(version);
    return { baseDir, versionsDir, install };
  });

  it.effect("removes only completed runtimes nothing references", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir, install } = yield* setup([
        "1.0.0",
        "1.1.0",
        "1.2.0",
        "1.2.5",
        "1.3.0",
        "1.3.5",
        "1.4.0",
        "1.5.0",
        "2.0.0",
        "2.1.0",
      ]);
      // A downgrade another process installed but has not pointed anything at yet.
      yield* install("0.5.0", "just now");
      yield* install("1.0.1", "never");
      yield* install(".staging-abc", "never");
      yield* install(".pruned-0.8.0");
      yield* install("other", "never");
      yield* fs.symlink(path.join(versionsDir, "other"), path.join(versionsDir, "0.9.0"));
      const binDir = path.join(baseDir, "bin");
      const customBinDir = path.join(baseDir, "custom-bin");
      yield* fs.makeDirectory(binDir);
      yield* fs.makeDirectory(customBinDir);
      // Chained: the launcher reaches its runtime through a second link.
      yield* fs.symlink(path.join(versionsDir, "1.2.0", "n9"), path.join(baseDir, "alias-n9"));
      yield* fs.symlink(path.join(baseDir, "alias-n9"), path.join(binDir, "n9"));
      yield* fs.symlink(path.join(versionsDir, "1.2.5", "n9"), path.join(customBinDir, "n9"));
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "launchers"),
        `${path.join(customBinDir, "n9")}\n`,
      );
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "service-state.json"),
        JSON.stringify({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.4.0",
          update: { id: "u", fromVersion: "1.4.0", targetVersion: "1.5.0", status: "rolled-back" },
        }),
      );

      const removed = yield* prunePinnedRuntimes({
        baseDir,
        keep: ["2.0.0"],
        references: [`ExecStart=${path.join(versionsDir, "1.3.5", "n9")} __service-launcher`],
      }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner(`p42\nftxt\nn${path.join(versionsDir, "1.3.0", "n9")}\n`),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { N9CODE_INSTALL_BIN_DIR: binDir }),
      );

      // 1.2.0 is the default launcher, 1.2.5 a recorded one, 1.3.0 running, 1.3.5 in the unit,
      // 1.4.0 active, 1.5.0 the rolled-back target, 2.0.0 the caller's, 0.5.0 just installed.
      // Being newer than the caller's version does not keep 2.1.0.
      assert.deepEqual(removed.toSorted(), ["0.8.0", "1.0.0", "1.1.0", "2.1.0"]);
      // The launcher found on PATH is remembered for a service that cannot see it.
      assert.equal(
        yield* fs.readFileString(path.join(baseDir, "runtime", "launchers")),
        `${path.join(customBinDir, "n9")}\n\n${path.join(binDir, "n9")}\n`,
      );
      assert.deepEqual((yield* fs.readDirectory(versionsDir)).toSorted(), [
        ".staging-abc",
        "0.5.0",
        "0.9.0",
        "1.0.1",
        "1.2.0",
        "1.2.5",
        "1.3.0",
        "1.3.5",
        "1.4.0",
        "1.5.0",
        "2.0.0",
        "other",
      ]);
    }),
  );

  it.effect("keeps a recorded Windows shim target reached through a junction", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const root = yield* fs.makeTempDirectoryScoped();
      const alias = path.join(root, "alias");
      yield* Effect.promise(() => NodeFSP.symlink(baseDir, alias, "junction"));
      const shim = path.join(root, "n9.cmd");
      const target = path.join(alias, "runtime", "versions", "1.0.0", "n9.exe");
      yield* fs.writeFileString(path.join(versionsDir, "1.0.0", "n9.exe"), "");
      yield* fs.writeFileString(shim, `@echo off\r\n"${target}" %*`);
      yield* fs.writeFileString(path.join(baseDir, "runtime", "launchers"), `${shim}\r\n`);
      assert.isTrue(yield* fs.exists(target));

      yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("explorer.exe\n")),
        Effect.provideService(HostProcess.Environment, { USERPROFILE: root }),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );
      assert.isFalse(yield* fs.exists(path.join(versionsDir, "1.1.0")));
      assert.isTrue(yield* fs.exists(target));
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("matches a Windows shim whatever its casing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const shim = path.join(baseDir, "n9.cmd");
      yield* fs.writeFileString(
        shim,
        `@echo off\r\n"${path.join(versionsDir, "1.0.0", "n9.exe").toUpperCase()}" %*`,
      );
      yield* fs.writeFileString(path.join(baseDir, "runtime", "launchers"), `${shim}\n`);

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner("C:\\Windows\\explorer.exe\n"),
        ),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual(removed, ["1.1.0"]);
    }),
  );

  it.effect.each([
    { name: "the process list is unavailable", state: undefined, lsof: "" },
    { name: "the service state is unparseable", state: "{", lsof: "p1\nftxt\nn/sbin/launchd\n" },
  ])("keeps everything when $name", ({ state, lsof }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0"]);
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      if (state === null) yield* fs.makeDirectory(statePath);
      else if (state !== undefined) yield* fs.writeFileString(statePath, state);

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner(lsof)),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { N9CODE_INSTALL_BIN_DIR: baseDir }),
      );
      assert.deepEqual(removed, []);
      assert.deepEqual(yield* fs.readDirectory(versionsDir), ["1.0.0"]);
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps a runtime a process runs through a symlink",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
        const entry = path.join(versionsDir, "1.0.0", "n9");
        // Multicall coreutils (Ubuntu's uutils) refuse to run renamed, so copy Node instead.
        yield* fs.copyFile(process.execPath, entry);
        yield* fs.chmod(entry, 0o755);
        const link = path.join(baseDir, "n9");
        yield* fs.symlink(entry, link);
        // Its argv names only the link, as with `n9 serve` run from PATH. Removing the link after
        // spawning leaves the process's executable as the only reference.
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner.spawn(ChildProcess.make(link, ["-e", "setTimeout(() => {}, 30_000)"]));
        yield* fs.remove(link);

        const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { N9CODE_INSTALL_BIN_DIR: baseDir }),
          Effect.provide(ProcessRunner.layer),
        );
        assert.deepEqual(removed, ["1.1.0"]);
      }),
  );
});

it.layer(NodeServices.layer)("pointServicePathAtRuntime", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "points only a service child's PATH at its own runtime",
    () =>
      Effect.gen(function* () {
        const installedPath = "/home/user/.n9/runtime/versions/1.0.0:/usr/bin:/bin";
        const service = { PATH: installedPath, [SERVICE_LAUNCHER_CONTEXT_ENV]: "{}" };
        const foreground = { PATH: installedPath };
        for (const environment of [service, foreground]) {
          yield* pointServicePathAtRuntime("/home/user/.n9", "1.1.0").pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(HostProcess.Environment, environment),
          );
        }
        assert.equal(service.PATH, "/home/user/.n9/runtime/versions/1.1.0:/usr/bin:/bin");
        assert.equal(foreground.PATH, installedPath);
      }),
  );
});
