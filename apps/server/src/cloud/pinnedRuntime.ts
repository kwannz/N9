// 职责：从受信 Generic HTTPS 静态更新源下载、校验并原子安装锁定版本的 t4 运行时。
// 边界：只依赖受信 Feed、SHA256SUMS 与本地文件系统；不访问 GitHub API，不使用 PAT。
// 不变量：Feed URL 必须通过集中信任校验；响应重定向不得跨出受信 origin；校验失败绝不发布运行时。
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  CLI_RELEASE_CHECKSUMS_FILE,
  DEFAULT_RELEASE_FEED_URL,
  cliArchiveFileName,
  cliArchivePlatformKey,
  cliArchiveTarCommand,
  cliReleaseAssetUrl,
  type CliArchivePlatformKey,
  isSameReleaseFeedOrigin,
  parseChecksums,
  resolveConfiguredReleaseFeedUrl,
  resolveTrustedReleaseFeedUrl,
} from "@n9tools/shared/cliRelease";

import * as HostProcess from "@n9tools/shared/HostProcess";
import * as HttpObservability from "@n9tools/shared/httpObservability";

import * as ProcessRunner from "../processRunner.ts";
import { windowsPowerShellPath } from "@n9tools/shared/windowsSystem";
import {
  isExactServiceVersion,
  parseServiceState,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_STATE_FILE,
} from "./serviceProtocol.ts";

const PINNED_RUNTIME_DIR = "runtime";
const PINNED_RUNTIME_INSTALL_TIMEOUT = Duration.minutes(10);
const PINNED_RUNTIME_DOWNLOAD_STALL_TIMEOUT = Duration.minutes(1);
// A trickling connection never stalls, so the stall bound alone let one bad path run at
// 9-17 KB/s for 14 minutes. Under this rate across a window, the attempt reconnects and
// resumes by Range, on a fresh path more often than not.
const PINNED_RUNTIME_DOWNLOAD_RATE_WINDOW_MILLIS = Duration.toMillis(Duration.seconds(60));
const PINNED_RUNTIME_DOWNLOAD_MINIMUM_BYTES_PER_WINDOW = 3 * 1024 * 1024;
const TRICKLE_DESCRIPTION = "download stayed below the minimum throughput";
const PINNED_RUNTIME_ARCHIVE_FILE = "t4-runtime-archive";
// Separate layers share one install lock across this process.
const pinnedRuntimeInstallLock = Semaphore.makeUnsafe(1);

export interface PinnedRuntimePaths {
  readonly versionDir: string;
  readonly entryPath: string;
  readonly sentinelPath: string;
}

export function pinnedRuntimeCommand(paths: PinnedRuntimePaths): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
} {
  return { command: paths.entryPath, args: [] };
}

export function pinnedRuntimeVersionsDir(path: Path.Path, baseDir: string): string {
  return path.join(baseDir, PINNED_RUNTIME_DIR, "versions");
}

export function pinnedRuntimePaths(
  path: Path.Path,
  baseDir: string,
  version: string,
  platform: NodeJS.Platform,
): PinnedRuntimePaths {
  const versionDir = path.join(pinnedRuntimeVersionsDir(path, baseDir), version);
  return {
    versionDir,
    entryPath: path.join(versionDir, platform === "win32" ? "t4.exe" : "t4"),
    sentinelPath: path.join(versionDir, ".install-complete"),
  };
}

export class PinnedRuntimeInstallError extends Schema.TaggedError<PinnedRuntimeInstallError>()(
  "PinnedRuntimeInstallError",
  {
    step: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    stdoutLength: Schema.optional(Schema.Number),
    stderrLength: Schema.optional(Schema.Number),
    httpStatus: Schema.optional(Schema.Number),
    downloadHost: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.exitCode === undefined
      ? `Pinned runtime install failed while ${this.step}.`
      : `Pinned runtime install failed while ${this.step} (exit code ${this.exitCode}).`;
  }
}

