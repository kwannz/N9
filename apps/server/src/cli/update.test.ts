// 职责：守护 n9 CLI 更新解析、环境变量优先级、R2 优先回退、策略拒绝与 launcher 重定向逻辑。
// 边界：本地临时目录与 mock HttpClient/BootService；不访问公网或真实 N9 用户数据。
// 不变量：N9_RELEASE_BASE_URL 优先于 N9CODE_RELEASE_BASE_URL 且非受信 fail-closed；重定向劫持绝不回退其他源。
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ManagedUpdatesPolicy } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import {
  DEFAULT_MIRROR_RELEASE_FEED_URL,
  DEFAULT_RELEASE_FEED_URL,
  resolveDefaultReleaseFeedCandidates,
} from "@n9tools/shared/cliRelease";
import * as fc from "fast-check";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { afterEach, vi } from "vite-plus/test";
import * as BootService from "../cloud/bootService.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import {
  pinnedRuntimePaths,
  posixLauncherScript,
  prunePinnedRuntimes,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  repointLauncher,
  resolveMirrorVersion,
  resolveNewestVersion,
  resolveTrustedFeedVersion,
  resolveTrustedFeedVersionFromCandidates,
  runUpdate,
} from "./update.ts";

// lsof listing one process, so prune sees a process list in which no runtime is running.
const unrelatedLsof = ProcessRunner.ProcessRunner.of({
  run: () =>
    Effect.succeed({
      stdout: "p1\nftxt\nn/usr/bin/true\n",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

afterEach(() => vi.restoreAllMocks());

it.effect("authenticates each release page until the requested channel is found", () =>
  Effect.gen(function* () {
    const pages: string[] = [];
    const httpClient = HttpClient.make((request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(url.pathname, "/repos/kwannz/N9/releases");
      assert.equal(request.headers.accept, "application/vnd.github+json");
      assert.equal(request.headers.authorization, "Bearer gh-token");
      const page = url.searchParams.get("page") ?? "";
      pages.push(page);
      const tag_name = page === "1" ? "v1.2.4-preview.20260101.1" : "v1.2.3";
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([{ tag_name }])));
    });
    const version = yield* resolveNewestVersion("stable").pipe(
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "gh-token" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    assert.equal(version, "1.2.3");
    assert.deepStrictEqual(pages, ["1", "2"]);
  }),
);

it.effect("reads the newest version from the update feed file a mirror publishes", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const mirror = {
      organization: "Example Corp",
      feedUrl: "https://updates.example.com/n9code/?token=abc",
    };
    const resolve = (
      channel: "stable" | "nightly" | "preview",
      platform: NodeJS.Platform,
      arch: string,
      feed: string,
    ) =>
      resolveMirrorVersion(mirror, channel).pipe(
        Effect.map((version): string => version),
        Effect.catchTags({ CliUpdateError: (error) => Effect.succeed(`error: ${error.reason}`) }),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, arch),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requested.push(request.url);
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(feed)));
          }),
        ),
      );

    assert.equal(
      yield* resolve("stable", "darwin", "arm64", "version: 1.4.0\nfiles: []\n"),
      "1.4.0",
    );
    assert.equal(
      yield* resolve("nightly", "linux", "arm64", "version: '1.5.0-nightly.20261101.2'\n"),
      "1.5.0-nightly.20261101.2",
    );
    assert.deepStrictEqual(requested, [
      "https://updates.example.com/n9code/latest-mac.yml?token=abc",
      "https://updates.example.com/n9code/nightly-linux.yml?token=abc",
    ]);
    // A feed for the wrong track is not trusted to mean the requested one.
    assert.include(
      yield* resolve("stable", "win32", "x64", "version: 1.5.0-nightly.20261101.2\n"),
      "Could not read latest.yml from Example Corp's update mirror.",
    );
    assert.include(yield* resolve("preview", "win32", "x64", ""), "has no preview builds");
  }),
);

