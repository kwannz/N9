// 职责：把 Claude Code / Codex 的 npm 平台原生包装入 N9 自管目录：来自随包归档，或厂商脚本不可用时现下载。
// 边界与依赖：不需要系统 Node、npm 或 sudo，也不运行包内脚本；进度与取消由 VendorCliInstallation 持有。
// 核心不变量：先校验 sha512 与归档条目再解压；先就位版本目录，最后才原子切换启动器。
// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest.
import { cliArchiveTarCommand } from "@n9tools/shared/cliRelease";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { compareSemverVersions } from "@n9tools/shared/semver";
import { BUNDLED_CLAUDE_ARCHIVE, BUNDLED_CLAUDE_MANIFEST } from "@n9tools/shared/vendorCliInstall";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeCrypto from "node:crypto";

import { managedCliDirectory } from "./ManagedCliDirectory.ts";
import { hasUnsafeTarEntries } from "./managedRelease.ts";

const REGISTRY = "https://registry.npmjs.org";
const NPM_CLIS = {
  claudeAgent: { packageName: "@anthropic-ai/claude-code", binary: "claude", label: "Claude Code" },
  codex: { packageName: "@openai/codex", binary: "codex", label: "Codex" },
} as const;
type NpmCliDriver = keyof typeof NPM_CLIS;

const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const METADATA_TIMEOUT = "30 seconds";
const DOWNLOAD_TIMEOUT = "45 minutes";
const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u));
const isVersion = Schema.is(Version);
const LatestPackage = Schema.Struct({
  version: Version,
  optionalDependencies: Schema.Record(Schema.String, Schema.String),
});
const PlatformPackage = Schema.Struct({
  dist: Schema.Struct({
    tarball: Schema.String,
    integrity: Schema.String.check(Schema.isPattern(/^sha512-[A-Za-z0-9+/]{86}==$/u)),
  }),
});

const BundledPackage = Schema.fromJsonString(
  Schema.Struct({ version: Version, integrity: PlatformPackage.fields.dist.fields.integrity }),
);
const decodeBundledPackage = Schema.decodeEffect(BundledPackage);