export class PinnedRuntimePreflightBlockedError extends Schema.TaggedError<PinnedRuntimePreflightBlockedError>()(
  "PinnedRuntimePreflightBlockedError",
  {
    version: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

const isPinnedRuntimeInstallError = Schema.is(PinnedRuntimeInstallError);

export type PinnedRuntimeProgress =
  | { readonly stage: "download"; readonly received: number; readonly total: number | undefined }
  | { readonly stage: "verify" | "extract" | "validate" | "cached" };

/** Tar writes the executable before native packages; only a validated install gets a sentinel. */

interface PinnedRuntimeInstallInput {
  readonly baseDir: string;
  readonly version: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly runner: ProcessRunner.ProcessRunner["Service"];
  readonly validate: (
    paths: PinnedRuntimePaths,
  ) => Effect.Effect<void, PinnedRuntimeInstallError | PinnedRuntimePreflightBlockedError>;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly httpClient: HttpClient.HttpClient;
  readonly releaseBaseUrl?: string | undefined;
  readonly githubToken?: string | undefined;
  /** Policy/build configured mirror may use any HTTPS host; runtime env stays on the trusted allowlist. */
  readonly allowAnyHttpsFeedHost?: boolean | undefined;
  /** Reuse a cached runtime only while the release source still lists it, as a policy mirror does. */
  readonly requirePublishedRelease?: boolean;
  readonly onProgress?: (progress: PinnedRuntimeProgress) => void;
}

// GitHub release downloads intermittently answer 5xx during incidents; a retry usually lands.
const DOWNLOAD_RETRY = { times: 3, schedule: Schedule.exponential("2 seconds") } as const;

const isTransientDownloadFailure = (
  error: HttpClientError.HttpClientError | Cause.TimeoutError | PinnedRuntimeInstallError,
): boolean => {
  if (isPinnedRuntimeInstallError(error)) return false;
  // A slow link stalls past the bound and then recovers; the retry resumes from the bytes held.
  if (error._tag === "TimeoutError") return true;
  // Body bytes are read raw, so a DecodeError is a body that failed after the host answered.
  if (error.reason._tag === "DecodeError") return true;
  const status = error.response?.status;
  return status !== undefined && (status >= 500 || status === 429 || status === 408);
};

// Each trickle reconnect keeps the bytes it held, so a genuinely slow link still finishes
// instead of spending the retry budget meant for failures.
const isTrickle = (
  error: HttpClientError.HttpClientError | Cause.TimeoutError | PinnedRuntimeInstallError,
): boolean =>
  !isPinnedRuntimeInstallError(error) &&
  error._tag !== "TimeoutError" &&
  error.reason._tag === "DecodeError" &&
  error.reason.description === TRICKLE_DESCRIPTION;

const CONTENT_RANGE = /^bytes (\d+)-\d+\/(\d+|\*)$/;

const concatChunks = (
  chunks: ReadonlyArray<Uint8Array>,
  length: number,
): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const fetchReleaseAsset = Effect.fn("cloud.pinned_runtime.fetch_release_asset")(function* (
  httpClient: HttpClient.HttpClient,
  url: string,
  trustedBaseUrl: string,
  step: string,
  // Only a digest-checked asset resumes; anything else restarts at byte 0 on each retry.
  resume: boolean,
  onProgress?: (progress: PinnedRuntimeProgress) => void,
  headers?: Readonly<Record<string, string>>,
) {
  // Bytes from earlier attempts outlive the retry so a stalled download resumes with Range.
  let chunks: Array<Uint8Array> = [];
  let received = 0;
  // Bound stalls and unusable trickles while holding the install lock; a transfer that keeps
  // receiving bytes at a usable rate finishes regardless of its total duration.
  return yield* Effect.suspend(() => {
    if (!resume) {
      chunks = [];
      received = 0;
    }
    let request = HttpClientRequest.get(url);
    if (headers !== undefined) {
      request = HttpClientRequest.setHeaders(request, headers);
    }
    if (received > 0) {
      request = HttpClientRequest.setHeader(request, "range", `bytes=${received}-`);
    }
    return httpClient.execute(request);
  }).pipe(
    // A resume answered 416 has nothing after the held bytes to send; the archive
    // checksum decides whether they are the whole file.
    Effect.filterOrElse(
      (response) => received > 0 && response.status === 416,
      HttpClientResponse.filterStatusOk,
    ),
    Effect.timeout(PINNED_RUNTIME_DOWNLOAD_STALL_TIMEOUT),
    Effect.flatMap(
      Effect.fn(function* (response) {
        const finalUrl = response.url;
        if (finalUrl !== "" && !isSameReleaseFeedOrigin(finalUrl, trustedBaseUrl)) {
          return yield* new PinnedRuntimeInstallError({
            step: `${step} (untrusted redirect)`,
            httpStatus: response.status,
            downloadHost: URL.parse(finalUrl)?.host,
          });
        }
        if (response.status === 416) return concatChunks(chunks, received);
        const contentRange =
          response.status === 206
            ? CONTENT_RANGE.exec(response.headers["content-range"] ?? "")
            : null;
        if (response.status === 206 && Number(contentRange?.[1]) !== received) {
          chunks = [];
          received = 0;
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "partial content does not resume the bytes already received",
            }),
          });
        }
        // Reconnecting a trickle only helps when the held bytes carry over.
        const checkThroughput = resume && (contentRange !== null || received === 0);
        if (contentRange === null) {
          chunks = [];
          received = 0;
        }
        const length = Number(
          contentRange === null ? response.headers["content-length"] : contentRange[2],
        );
        const total = Number.isFinite(length) && length > 0 ? length : undefined;
        onProgress?.({ stage: "download", received, total });
        const attemptStart = received;
        // The window starts at the first byte, so the retry backoff is not charged to the link.
        let windowStart: number | undefined;
        let windowBytes = 0;
        let slowWindow = false;
        yield* response.stream.pipe(
          Stream.timeoutOrElse({
            duration: PINNED_RUNTIME_DOWNLOAD_STALL_TIMEOUT,
            orElse: () => Stream.fail(new Cause.TimeoutError()),
          }),
          Stream.runForEach((chunk) =>
            Effect.gen(function* () {
              chunks.push(chunk);
              received += chunk.byteLength;
              onProgress?.({ stage: "download", received, total });
              // Only a lengthless response can end on a chunk that closes a slow window
              // with nothing left to send, so its verdict waits for the next byte.
              let trickled = slowWindow;
              slowWindow = false;
              const now = yield* Clock.currentTimeMillis;
              windowStart ??= now;
              windowBytes += chunk.byteLength;
              if (
                checkThroughput &&
                now - windowStart >= PINNED_RUNTIME_DOWNLOAD_RATE_WINDOW_MILLIS
              ) {
                const slow = windowBytes < PINNED_RUNTIME_DOWNLOAD_MINIMUM_BYTES_PER_WINDOW;
                windowStart = now;
                windowBytes = 0;
                if (slow) {
                  if (total === undefined) slowWindow = true;
                  else if (received < total) trickled = true;
                }
              }
              if (!trickled) return;
              return yield* new HttpClientError.HttpClientError({
                reason: new HttpClientError.DecodeError({
                  request: response.request,
                  response,
                  description: TRICKLE_DESCRIPTION,
                }),
              });
            }),
          ),
        );
        // A server may end a 206 before the declared total; a retry asks for the rest.
        if (
          resume &&
          contentRange !== null &&
          total !== undefined &&
          received > attemptStart &&
          received < total
        ) {
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "partial content ended before the declared total",
            }),
          });
        }
        if (total === undefined && received > 0) {
          onProgress?.({ stage: "download", received, total: received });
        }
        return concatChunks(chunks, received);
      }),
    ),
    Effect.retry({ while: isTrickle }),
    Effect.retry({ ...DOWNLOAD_RETRY, while: isTransientDownloadFailure }),
    Effect.mapError((cause) =>
      isPinnedRuntimeInstallError(cause)
        ? cause
        : new PinnedRuntimeInstallError({
            step: cause._tag === "TimeoutError" ? `${step} (timed out)` : step,
            httpStatus:
              HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
                ? cause.reason.response.status
                : undefined,
            downloadHost: URL.parse(
              HttpClientError.isHttpClientError(cause) ? cause.request.url : url,
            )?.host,
            cause,
          }),
    ),
    // A mirror's query can sign the download under any name, such as a token or signature.
    HttpObservability.redactingEveryUrlParam,
  );
});