it.effect(
  "reads the newest stable version from latest-release.json and rejects untrusted redirects",
  () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const resolve = (feedUrl: string, response: () => HttpClientResponse.HttpClientResponse) =>
        resolveTrustedFeedVersion(feedUrl, "stable").pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              requested.push(request.url);
              return Effect.succeed(response());
            }),
          ),
        );
      const ok = yield* resolve("http://127.0.0.1:4100/n9", () =>
        HttpClientResponse.fromWeb(
          HttpClientRequest.get("http://127.0.0.1:4100/n9/latest-release.json"),
          Response.json({ version: "1.2.3", databaseMigration: 143 }),
        ),
      );
      assert.equal(ok, "1.2.3");
      assert.include(requested[0] ?? "", "/latest-release.json");

      const redirected = yield* resolveTrustedFeedVersion(
        "http://127.0.0.1:4100/n9",
        "stable",
      ).pipe(
        Effect.flip,
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const response = HttpClientResponse.fromWeb(
              request,
              Response.json({ version: "1.2.3" }),
            );
            return Effect.succeed(
              Object.create(response, {
                url: { value: "https://evil.example/latest-release.json" },
              }) as HttpClientResponse.HttpClientResponse,
            );
          }),
        ),
      );
      assert.include((redirected as { reason?: string }).reason ?? "", "untrusted host");

      const fallbackUrls: string[] = [];
      const fallback = yield* resolveTrustedFeedVersion("http://127.0.0.1:4100/n9", "stable").pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            fallbackUrls.push(request.url);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new URL(request.url).pathname.endsWith("/latest-release.json")
                  ? new Response("", { status: 404 })
                  : new Response("version: '1.2.4'\nfiles: []\n"),
              ),
            );
          }),
        ),
      );
      assert.equal(fallback, "1.2.4");
      assert.deepEqual(fallbackUrls, [
        "http://127.0.0.1:4100/n9/latest-release.json",
        "http://127.0.0.1:4100/n9/latest-linux.yml",
      ]);
    }),
);

it.layer(NodeServices.layer)("n9 update under a managed policy", (it) => {
  const runWithPolicy = (
    updates: ManagedUpdatesPolicy,
    input: { readonly channel?: "stable" | "nightly"; readonly requestedVersion?: string } = {},
    httpClient = HttpClient.make(() => Effect.die("unexpected release lookup")),
  ) =>
    runUpdate({
      baseDir: "/unused",
      logsDir: "/unused",
      databasePath: "/unused",
      serverRuntimeStatePath: "/unused",
      channel: input.channel,
      requestedVersion: input.requestedVersion,
      allowDowngrade: false,
      assumeYes: true,
    }).pipe(
      Effect.flip,
      Effect.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { updates },
          }),
          // Refusals happen before the update touches the network, the service, or a process.
          Layer.mock(BootService.BootService, {}),
          Layer.mock(ProcessRunner.ProcessRunner, {}),
          Layer.succeed(HttpClient.HttpClient, httpClient),
        ),
      ),
    );

  it.effect("refuses to update when updates are off", () =>
    Effect.gen(function* () {
      const error = yield* runWithPolicy({ mode: "off" });
      assert.equal(error.message, "Example Corp manages N9 updates.");
    }),
  );

  it.effect("refuses nightly releases when the policy disallows them", () =>
    Effect.gen(function* () {
      const byChannel = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { channel: "nightly" },
      );
      const byVersion = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { channel: "stable", requestedVersion: "1.2.0-nightly.20261028.1" },
      );
      for (const error of [byChannel, byVersion]) {
        assert.equal(
          error.message,
          "Example Corp manages N9 updates. Only stable releases can be installed.",
        );
      }
    }),
  );

  it.effect("looks for updates on the policy's mirror, never the public releases", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const error = yield* runWithPolicy(
        { mode: "auto", feedUrl: "https://updates.example.com/n9code" },
        { channel: "stable" },
        HttpClient.make((request) => {
          requested.push(new URL(request.url).origin);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }),
      );
      assert.include(error.message, "from Example Corp's update mirror");
      assert.deepStrictEqual(requested, ["https://updates.example.com"]);
    }),
  );
});