class NpmCliInstallError extends Schema.TaggedError<NpmCliInstallError>()("NpmCliInstallError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}

interface NpmCliInstallProgress {
  readonly phase: "downloading" | "extracting";
  readonly downloadedBytes: number;
  readonly totalBytes: number | null;
}

/**
 * The registry package holding this platform's native binary. Both vendors list one per platform as
 * an optional dependency, as a plain version or an `npm:<name>@<version>` alias.
 */
export function platformPackage(
  packageName: string,
  optionalDependencies: Readonly<Record<string, string>>,
  host: { readonly platform: string; readonly arch: string; readonly musl: boolean },
): { readonly name: string; readonly version: string } | null {
  const base = `${packageName}-${host.platform}-${host.arch}`;
  const key = [...(host.musl ? [`${base}-musl`] : []), base].find((name) =>
    Object.hasOwn(optionalDependencies, name),
  );
  if (key === undefined) return null;
  const spec = optionalDependencies[key]!;
  const alias = /^npm:(@[a-z0-9-]+\/[a-z0-9-]+)@(.+)$/u.exec(spec);
  const name = alias?.[1] ?? key;
  const version = alias?.[2] ?? spec;
  return isVersion(version) ? { name, version } : null;
}

/** npm's own cmd-shim text, which spawning code recognizes and replaces with the executable. */
export const windowsLauncher = (relativeExecutable: string) =>
  [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    `"%dp0%\\${relativeExecutable}" %*`,
    "",
  ].join("\r\n");

export const make = Effect.fn("NpmCliInstall.make")(function* (options: {
  readonly baseDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const musl = platform === "linux" && (yield* HostProcess.LinuxLibc) === "musl";
  const executableSuffix = platform === "win32" ? ".exe" : "";

  const readPackage = <A>(name: string, version: string, schema: Schema.Codec<A, unknown>) =>
    http.get(`${REGISTRY}/${name}/${version}`).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      Effect.timeout(METADATA_TIMEOUT),
    );

  const runTar = Effect.fn("NpmCliInstall.runTar")(function* (args: ReadonlyArray<string>) {
    const child = yield* spawner.spawn(
      ChildProcess.make(cliArchiveTarCommand(platform, environment), args, { stdin: "ignore" }),
    );
    const [output, , exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.runDrain),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (Number(exitCode) !== 0) {
      return yield* new NpmCliInstallError({ detail: "Could not unpack the download." });
    }
    return output;
  }, Effect.scoped);

  /** Points the launcher at the new executable; the old one keeps working until the rename. */
  const activate = Effect.fn("NpmCliInstall.activate")(function* (
    binary: string,
    executable: string,
  ) {
    const directory = managedCliDirectory(path, options.baseDir);
    yield* fs.makeDirectory(directory, { recursive: true });
    const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: `.${binary}-` });
    const staged = path.join(staging, binary);
    if (platform === "win32") {
      yield* fs.writeFileString(staged, windowsLauncher(path.relative(directory, executable)));
      yield* fs.rename(staged, path.join(directory, `${binary}.cmd`));
    } else {
      yield* fs.symlink(executable, staged);
      yield* fs.rename(staged, path.join(directory, binary));
    }
  }, Effect.scoped);

  /** Checks and unpacks a verified archive in `staging`, then switches the launcher to it. */
  const unpack = Effect.fn("NpmCliInstall.unpack")(function* (input: {
    readonly driver: NpmCliDriver;
    readonly version: string;
    readonly archive: string;
    readonly staging: string;
  }) {
    const { binary, label } = NPM_CLIS[input.driver];
    const root = path.join(options.baseDir, "tools", "npm", input.driver);
    const unpacked = path.join(input.staging, "unpacked");
    yield* fs.makeDirectory(unpacked);
    const names = yield* runTar(["-tzf", input.archive]);
    const details = yield* runTar(["-tvzf", input.archive]);
    if (hasUnsafeTarEntries(names, details)) {
      return yield* new NpmCliInstallError({
        detail: `The ${label} download contains unsafe files. Nothing was installed.`,
      });
    }
    yield* runTar(["-xzf", input.archive, "-C", unpacked]);

    // Claude Code ships one binary; Codex ships its release layout under vendor/<target>.
    const packageDirectory = path.join(unpacked, "package");
    const relativeDirectory =
      input.driver === "claudeAgent"
        ? "package"
        : path.join(
            "package",
            "vendor",
            (yield* fs.readDirectory(path.join(packageDirectory, "vendor")))[0] ?? "",
            "bin",
          );
    const relativeExecutable = path.join(relativeDirectory, `${binary}${executableSuffix}`);
    if (!(yield* fs.exists(path.join(unpacked, relativeExecutable)))) {
      return yield* new NpmCliInstallError({
        detail: `The ${label} download has no executable for this computer.`,
      });
    }

    yield* Effect.gen(function* () {
      const destination = path.join(root, input.version);
      yield* fs.remove(destination, { recursive: true, force: true });
      // Windows Defender can hold a new executable open for a moment.
      yield* fs.rename(unpacked, destination).pipe(
        Effect.retry({
          times: platform === "win32" ? 10 : 0,
          schedule: Schedule.spaced("100 millis"),
        }),
      );
      yield* activate(binary, path.join(destination, relativeExecutable));
      for (const entry of yield* fs.readDirectory(root)) {
        if (entry === input.version || entry.startsWith(".")) continue;
        yield* fs
          .remove(path.join(root, entry), { recursive: true, force: true })
          .pipe(Effect.ignore);
      }
    }).pipe(Effect.uninterruptible);
  });

  const install = Effect.fn("NpmCliInstall.install")(
    function* (
      driver: NpmCliDriver,
      onProgress: (progress: NpmCliInstallProgress) => Effect.Effect<void>,
    ) {
      const { packageName, label } = NPM_CLIS[driver];
      const latest = yield* readPackage(packageName, "latest", LatestPackage);
      const target = platformPackage(packageName, latest.optionalDependencies, {
        platform,
        arch,
        musl,
      });
      if (target === null) {
        return yield* new NpmCliInstallError({
          detail: `npm has no ${label} for ${platform}-${arch}.`,
        });
      }
      const { dist } = yield* readPackage(target.name, target.version, PlatformPackage);
      if (!dist.tarball.startsWith(`${REGISTRY}/`)) {
        return yield* new NpmCliInstallError({
          detail: `npm listed the ${label} download on an unexpected server.`,
        });
      }

      const root = path.join(options.baseDir, "tools", "npm", driver);
      yield* fs.makeDirectory(root, { recursive: true });
      const staging = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: ".install-" });
      const archive = path.join(staging, "package.tgz");

      const response = yield* http
        .get(dist.tarball)
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const declaredBytes = Number(response.headers["content-length"]);
      const totalBytes =
        Number.isSafeInteger(declaredBytes) && declaredBytes > 0 ? declaredBytes : null;
      const hash = NodeCrypto.createHash("sha512");
      let downloadedBytes = 0;
      let lastProgressAt = 0;
      yield* response.stream.pipe(
        Stream.tap((chunk) =>
          Effect.gen(function* () {
            downloadedBytes += chunk.byteLength;
            if (downloadedBytes > MAX_ARCHIVE_BYTES) {
              return yield* new NpmCliInstallError({
                detail: `The ${label} download is larger than expected.`,
              });
            }
            hash.update(chunk);
            const now = yield* Clock.currentTimeMillis;
            if (now - lastProgressAt < 250) return;
            lastProgressAt = now;
            yield* onProgress({ phase: "downloading", downloadedBytes, totalBytes });
          }),
        ),
        Stream.run(fs.sink(archive, { flag: "wx", mode: 0o600 })),
        Effect.timeout(DOWNLOAD_TIMEOUT),
      );
      if (`sha512-${hash.digest("base64")}` !== dist.integrity) {
        return yield* new NpmCliInstallError({
          detail: `The ${label} download failed its integrity check. Nothing was installed.`,
        });
      }

      yield* onProgress({ phase: "extracting", downloadedBytes, totalBytes });
      yield* unpack({ driver, version: target.version, archive, staging });
    },
    Effect.scoped,
    Effect.mapError((cause) =>
      cause._tag === "NpmCliInstallError"
        ? cause
        : new NpmCliInstallError({
            detail:
              cause._tag === "HttpClientError" || cause._tag === "TimeoutError"
                ? "The npm download did not work either. Check your internet connection, then try again."
                : "The npm download did not work either. Check disk space, then try again.",
            cause,
          }),
    ),
  );

  /**
   * Installs the Claude Code that ships with N9, without a download. A newer copy N9 fetched since
   * stays; an older one is replaced, so updating N9 updates it too. True when it installed one.
   */
  const installBundled = Effect.fn("NpmCliInstall.installBundled")(function* (
    resourcesPath: string,
  ) {
    const manifest = path.join(resourcesPath, BUNDLED_CLAUDE_MANIFEST);
    if (!(yield* fs.exists(manifest))) return false;
    const bundled = yield* fs.readFileString(manifest).pipe(Effect.flatMap(decodeBundledPackage));
    const root = path.join(options.baseDir, "tools", "npm", "claudeAgent");
    yield* fs.makeDirectory(root, { recursive: true });
    const launcher = path.join(
      managedCliDirectory(path, options.baseDir),
      platform === "win32" ? "claude.cmd" : "claude",
    );
    // `exists` follows the launcher's link, so a launcher whose target is gone counts as missing.
    const installed = (yield* fs.exists(launcher))
      ? (yield* fs.readDirectory(root)).filter(isVersion)
      : [];
    if (installed.some((version) => compareSemverVersions(version, bundled.version) >= 0)) {
      return false;
    }
    const archive = path.join(resourcesPath, BUNDLED_CLAUDE_ARCHIVE);
    const hash = NodeCrypto.createHash("sha512");
    yield* fs
      .stream(archive)
      .pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))));
    if (`sha512-${hash.digest("base64")}` !== bundled.integrity) {
      return yield* new NpmCliInstallError({
        detail: "The Claude Code that ships with N9 failed its integrity check.",
      });
    }
    const staging = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: ".install-" });
    yield* unpack({ driver: "claudeAgent", version: bundled.version, archive, staging });
    return true;
  }, Effect.scoped);

  return { install, installBundled };
});
export type NpmCliInstall = Effect.Success<ReturnType<typeof make>>["install"];