const fetchNamedReleaseAsset = Effect.fn("cloud.pinned_runtime.fetch_named_release_asset")(
  function* (
    input: PinnedRuntimeInstallInput,
    feedBaseUrl: string,
    fileName: string,
    step: string,
    resume: boolean,
    onProgress?: (progress: PinnedRuntimeProgress) => void,
  ) {
    return yield* fetchReleaseAsset(
      input.httpClient,
      cliReleaseAssetUrl(input.version, fileName, feedBaseUrl),
      feedBaseUrl,
      step,
      resume,
      onProgress,
    );
  },
);

const downloadArchive = Effect.fn("cloud.pinned_runtime.download_archive")(function* (
  input: PinnedRuntimeInstallInput,
  feedBaseUrl: string,
) {
  const platformKey = cliArchivePlatformKey(input.platform, input.arch);
  if (platformKey === undefined) {
    return yield* new PinnedRuntimeInstallError({
      step: `selecting an N9 release archive for ${input.platform}-${input.arch}`,
    });
  }
  input.onProgress?.({ stage: "download", received: 0, total: undefined });
  const { fileName, expected } = yield* publishedArchive(input, feedBaseUrl, platformKey);
  const archive = yield* fetchNamedReleaseAsset(
    input,
    feedBaseUrl,
    fileName,
    "downloading the N9 release archive",
    true,
    input.onProgress,
  );
  input.onProgress?.({ stage: "verify" });
  const digest = yield* Effect.tryPromise({
    try: () => crypto.subtle.digest("SHA-256", archive),
    catch: (cause) =>
      new PinnedRuntimeInstallError({ step: "verifying the N9 release archive", cause }),
  });
  if (Hex.encode(new Uint8Array(digest)) !== expected) {
    return yield* new PinnedRuntimeInstallError({
      step: "verifying the N9 release archive checksum",
    });
  }
  return archive;
});