it.layer(NodeServices.layer)("n9 update launcher", (it) => {
  it.effect.each([
    { home: "the physical N9 home", symlinked: false },
    { home: "a symlink to the N9 home", symlinked: true },
  ])("updates the version a legacy symlink runs using $home", ({ symlinked }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-" });
      const home = path.join(root, "home");
      const alias = path.join(root, "home-link");
      const baseDir = symlinked ? alias : home;
      const oldExe = path.join(home, "runtime/versions/1.0.0/n9");
      const newExe = path.join(baseDir, "runtime/versions/2.0.0/n9");
      const launcher = path.join(root, "bin/n9");
      yield* fs.makeDirectory(home);
      if (symlinked) yield* fs.symlink(home, alias);
      for (const file of [oldExe, newExe]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.symlink(oldExe, launcher);
      const script = path.join(root, "bin/n9-script");
      yield* fs.writeFileString(script, posixLauncherScript(oldExe), { mode: 0o755 });
      yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${script}\n`);

      const repointed = yield* repointLauncher({
        launchedAs: launcher,
        baseDir,
        targetEntryPath: newExe,
      });

      // The legacy symlink becomes a launcher script.
      assert.deepStrictEqual(Option.getOrUndefined(repointed), launcher);
      for (const file of [launcher, script]) {
        assert.equal(yield* fs.readFileString(file), posixLauncherScript(newExe));
      }
      // Replaced, not written through.
      assert.equal(yield* fs.readFileString(oldExe), "");
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("repoints a recorded Windows launcher outside PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "home");
      const runtimeDir = path.join(baseDir, "runtime");
      const launcher = path.join(root, "custom bin", "n9.cmd");
      const launchedAs = path.join(runtimeDir, "versions", "1.0.0", "n9.exe");
      const targetEntryPath = path.join(runtimeDir, "versions", "2.0.0", "n9.exe");
      yield* fs.makeDirectory(runtimeDir, { recursive: true });
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, `@echo off\r\n"${launchedAs}" %*`);
      yield* fs.writeFileString(path.join(runtimeDir, "launchers"), `${launcher}\r\n`);
      // The shim on PATH runs the same runtime and moves with it.
      const onPath = path.join(root, "path bin", "n9.cmd");
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.writeFileString(onPath, `@echo off\r\n"${launchedAs}" %*`);
      // An edited shim is the user's own wrapper.
      const wrapper = path.join(root, "wrapper bin", "n9.cmd");
      const wrapped = `@echo off\r\nset N9_FLAG=1\r\n"${launchedAs}" %*`;
      yield* fs.makeDirectory(path.dirname(wrapper), { recursive: true });
      yield* fs.writeFileString(wrapper, wrapped);

      const repointed = yield* repointLauncher({ launchedAs, baseDir, targetEntryPath }).pipe(
        Effect.provideService(HostProcess.Environment, {
          PATH: `${path.dirname(wrapper)};${path.dirname(onPath)}`,
        }),
      );

      assert.equal(Option.getOrUndefined(repointed), onPath);
      for (const shim of [launcher, onPath]) {
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }
      assert.equal(yield* fs.readFileString(wrapper), wrapped);
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher written through the physical path of a linked home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(physicalVersions, { recursive: true });
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(physicalVersions, "1.0.0", "n9.exe");
        const targetEntryPath = path.join(linkedHome, "runtime", "versions", "2.0.0", "n9.exe");
        const shim = path.join(root, "bin", "n9.cmd");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: linkedHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher that names the home through a link",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(path.join(physicalVersions, "1.0.0"), { recursive: true });
        yield* fs.writeFileString(path.join(physicalVersions, "1.0.0", "n9.exe"), "");
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(linkedHome, "runtime", "versions", "1.0.0", "n9.exe");
        const targetEntryPath = path.join(physicalVersions, "2.0.0", "n9.exe");
        const shim = path.join(root, "bin", "n9.cmd");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: physicalHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "finds the script that ran this executable and rewrites it, keeping aliases and arguments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-" }),
        );
        // A quote and a space in the home path exercise the script's quoting.
        const home = path.join(root, "it's home");
        const entry = (version: string) => path.join(home, "runtime/versions", version, "n9");
        for (const version of ["1.0.0", "2.0.0"]) {
          yield* fs.makeDirectory(path.dirname(entry(version)), { recursive: true });
          yield* fs.writeFileString(entry(version), '#!/bin/sh\nprintf \'[%s]\\n\' "$0" "$@"\n', {
            mode: 0o755,
          });
        }
        const launcher = path.join(root, "bin/n9");
        const alias = path.join(root, "alias/n9");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.makeDirectory(path.dirname(alias), { recursive: true });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        yield* fs.symlink(launcher, alias);
        const repoint = (environment: Record<string, string>) =>
          repointLauncher({
            // The script execs by absolute path, so argv0 names the executable.
            launchedAs: entry("1.0.0"),
            baseDir: home,
            targetEntryPath: entry("2.0.0"),
          }).pipe(Effect.provideService(HostProcess.Environment, environment));

        assert.equal(
          Option.getOrUndefined(yield* repoint({ PATH: path.dirname(alias) })),
          launcher,
        );
        assert.equal(yield* fs.readLink(alias), launcher);
        const args = ["two words", "it's quoted", "", "*", "$HOME"];
        assert.equal(
          yield* spawner.string(ChildProcess.make(alias, args, { cwd: root })),
          [entry("2.0.0"), ...args].map((arg) => `[${arg}]\n`).join(""),
        );

        // Like the shell, a relative PATH entry resolves from the working directory, and a
        // script nobody can execute is passed over.
        const unrunnable = path.join(root, "unrunnable/n9");
        yield* fs.makeDirectory(path.dirname(unrunnable), { recursive: true });
        yield* fs.writeFileString(unrunnable, posixLauncherScript(entry("2.0.0")), { mode: 0o644 });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("2.0.0")), { mode: 0o755 });
        const relative = yield* repointLauncher({
          launchedAs: entry("2.0.0"),
          baseDir: home,
          targetEntryPath: entry("1.0.0"),
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: `${path.dirname(unrunnable)}:bin`,
          }),
          Effect.provideService(HostProcess.WorkingDirectory, root),
        );
        assert.equal(Option.getOrUndefined(relative), launcher);
        assert.equal(yield* fs.readFileString(unrunnable), posixLauncherScript(entry("2.0.0")));

        // An edited script is the user's own wrapper now.
        const edited = `${posixLauncherScript(entry("1.0.0"))}# mine\n`;
        yield* fs.writeFileString(launcher, edited);
        assert.isTrue(Option.isNone(yield* repoint({ PATH: path.dirname(launcher) })));
        assert.equal(yield* fs.readFileString(launcher), edited);

        const custom = path.join(root, "custom/bin/n9");
        yield* fs.makeDirectory(path.dirname(custom), { recursive: true });
        for (const command of [launcher, custom]) {
          yield* fs.writeFileString(command, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        }
        yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${launcher}\n${custom}\n`);
        yield* repoint({ PATH: path.dirname(launcher) });
        assert.equal(yield* fs.readFileString(custom), posixLauncherScript(entry("2.0.0")));
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each([
    { name: "no launcher records", recorded: undefined },
    { name: "an empty launcher record", recorded: "" },
    { name: "whole launcher records", recorded: "/opt/n9\n" },
    { name: "Windows launcher records", recorded: "C:\\n9.cmd\r\n" },
    // An interrupted append cut this record short.
    { name: "an unterminated launcher record", recorded: "/opt/t" },
    // Another process's append is cut short after n9 update reads the records.
    { name: "a record cut short after the read", recorded: "/opt/n9\n", cut: "/opt/t" },
  ])("keeps the runtime a repointed launcher off PATH points at with $name", ({ recorded, cut }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-" });
      yield* TestClock.setTime(Duration.toMillis(Duration.days(1)));
      for (const version of ["1.0.0", "2.0.0"]) {
        const directory = path.join(root, "runtime/versions", version);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "n9"), "");
        yield* fs.writeFileString(path.join(directory, ".install-complete"), `${version}\n`);
        yield* fs.utimes(path.join(directory, ".install-complete"), 0, 0);
      }
      if (recorded !== undefined) {
        yield* fs.writeFileString(path.join(root, "runtime/launchers"), recorded);
      }
      // A launcher in the N9 home itself, which neither PATH nor the default bin dir reaches.
      const launcher = path.join(root, "n9");
      yield* fs.symlink(path.join(root, "runtime/versions/1.0.0/n9"), launcher);

      const launchersFile = path.join(root, "runtime/launchers");
      yield* repointLauncher({
        launchedAs: launcher,
        baseDir: root,
        targetEntryPath: path.join(root, "runtime/versions/2.0.0/n9"),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            fs
              .readFileString(file, encoding)
              .pipe(
                Effect.tap(() =>
                  cut === undefined || file !== launchersFile
                    ? Effect.void
                    : fs.writeFileString(file, cut, { flag: "a" }),
                ),
              ),
        }),
      );
      // A later server start prunes with no idea how this machine launches n9.
      const removed = yield* prunePinnedRuntimes({ baseDir: root, keep: [] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, unrelatedLsof),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );

      assert.deepStrictEqual(removed, ["1.0.0"]);
      assert.equal(
        yield* readPosixLauncherTarget(launcher),
        path.join(root, "runtime/versions/2.0.0/n9"),
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("leaves a plain copy or a foreign symlink alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-" });
      const newExe = path.join(root, "runtime/versions/2.0.0/n9");
      const copy = path.join(root, "copy/n9");
      const foreign = path.join(root, "foreign/n9");
      const elsewhere = path.join(root, "elsewhere/n9");
      const otherHome = path.join(root, "other/runtime/versions/1.0.0/n9");
      const otherLauncher = path.join(root, "other/bin/n9");
      for (const file of [newExe, copy, elsewhere, otherHome]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(foreign), { recursive: true });
      yield* fs.symlink(elsewhere, foreign);
      yield* fs.makeDirectory(path.dirname(otherLauncher), { recursive: true });
      yield* fs.symlink(otherHome, otherLauncher);

      for (const launchedAs of [copy, foreign, otherLauncher, undefined]) {
        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: root,
          targetEntryPath: newExe,
        });
        assert.equal(repointed._tag, "None", launchedAs ?? "undefined");
      }
      assert.equal(yield* fs.readLink(foreign), elsewhere);
      assert.equal(yield* fs.readLink(otherLauncher), otherHome);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("finds the launcher a bare command name resolved to on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-" });
      const launcher = path.join(root, "bin/n9");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, "", { mode: 0o755 });

      const bare = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "n9"),
        Effect.provideService(HostProcess.Environment, {
          PATH: [path.join(root, "missing"), path.join(root, "bin")].join(delimiter),
        }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const relative = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "./bin/n9"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const absent = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "n9"),
        Effect.provideService(HostProcess.Environment, { PATH: path.join(root, "missing") }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );

      assert.equal(bare, launcher);
      assert.equal(relative, launcher);
      assert.equal(absent, undefined);
    }),
  );
});

it.layer(NodeServices.layer)("n9 update checks the database before switching", (it) => {
  const preflightOutput = (stdout: string, code = 0) => ({
    stdout,
    stderr: code === 0 ? "" : "Unknown command: __service-preflight",
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  });
  const blockedReason = "This database has migrations that n9@0.1.8 does not know: 79_example.";

  it.effect.each([
    {
      name: "installs an older target that accepts this database",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "ready", version: "0.1.8", launcherProtocol: 3 }),
      ),
      failure: undefined,
    },
    {
      name: "refuses an older target the database is too new for",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "blocked", version: "0.1.8", reason: blockedReason }),
      ),
      failure: blockedReason,
    },
    {
      name: "refuses an older target too old to check the database",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput("", 1),
      failure:
        "N9 0.1.8 could not confirm it supports this database (its check exited with code 1), so N9 did not switch to it.",
    },
    {
      // Newer builds keep accepting the current launcher protocol, which may drop 3.
      name: "checks a newer target with the current launcher protocol",
      targetVersion: "99.0.0",
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      preflight: preflightOutput(
        JSON.stringify({
          status: "ready",
          version: "99.0.0",
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }),
      ),
      failure: undefined,
    },
  ])("$name", ({ targetVersion, launcherProtocol, preflight, failure }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-" });
      const databasePath = path.join(baseDir, "userdata", "statev2.sqlite");
      const runtime = pinnedRuntimePaths(path, baseDir, targetVersion, "linux");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${targetVersion}\n`);
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: false,
          current: false,
          unitPath: path.join(baseDir, "n9.service"),
          logPath: path.join(baseDir, "boot-service.log"),
        }),
      });
      const preflightArgs: Array<ReadonlyArray<string>> = [];
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) => {
          if (input.args?.includes("__service-preflight") === true) {
            preflightArgs.push(input.args);
            return Effect.succeed(preflight);
          }
          // A target's --version always answers, whatever its database support.
          return input.args?.includes("--version") === true
            ? Effect.succeed(preflightOutput(`n9 v${targetVersion}\n`))
            : unrelatedLsof.run(input);
        },
      });

      const exit = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath,
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: targetVersion,
        allowDowngrade: true,
        assumeYes: true,
      }).pipe(
        Effect.exit,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected release lookup")),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      assert.equal(error?.message, failure);
      assert.equal(Exit.isSuccess(exit), failure === undefined);
      assert.deepEqual(preflightArgs, [
        [
          "__service-preflight",
          "--database-path",
          databasePath,
          "--launcher-protocol",
          String(launcherProtocol),
        ],
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );

  it.effect("does not blame GH_TOKEN when a custom release base URL answers 401", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-mirror-401-" });
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: false,
          current: false,
          unitPath: path.join(baseDir, "n9.service"),
          logPath: path.join(baseDir, "boot-service.log"),
        }),
      });

      const error = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: "99.0.0",
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                assert.isUndefined(request.headers.authorization);
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("Unauthorized", { status: 401 }),
                  ),
                );
              }),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.notInclude(error.message, "GitHub rejected");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "",
        GH_TOKEN: "gh-secret",
        N9CODE_RELEASE_BASE_URL: "http://127.0.0.1:9/n9",
      }),
    ),
  );

  it.effect("fails closed on an untrusted feed URL before network or service calls", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-untrusted-" });
      const requested: string[] = [];
      const error = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: "99.0.0",
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(BootService.BootService, {}),
            Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                requested.push(request.url);
                return Effect.die("untrusted feed must not be requested");
              }),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      assert.include(error.message, "trusted HTTPS");
      assert.deepEqual(requested, []);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "",
        N9CODE_RELEASE_BASE_URL: "https://evil.example/n9",
      }),
    ),
  );

  it.effect(
    "prefers N9_RELEASE_BASE_URL over valid N9CODE_RELEASE_BASE_URL and fails closed when untrusted",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-env-precedence-" });
        const requested: string[] = [];
        const error = yield* runUpdate({
          baseDir,
          logsDir: baseDir,
          databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
          serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
          channel: undefined,
          requestedVersion: "99.0.0",
          allowDowngrade: false,
          assumeYes: true,
        }).pipe(
          Effect.flip,
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(BootService.BootService, {}),
              Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
              ManagedPolicy.layerTest(),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) => {
                  requested.push(request.url);
                  return Effect.die("untrusted N9_RELEASE_BASE_URL must not be requested");
                }),
              ),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        assert.include(error.message, "trusted HTTPS");
        assert.deepEqual(requested, []);
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.Environment, {
          PATH: "",
          N9_RELEASE_BASE_URL: "https://evil.example/n9",
          N9CODE_RELEASE_BASE_URL: "http://127.0.0.1:4100/n9",
        }),
      ),
  );

  it.effect(
    "resolves default stable candidates R2-first with safe GitHub fallback and rejects absent nightly",
    () =>
      Effect.gen(function* () {
        const mirrorOrigin = new URL(DEFAULT_MIRROR_RELEASE_FEED_URL).origin;
        const githubOrigin = new URL(DEFAULT_RELEASE_FEED_URL).origin;
        const seen = {
          match: false,
          mismatch: false,
          notFound: false,
          error: false,
          redirect: false,
        };

        const modes = fc.sample(
          fc.constantFrom("match", "mismatch", "404", "503", "redirect-hijack"),
          { numRuns: 40 },
        );

        for (const mode of modes) {
          const requested: string[] = [];
          const exit = yield* resolveTrustedFeedVersionFromCandidates(
            resolveDefaultReleaseFeedCandidates(),
            "stable",
          ).pipe(
            Effect.exit,
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Architecture, "x64"),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                requested.push(request.url);
                const isMirror = new URL(request.url).origin === mirrorOrigin;
                if (isMirror) {
                  if (mode === "match") {
                    seen.match = true;
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(request, Response.json({ version: "1.3.0" })),
                    );
                  }
                  if (mode === "mismatch") {
                    seen.mismatch = true;
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(
                        request,
                        Response.json({ version: "1.3.0-nightly.20261214.1" }),
                      ),
                    );
                  }
                  if (mode === "404") {
                    seen.notFound = true;
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
                    );
                  }
                  if (mode === "503") {
                    seen.error = true;
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(request, new Response("down", { status: 503 })),
                    );
                  }
                  seen.redirect = true;
                  const response = HttpClientResponse.fromWeb(
                    request,
                    Response.json({ version: "1.3.0" }),
                  );
                  return Effect.succeed(
                    Object.create(response, {
                      url: { value: "https://evil.example/latest-release.json" },
                    }) as HttpClientResponse.HttpClientResponse,
                  );
                }
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, Response.json({ version: "1.3.0" })),
                );
              }),
            ),
          );
          const mirrorHits = requested.filter((url) => new URL(url).origin === mirrorOrigin);
          const githubHits = requested.filter((url) => new URL(url).origin === githubOrigin);
          assert.isAbove(mirrorHits.length, 0);
          if (mode === "match") {
            assert.isTrue(Exit.isSuccess(exit));
            if (Exit.isSuccess(exit)) {
              assert.deepEqual(exit.value, {
                version: "1.3.0",
                feedUrl: DEFAULT_MIRROR_RELEASE_FEED_URL,
              });
            }
            assert.deepEqual(githubHits, []);
          } else if (mode === "redirect-hijack") {
            assert.isTrue(Exit.isFailure(exit));
            assert.deepEqual(githubHits, []);
          } else {
            assert.isTrue(Exit.isSuccess(exit));
            if (Exit.isSuccess(exit)) {
              assert.deepEqual(exit.value, {
                version: "1.3.0",
                feedUrl: DEFAULT_RELEASE_FEED_URL,
              });
            }
            assert.equal(githubHits.length, 1);
          }
        }
        assert.deepEqual(seen, {
          match: true,
          mismatch: true,
          notFound: true,
          error: true,
          redirect: true,
        });

        const nightlyRequests: string[] = [];
        const nightlyError = yield* resolveTrustedFeedVersionFromCandidates(
          resolveDefaultReleaseFeedCandidates(),
          "nightly",
        ).pipe(
          Effect.flip,
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Architecture, "x64"),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              nightlyRequests.push(request.url);
              if (request.url.endsWith("/latest-release.json")) {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, Response.json({ version: "1.3.0" })),
                );
              }
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
              );
            }),
          ),
        );
        assert.include(nightlyError.message, "invalid release metadata");
        assert.deepEqual(nightlyRequests, [
          `${DEFAULT_MIRROR_RELEASE_FEED_URL}/latest-release.json`,
          `${DEFAULT_RELEASE_FEED_URL}/latest/download/latest-release.json`,
        ]);
      }),
  );

  it.effect("uses R2 first and falls back to GitHub in runUpdate default mode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-update-default-mirror-" });
      const requested: string[] = [];
      const mirrorOrigin = new URL(DEFAULT_MIRROR_RELEASE_FEED_URL).origin;
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: false,
          current: false,
          unitPath: path.join(baseDir, "n9.service"),
          logPath: path.join(baseDir, "boot-service.log"),
        }),
      });
      yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: "stable",
        requestedVersion: undefined,
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                requested.push(request.url);
                if (new URL(request.url).origin === mirrorOrigin) {
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
                  );
                }
                if (request.url.endsWith("/latest-release.json")) {
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(request, Response.json({ version: "99.0.0" })),
                  );
                }
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
                );
              }),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      assert.deepEqual(requested, [
        `${DEFAULT_MIRROR_RELEASE_FEED_URL}/latest-release.json`,
        `${DEFAULT_MIRROR_RELEASE_FEED_URL}/latest-linux.yml`,
        `${DEFAULT_RELEASE_FEED_URL}/latest/download/latest-release.json`,
        `${DEFAULT_RELEASE_FEED_URL}/download/v99.0.0/SHA256SUMS`,
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );
});