const installFromArchive = Effect.fn("cloud.pinned_runtime.install_archive")(function* (
  input: PinnedRuntimeInstallInput,
  stagingDir: string,
  archive: Uint8Array,
) {
  const { fs, path } = input;
  const archivePath = path.join(stagingDir, PINNED_RUNTIME_ARCHIVE_FILE);
  yield* fs
    .writeFile(archivePath, archive)
    .pipe(
      Effect.mapError(
        (cause) => new PinnedRuntimeInstallError({ step: "writing the N9 release archive", cause }),
      ),
    );
  input.onProgress?.({ stage: "extract" });
  const extractStep = "extracting the N9 release archive";
  // Strip the archive's stem directory so the executable lands at <versionDir>/t4.
  yield* input.runner
    .run({
      command: cliArchiveTarCommand(input.platform, process.env),
      args: ["-xf", archivePath, "-C", stagingDir, "--strip-components=1"],
      timeout: PINNED_RUNTIME_INSTALL_TIMEOUT,
    })
    .pipe(
      Effect.mapError((cause) => new PinnedRuntimeInstallError({ step: extractStep, cause })),
      Effect.filterOrFail(
        (result) => result.code === 0,
        (result) =>
          new PinnedRuntimeInstallError({
            step: extractStep,
            exitCode: Number(result.code),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
      ),
    );
  yield* fs.remove(archivePath, { force: true }).pipe(Effect.ignore);
});

/** The release's archive for this machine and its checksum; fails when the release lists none. */
const publishedArchive = Effect.fn("cloud.pinned_runtime.published_archive")(function* (
  input: PinnedRuntimeInstallInput,
  feedBaseUrl: string,
  platformKey: CliArchivePlatformKey,
) {
  const fileName = cliArchiveFileName(input.version, platformKey);
  const checksumsBytes = yield* fetchNamedReleaseAsset(
    input,
    feedBaseUrl,
    CLI_RELEASE_CHECKSUMS_FILE,
    "downloading the N9 release checksums",
    false,
  );
  const checksums = parseChecksums(new TextDecoder().decode(checksumsBytes));
  const expected = checksums.get(fileName);
  if (expected === undefined) {
    return yield* new PinnedRuntimeInstallError({
      step: `finding ${fileName} in the N9 release checksums`,
    });
  }
  return { fileName, expected };
});

/** Whether an install failed because the release source does not publish the version for this machine. */
export const isUnpublishedRelease = (error: unknown): error is PinnedRuntimeInstallError =>
  isPinnedRuntimeInstallError(error) &&
  (error.step.startsWith("finding ") ||
    (error.step.startsWith("downloading the N9 release") &&
      HttpClientError.isHttpClientError(error.cause) &&
      error.cause.response?.status === 404));

const installPinnedRuntime = Effect.fn("cloud.pinned_runtime.ensure_installed")(function* (
  input: PinnedRuntimeInstallInput,
) {
  const rawFeedBaseUrl = input.releaseBaseUrl?.trim();
  const feedBaseUrl =
    rawFeedBaseUrl === undefined || rawFeedBaseUrl === ""
      ? resolveTrustedReleaseFeedUrl(DEFAULT_RELEASE_FEED_URL)
      : input.allowAnyHttpsFeedHost === true
        ? resolveConfiguredReleaseFeedUrl(rawFeedBaseUrl)
        : resolveTrustedReleaseFeedUrl(rawFeedBaseUrl);
  if (feedBaseUrl === undefined) {
    return yield* new PinnedRuntimeInstallError({
      step: "validating the N9 release feed URL",
      downloadHost: URL.parse(rawFeedBaseUrl ?? "")?.host,
    });
  }
  const { fs } = input;
  const paths = pinnedRuntimePaths(input.path, input.baseDir, input.version, input.platform);
  const [versionDirExists, entryExists, sentinel] = yield* Effect.all([
    fs.exists(paths.versionDir),
    fs.exists(paths.entryPath),
    fs.readFileString(paths.sentinelPath).pipe(Effect.option),
  ]).pipe(
    Effect.mapError(
      (cause) => new PinnedRuntimeInstallError({ step: "checking the pinned runtime", cause }),
    ),
  );
  const alreadyPinned =
    entryExists && Option.isSome(sentinel) && sentinel.value.trim() === input.version;
  if (alreadyPinned) {
    if (input.requirePublishedRelease === true) {
      const platformKey = cliArchivePlatformKey(input.platform, input.arch);
      if (platformKey === undefined) {
        return yield* new PinnedRuntimeInstallError({
          step: `selecting an N9 release archive for ${input.platform}-${input.arch}`,
        });
      }
      yield* publishedArchive(input, feedBaseUrl, platformKey);
    }
    input.onProgress?.({ stage: "cached" });
    yield* input.validate(paths);
    return paths;
  }
  if (versionDirExists) {
    yield* fs.remove(paths.versionDir, { recursive: true, force: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({
            step: "removing an incomplete pinned runtime",
            cause,
          }),
      ),
    );
  }

  const versionsDir = input.path.dirname(paths.versionDir);
  yield* fs.makeDirectory(versionsDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new PinnedRuntimeInstallError({
          step: "preparing the pinned runtime directory",
          cause,
        }),
    ),
  );
  // Downloads are buffered in memory and can take hours; staging only once they finish keeps a
  // staging directory's age a sign of abandonment for prunes in other processes.
  const archive = yield* downloadArchive(input, feedBaseUrl);
  const stagingDir = yield* fs
    .makeTempDirectory({
      directory: versionsDir,
      prefix: PINNED_RUNTIME_STAGING_PREFIX,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({
            step: "preparing the pinned runtime directory",
            cause,
          }),
      ),
    );
  const stagingPaths: PinnedRuntimePaths = {
    versionDir: stagingDir,
    entryPath: input.path.join(stagingDir, input.path.relative(paths.versionDir, paths.entryPath)),
    sentinelPath: input.path.join(stagingDir, ".install-complete"),
  };

  return yield* Effect.gen(function* () {
    yield* installFromArchive(input, stagingDir, archive);

    input.onProgress?.({ stage: "validate" });
    yield* input.validate(stagingPaths);
    yield* fs
      .writeFileString(stagingPaths.sentinelPath, `${input.version}\n`)
      .pipe(
        Effect.mapError(
          (cause) =>
            new PinnedRuntimeInstallError({ step: "recording the completed install", cause }),
        ),
      );
    const published = yield* fs.rename(stagingDir, paths.versionDir).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.all([
          fs.exists(paths.entryPath),
          fs.readFileString(paths.sentinelPath).pipe(Effect.option),
        ]).pipe(
          Effect.mapError(
            (checkCause) =>
              new PinnedRuntimeInstallError({
                step: "checking a concurrently published pinned runtime",
                cause: checkCause,
              }),
          ),
          Effect.flatMap(([publishedEntryExists, publishedSentinel]) =>
            publishedEntryExists &&
            Option.isSome(publishedSentinel) &&
            publishedSentinel.value.trim() === input.version
              ? Effect.succeed(false)
              : Effect.fail(
                  new PinnedRuntimeInstallError({
                    step: "publishing the pinned runtime",
                    cause,
                  }),
                ),
          ),
        ),
      ),
    );
    if (!published) yield* input.validate(paths);
    return paths;
  }).pipe(
    Effect.ensuring(fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});

export const ensurePinnedRuntimeInstalled = (input: PinnedRuntimeInstallInput) =>
  pinnedRuntimeInstallLock.withPermit(installPinnedRuntime(input));

const PINNED_RUNTIME_STAGING_PREFIX = ".staging-";
const PINNED_RUNTIME_PRUNED_PREFIX = ".pruned-";
/**
 * Another process may have just published a runtime it has not yet pointed anything at: an
 * update, a downgrade, or the install script between unpacking and linking. The install lock only
 * covers this process, so recently completed runtimes are left for a later prune.
 */
const PINNED_RUNTIME_PRUNE_GRACE = Duration.hours(1);
/**
 * One `t4` launcher path per line, appended by the install scripts and by any prune that finds a
 * launcher on PATH. A service does not see the installer's `T4CODE_INSTALL_BIN_DIR` or the
 * interactive PATH, so this is how it finds a custom one, including installs that predate the file.
 */
const PINNED_RUNTIME_LAUNCHERS_FILE = "launchers";

/**
 * Starts on a fresh line whatever the file ends with when the append lands: another process's
 * append may have been cut short since this one read the file. Readers skip the blank lines.
 */
const launcherRecords = (launchers: ReadonlyArray<string>) =>
  `\n${launchers.map((launcher) => `${launcher}\n`).join("")}`;

export function launcherOwnsVersionsDir(
  path: Path.Path,
  versionsDir: string,
  candidate: string,
): boolean {
  const relative = path.relative(versionsDir, path.resolve(candidate));
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * A launch agent's PATH names the runtime it was installed with, and a launcher started before an
 * update keeps passing that on. Point it at this runtime so agent shells run this `t4`.
 */
export const pointServicePathAtRuntime = Effect.fn("pinnedRuntime.pointServicePathAtRuntime")(
  function* (baseDir: string, version: string) {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const servicePath = environment.PATH;
    if (environment[SERVICE_LAUNCHER_CONTEXT_ENV] === undefined || servicePath === undefined)
      return;
    const versionsDir = pinnedRuntimeVersionsDir(path, baseDir);
    const { versionDir } = pinnedRuntimePaths(path, baseDir, version, platform);
    const delimiter = platform === "win32" ? ";" : ":";
    environment.PATH = servicePath
      .split(delimiter)
      .map((directory) =>
        directory !== "" && launcherOwnsVersionsDir(path, versionsDir, directory)
          ? versionDir
          : directory,
      )
      .join(delimiter);
  },
);

/** Node preserves argv0's spelling; resolve bare names on PATH to find the launcher symlink. */
export const resolveLauncherPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const invokedAs = yield* HostProcess.InvokedAs;
  const cwd = yield* HostProcess.WorkingDirectory;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  if (invokedAs.includes("/") || invokedAs.includes("\\")) {
    return path.resolve(cwd, invokedAs);
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const searchPath = environment["PATH"] ?? "";
  for (const directory of searchPath.split(delimiter)) {
    // POSIX shells search the working directory for an empty entry of a nonempty PATH.
    if (directory.length === 0 && (platform === "win32" || searchPath.length === 0)) continue;
    const candidate = path.resolve(cwd, directory || ".", invokedAs);
    const info = yield* fs.stat(candidate).pipe(Effect.option);
    // Like the shell, pass over directories and non-executable files named the same.
    if (
      Option.isSome(info) &&
      info.value.type === "File" &&
      (platform === "win32" || (info.value.mode & 0o111) !== 0)
    ) {
      return candidate;
    }
  }
  return undefined;
});

/**
 * `n9 update` repoints the launcher it was started through, which may be on neither PATH nor the
 * default bin dir. Unrecorded, the next prune would remove the runtime it now points at.
 */
export const recordPinnedRuntimeLauncher = Effect.fn("cloud.pinned_runtime.record_launcher")(
  function* (input: { readonly baseDir: string; readonly launcher: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const launchersFile = path.join(
      input.baseDir,
      PINNED_RUNTIME_DIR,
      PINNED_RUNTIME_LAUNCHERS_FILE,
    );
    // Prune may run in another process, such as the service, whose working directory differs.
    const launcher = path.resolve(input.launcher);
    const recorded = yield* fs.readFileString(launchersFile).pipe(Effect.orElseSucceed(() => ""));
    if (recorded.split(/\r?\n/).includes(launcher)) return;
    yield* fs.writeFileString(launchersFile, launcherRecords([launcher]), { flag: "a" });
  },
);

/** Whether `candidate` is a version's own executable, `<versionsDir>/<version>/t4[.exe]`. */
export function isVersionExecutable(
  path: Path.Path,
  versionsDir: string,
  candidate: string,
): boolean {
  const relative = path.relative(versionsDir, path.resolve(candidate));
  // On another Windows drive, relative() returns the absolute path, like `D:\t4.exe`.
  return !path.isAbsolute(relative) && /^(?!\.\.)[^\\/]+[\\/]t4(?:\.exe)?$/i.test(relative);
}

/** The executable a `t4.cmd` shim written by the install script or `n9 update` runs. */
export const windowsShimTarget = (contents: string) => /^"([^"]+)"/m.exec(contents)?.[1];

/** Like {@link windowsShimTarget}, but only for a shim exactly as written; never a user's wrapper. */
export const generatedWindowsShimTarget = (contents: string) =>
  /^@echo off\r?\n"([^"]+)" %\*\s*$/.exec(contents)?.[1];

/**
 * The `t4` script the install scripts and `n9 update` write on macOS and Linux. Exec by absolute
 * path: through a symlink, argv0 is the link, and the Cursor SDK looks for its helpers beside it.
 */
export const posixLauncherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

/** The executable a script exactly as {@link posixLauncherScript} writes it runs; never a user's wrapper. */
export const readPosixLauncherTarget = Effect.fn("cloud.pinned_runtime.read_posix_launcher")(
  function* (launcher: string) {
    const fs = yield* FileSystem.FileSystem;
    // Stat first so a runtime binary found the same way is never read whole.
    const info = yield* fs.stat(launcher).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File" || info.value.size > 4096n) {
      return undefined;
    }
    const contents = yield* fs.readFileString(launcher).pipe(Effect.option);
    if (Option.isNone(contents)) return undefined;
    const quoted = /^#!\/bin\/sh\nexec '((?:[^']|'\\'')*)' "\$@"\n$/.exec(contents.value)?.[1];
    return quoted?.replaceAll("'\\''", "'");
  },
);

/**
 * The `t4` launchers that may have started this executable on macOS or Linux: the legacy symlink
 * into this home's runtime/versions it was run through, if any, then, since a script execs the
 * executable and argv0 names it, every unedited {@link posixLauncherScript} that runs it, PATH first.
 */
export const findPosixLaunchers = Effect.fn("cloud.pinned_runtime.find_posix_launchers")(
  function* (input: { readonly launchedAs: string; readonly versionsDir: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const launchers: Array<string> = [];
    const realPath = (file: string) =>
      fs.realPath(file).pipe(Effect.orElseSucceed(() => undefined));
    const realVersionsDir = yield* realPath(input.versionsDir);
    const linkTarget = yield* fs.readLink(input.launchedAs).pipe(Effect.option);
    if (Option.isSome(linkTarget)) {
      const resolved = path.resolve(path.dirname(input.launchedAs), linkTarget.value);
      // The link and the N9 home may name the same directory through different symlinks.
      const realDir = yield* realPath(path.dirname(resolved));
      const intoVersionsDir =
        isVersionExecutable(path, input.versionsDir, resolved) ||
        (realDir !== undefined &&
          realVersionsDir !== undefined &&
          isVersionExecutable(path, realVersionsDir, path.join(realDir, path.basename(resolved))));
      if (!intoVersionsDir) return launchers;
      launchers.push(input.launchedAs);
    }
    const executable = yield* realPath(input.launchedAs);
    if (
      executable === undefined ||
      realVersionsDir === undefined ||
      !isVersionExecutable(path, realVersionsDir, executable)
    ) {
      return launchers;
    }
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(input.versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    const cwd = yield* HostProcess.WorkingDirectory;
    const home = yield* HostProcess.HomeDirectory;
    const searchPath = environment["PATH"] ?? "";
    const candidates = [
      // PATH first, resolved like the shell does: it decides which t4 the user runs. An empty
      // entry of a nonempty PATH is the working directory; an empty PATH searches nothing.
      ...(searchPath.length === 0 ? [] : searchPath.split(":")).flatMap((directory) =>
        CLI_LAUNCHER_NAMES.posix.map((name) => path.resolve(cwd, directory || ".", name)),
      ),
      ...CLI_LAUNCHER_NAMES.posix.map((name) =>
        path.join(environment["T4CODE_INSTALL_BIN_DIR"] || path.join(home, ".local", "bin"), name),
      ),
      ...recorded.split(/\r?\n/),
    ].filter((candidate) => path.isAbsolute(candidate));
    for (const candidate of candidates) {
      // The script itself, so an alias that links to it keeps working.
      const script = yield* realPath(candidate);
      if (script === undefined || launchers.includes(script)) continue;
      // Like the shell, pass over a script nobody can execute.
      const info = yield* fs.stat(script).pipe(Effect.option);
      if (Option.isNone(info) || (info.value.mode & 0o111) === 0) continue;
      const target = yield* readPosixLauncherTarget(script);
      if (target !== undefined && (yield* realPath(target)) === executable) launchers.push(script);
    }
    return launchers;
  },
);

/** The first of {@link findPosixLaunchers}: the launcher a user most likely ran. */
export const findPosixLauncher = (input: {
  readonly launchedAs: string;
  readonly versionsDir: string;
}) => findPosixLaunchers(input).pipe(Effect.map((launchers) => launchers[0]));

/** Writes {@link posixLauncherScript} at `launcher` in one rename, replacing a legacy symlink rather than writing through it. */
export const writePosixLauncher = Effect.fn("cloud.pinned_runtime.write_posix_launcher")(
  function* (input: {
    readonly launcher: string;
    readonly executable: string;
    /** Fail instead of replacing a file that is there, even one created after the caller looked. */
    readonly exclusive: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const staging = yield* fs.makeTempFileScoped({
      directory: path.dirname(input.launcher),
      prefix: ".t4-",
    });
    yield* fs.writeFileString(staging, posixLauncherScript(input.executable));
    yield* fs.chmod(staging, 0o755);
    yield* input.exclusive ? fs.link(staging, input.launcher) : fs.rename(staging, input.launcher);
  },
  Effect.scoped,
);

/**
 * The launcher users run is `n9`; `t4` beside it forwards to it, so scripts from before the rename
 * keep working. Released runtimes only know `t4`: through the `t4` link they rewrite the `n9`
 * script itself (they follow links to the real script), and on Windows they never recognize the
 * forwarding `t4.cmd`, so an old runtime cannot leave `n9` pointing at a version it pruned.
 */
export const CLI_LAUNCHER_NAMES = { posix: ["n9", "t4"], win32: ["n9.cmd", "t4.cmd"] } as const;

/** The `t4.cmd` written beside `n9.cmd`. */
export const WINDOWS_FORWARDING_SHIM = '@echo off\r\n"%~dp0n9.cmd" %*';
/** The `n9.cmd` alias releases from before the migration wrote beside a real `t4.cmd`. */
const WINDOWS_LEGACY_ALIAS_SHIM = '@echo off\r\n"%~dp0t4.cmd" %*';

/**
 * The launcher a forwarding slot runs: `n9` for a `t4` that links or calls it (and `t4` for the
 * `n9.cmd` alias older releases wrote), else the slot itself. Lookups that find only the
 * forwarding name, such as a recorded `t4`, follow it to the file that names a version.
 */
export const forwardedCliLauncher = Effect.fn("cloud.pinned_runtime.forwarded_launcher")(function* (
  slot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") {
    const contents = yield* fs.readFileString(slot).pipe(Effect.option);
    if (Option.isNone(contents)) return slot;
    if (contents.value === WINDOWS_FORWARDING_SHIM) return path.join(path.dirname(slot), "n9.cmd");
    if (contents.value === WINDOWS_LEGACY_ALIAS_SHIM) {
      return path.join(path.dirname(slot), "t4.cmd");
    }
    return slot;
  }
  const link = yield* fs.readLink(slot).pipe(Effect.option);
  return Option.isSome(link) && (link.value === "n9" || link.value === "t4")
    ? path.join(path.dirname(slot), link.value)
    : slot;
});

/**
 * What occupies a launcher slot: nothing, a launcher of this home (`ours`), one of the two names
 * forwarding to the other (`forward`), or something that belongs to someone else.
 */
export type CliLauncherSlot = "empty" | "ours" | "forward" | "foreign";

export const classifyCliLauncherSlot = Effect.fn("cloud.pinned_runtime.classify_launcher_slot")(
  function* (input: {
    readonly slot: string;
    readonly versionsDir: string;
    /** This home's desktop launchers, which the install scripts also replace. */
    readonly alsoOwned?: ReadonlyArray<string>;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const link = yield* fs.readLink(input.slot).pipe(Effect.option);
    const exists = yield* fs.exists(input.slot).pipe(Effect.orElseSucceed(() => true));
    if (!exists && Option.isNone(link)) return "empty" as CliLauncherSlot;
    const realVersionsDir = yield* fs
      .realPath(input.versionsDir)
      .pipe(Effect.orElseSucceed(() => input.versionsDir));
    const owned = Effect.fn("cloud.pinned_runtime.launcher_slot_owned")(function* (target: string) {
      const candidates = [
        target,
        yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => target)),
      ];
      return candidates.some(
        (candidate) =>
          isVersionExecutable(path, input.versionsDir, candidate) ||
          isVersionExecutable(path, realVersionsDir, candidate) ||
          (input.alsoOwned ?? []).includes(candidate),
      );
    });
    if (platform === "win32") {
      const contents = yield* fs.readFileString(input.slot).pipe(Effect.option);
      if (Option.isNone(contents)) return "foreign" as CliLauncherSlot;
      if (
        contents.value === WINDOWS_FORWARDING_SHIM ||
        contents.value === WINDOWS_LEGACY_ALIAS_SHIM
      ) {
        return "forward" as CliLauncherSlot;
      }
      const target = generatedWindowsShimTarget(contents.value);
      return (
        target !== undefined && (yield* owned(target)) ? "ours" : "foreign"
      ) as CliLauncherSlot;
    }
    if (Option.isSome(link)) {
      if (link.value === "n9" || link.value === "t4") return "forward" as CliLauncherSlot;
      return (
        (yield* owned(path.resolve(path.dirname(input.slot), link.value))) ? "ours" : "foreign"
      ) as CliLauncherSlot;
    }
    const target = yield* readPosixLauncherTarget(input.slot);
    return (target !== undefined && (yield* owned(target)) ? "ours" : "foreign") as CliLauncherSlot;
  },
);

/**
 * Points the launchers in `directory` at `executable`: `n9` as the real launcher and `t4`
 * forwarding to it. Something else at `n9` is left alone and `t4` stays the real launcher then;
 * something else at `t4` is left alone too. Undefined when both names belong to someone else.
 */
export const syncCliLaunchers = Effect.fn("cloud.pinned_runtime.sync_launchers")(function* (input: {
  readonly directory: string;
  readonly executable: string;
  readonly versionsDir: string;
  readonly alsoOwned?: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const [primaryName, legacyName] = windows ? CLI_LAUNCHER_NAMES.win32 : CLI_LAUNCHER_NAMES.posix;
  const primary = path.join(input.directory, primaryName);
  const legacy = path.join(input.directory, legacyName);
  const classify = (slot: string) =>
    classifyCliLauncherSlot({
      slot,
      versionsDir: input.versionsDir,
      ...(input.alsoOwned === undefined ? {} : { alsoOwned: input.alsoOwned }),
    });
  const primarySlot = yield* classify(primary);
  const legacySlot = yield* classify(legacy);
  const write = (launcher: string, slot: CliLauncherSlot) =>
    windows
      ? fs.writeFileString(
          launcher,
          `@echo off\r\n"${input.executable}" %*`,
          slot === "empty" ? { flag: "wx" } : {},
        )
      : writePosixLauncher({ launcher, executable: input.executable, exclusive: slot === "empty" });
  if (primarySlot === "foreign") {
    if (legacySlot === "foreign") return undefined;
    yield* write(legacy, legacySlot);
    return { launcher: legacy, command: "t4" } as const;
  }
  yield* write(primary, primarySlot);
  if (legacySlot !== "foreign") {
    // Replaced in one rename, so `t4` always runs something while it moves.
    if (windows) {
      yield* fs.writeFileString(legacy, WINDOWS_FORWARDING_SHIM);
    } else {
      const staging = `${legacy}.${process.pid}.${yield* Clock.currentTimeMillis}.tmp`;
      yield* fs.symlink(primaryName, staging);
      yield* fs
        .rename(staging, legacy)
        .pipe(Effect.tapError(() => fs.remove(staging).pipe(Effect.ignore)));
    }
  }
  return { launcher: primary, command: "n9" } as const;
});

/** Where the `t4` launchers written by the install scripts and `n9 update` point. */
const shellLauncherTargets = Effect.fn("cloud.pinned_runtime.shell_launcher_targets")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const launcherNames = platform === "win32" ? CLI_LAUNCHER_NAMES.win32 : CLI_LAUNCHER_NAMES.posix;
  const launchersFile = path.join(baseDir, PINNED_RUNTIME_DIR, PINNED_RUNTIME_LAUNCHERS_FILE);
  const recorded = (yield* fs.readFileString(launchersFile).pipe(Effect.orElseSucceed(() => "")))
    .split(/\r?\n/)
    .filter((launcher) => launcher.trim().length > 0);
  const found = [
    environment["T4CODE_INSTALL_BIN_DIR"] || path.join(home, ".local", "bin"),
    ...(environment["PATH"] ?? environment["Path"] ?? "").split(platform === "win32" ? ";" : ":"),
  ]
    .filter((directory) => path.isAbsolute(directory))
    .flatMap((directory) => launcherNames.map((name) => path.join(directory, name)));
  const versionsDir = pinnedRuntimeVersionsDir(path, baseDir);
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const inVersionsDir = (candidate: string) =>
    launcherOwnsVersionsDir(path, versionsDir, candidate) ||
    launcherOwnsVersionsDir(path, realVersionsDir, candidate);
  const unrecorded: Array<string> = [];
  const targets: Array<string> = [];
  for (const launcher of [...recorded, ...found]) {
    const resolved =
      platform === "win32"
        ? yield* fs.readFileString(yield* forwardedCliLauncher(launcher)).pipe(
            Effect.map(windowsShimTarget),
            // The shim may name the N9 home through a junction; process lists name the real path.
            Effect.flatMap((shimTarget) =>
              shimTarget === undefined
                ? Effect.undefined
                : fs.realPath(shimTarget).pipe(Effect.orElseSucceed(() => shimTarget)),
            ),
            Effect.orElseSucceed(() => undefined),
          )
        : // Fully resolved, through chained links and a symlinked N9 home alike.
          yield* fs.realPath(launcher).pipe(Effect.orElseSucceed(() => undefined));
    if (resolved === undefined) continue;
    const scriptTarget =
      platform === "win32" ? undefined : yield* readPosixLauncherTarget(resolved);
    const target =
      scriptTarget === undefined
        ? resolved
        : yield* fs.realPath(scriptTarget).pipe(Effect.orElseSucceed(() => scriptTarget));
    // A runtime's own entry, on the macOS service PATH or recorded by an earlier prune, is no launcher.
    // It is named as `versions/<version>/t4`, and neither it nor its directory is a link.
    const entryDir = path.dirname(path.resolve(launcher));
    const parent = path.dirname(entryDir);
    if (
      platform !== "win32" &&
      scriptTarget === undefined &&
      (parent === versionsDir || parent === realVersionsDir) &&
      target === path.join(realVersionsDir, path.basename(entryDir), path.basename(launcher))
    ) {
      continue;
    }
    targets.push(target);
    if (inVersionsDir(target) && !recorded.includes(launcher) && !unrecorded.includes(launcher)) {
      unrecorded.push(launcher);
    }
  }
  if (unrecorded.length > 0) {
    yield* fs
      .writeFileString(launchersFile, launcherRecords(unrecorded), { flag: "a" })
      .pipe(Effect.ignore);
  }
  return targets;
});

/**
 * Resolved executables rather than command lines: a server started through the `t4` symlink
 * shows up as `n9 serve`, possibly from another N9 home that runs this home's runtimes. Windows
 * has no symlink launcher, and its `t4.cmd` shim runs the absolute path, so command lines do there.
 */
const runningExecutables = Effect.fn("cloud.pinned_runtime.running_executables")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  if (platform === "linux") {
    const pids = yield* fs.readDirectory("/proc").pipe(Effect.option);
    if (Option.isNone(pids)) return Option.none<string>();
    const executables: Array<string> = [];
    for (const pid of pids.value) {
      if (!/^\d+$/.test(pid)) continue;
      // Unreadable ones belong to other users or are this user's non-dumpable daemons (systemd
      // --user, ssh-agent). Neither runs a t4 runtime, and bailing on them would never prune.
      const executable = yield* fs.readLink(`/proc/${pid}/exe`).pipe(Effect.option);
      if (Option.isSome(executable)) executables.push(executable.value);
    }
    return executables.length === 0 ? Option.none<string>() : Option.some(executables.join("\n"));
  }
  const result = yield* runner
    .run({
      ...(platform === "win32"
        ? {
            command: windowsPowerShellPath(yield* HostProcess.Environment),
            args: [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine",
            ],
          }
        : { command: "lsof", args: ["-nP", "-w", "-d", "txt", "-F", "n"] }),
      timeout: Duration.seconds(10),
      maxOutputBytes: 16 * 1024 * 1024,
    })
    .pipe(Effect.option);
  return Option.isSome(result) && result.value.code === 0 && result.value.stdout.length > 0
    ? Option.some(result.value.stdout)
    : Option.none<string>();
});

const selectUnusedRuntimes = Effect.fn("cloud.pinned_runtime.select_unused")(function* (input: {
  readonly baseDir: string;
  readonly keep: ReadonlyArray<string>;
  readonly references: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const entries = yield* fs.readDirectory(versionsDir).pipe(Effect.orElseSucceed(() => []));
  // An interrupted prune has already renamed its runtime out of the way.
  const pruned = new Set(
    entries
      .filter((entry) => entry.startsWith(PINNED_RUNTIME_PRUNED_PREFIX))
      .map((entry) => path.join(versionsDir, entry)),
  );

  const settledBefore =
    (yield* Clock.currentTimeMillis) - Duration.toMillis(PINNED_RUNTIME_PRUNE_GRACE);
  const completed: Array<string> = [];
  for (const version of entries) {
    if (version.startsWith(PINNED_RUNTIME_STAGING_PREFIX)) {
      // A crashed or interrupted install leaves its staging directory behind.
      const stagingDir = path.join(versionsDir, version);
      const modifiedAt = yield* fs.stat(stagingDir).pipe(
        Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
        Effect.orElseSucceed(() => undefined),
      );
      if (modifiedAt !== undefined && modifiedAt < settledBefore) pruned.add(stagingDir);
      continue;
    }
    if (!isExactServiceVersion(version)) continue;
    const versionDir = path.join(versionsDir, version);
    const sentinelPath = path.join(versionDir, ".install-complete");
    const isLink = yield* fs.readLink(versionDir).pipe(Effect.isSuccess);
    const sentinel = yield* fs.readFileString(sentinelPath).pipe(Effect.option);
    const completedAt = yield* fs.stat(sentinelPath).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
      Effect.orElseSucceed(() => undefined),
    );
    if (
      !isLink &&
      Option.isSome(sentinel) &&
      sentinel.value.trim() === version &&
      completedAt !== undefined &&
      completedAt < settledBefore
    ) {
      completed.push(version);
    }
  }
  if (completed.length === 0) return pruned;

  const keep = new Set(input.keep);
  const stateText = yield* fs
    .readFileString(path.join(input.baseDir, PINNED_RUNTIME_DIR, SERVICE_STATE_FILE))
    .pipe(
      Effect.asSome,
      Effect.catch((error) =>
        Effect.succeed(error.reason._tag === "NotFound" ? Option.none<string>() : undefined),
      ),
    );
  // State this version cannot read may reference runtimes in ways it does not know.
  if (stateText === undefined) return pruned;
  if (Option.isSome(stateText)) {
    const state = parseServiceState(stateText.value);
    if (state === undefined) return pruned;
    keep.add(state.activeVersion);
    if (state.update !== undefined) {
      // A committed update never returns to the runtime it replaced.
      if (state.update.status !== "committed") keep.add(state.update.fromVersion);
      keep.add(state.update.targetVersion);
    }
  }
  const executables = yield* runningExecutables();
  // Without a process list, a runtime in use would look unused.
  if (Option.isNone(executables)) return pruned;
  const platform = yield* HostProcess.Platform;
  // Windows paths are case-insensitive, and shims and process lists need not agree on case.
  const foldCase = (value: string) => (platform === "win32" ? value.toLowerCase() : value);
  const references = [
    executables.value,
    ...(yield* shellLauncherTargets(input.baseDir)),
    ...input.references,
  ].map(foldCase);
  // Process executables are resolved, so they name the real path of a symlinked N9 home.
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));

  for (const version of completed) {
    const versionDir = path.join(versionsDir, version);
    const prefixes = [versionDir, path.join(realVersionsDir, version)].map((dir) =>
      foldCase(dir + path.sep),
    );
    if (
      keep.has(version) ||
      references.some((reference) => prefixes.some((prefix) => reference.includes(prefix)))
    ) {
      continue;
    }
    const target = path.join(versionsDir, `${PINNED_RUNTIME_PRUNED_PREFIX}${version}`);
    // Renaming first means an interrupted removal never leaves a partial tree that still carries
    // its sentinel and would pass for a complete install.
    yield* fs.remove(target, { recursive: true, force: true }).pipe(
      Effect.andThen(fs.rename(versionDir, target)),
      Effect.andThen(Effect.sync(() => pruned.add(target))),
      Effect.catch((cause) =>
        Effect.logWarning("Could not remove an unused N9 runtime.", { version, cause }),
      ),
    );
  }
  return pruned;
});

/**
 * Keep runtimes named by callers, service state, running processes, launchers, or references,
 * and anything published within an hour. Only prune completed runtimes and staging directories
 * untouched for an hour; leave symlinks and unexpected entries untouched.
 */
export const prunePinnedRuntimes = Effect.fn("cloud.pinned_runtime.prune")(function* (input: {
  readonly baseDir: string;
  readonly keep: ReadonlyArray<string>;
  readonly references?: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Only selection and the renames race an install; deleting renamed trees can take a while.
  const pruned = yield* pinnedRuntimeInstallLock.withPermit(
    selectUnusedRuntimes({ ...input, references: input.references ?? [] }),
  );
  const removed: Array<string> = [];
  for (const target of pruned) {
    const name = path.basename(target);
    yield* fs.remove(target, { recursive: true, force: true }).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (name.startsWith(PINNED_RUNTIME_PRUNED_PREFIX)) {
            removed.push(name.slice(PINNED_RUNTIME_PRUNED_PREFIX.length));
          }
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not remove an unused N9 runtime.", { target, cause }),
      ),
    );
  }
  return removed;
});
