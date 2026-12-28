// 职责：远端主机无法下载 n9 发行包时，在本机按受信候选顺序下载、校验并缓存「远端平台」的归档，再经既有 SSH 路径上传；含低速滑窗熔断。
// 边界：只负责本机缓存与字节传输；远端安装（锁、校验、暂存、.install-complete）仍由 tunnel.ts 的 runner 完成。
// 不变量：只有通过 SHA256SUMS 校验的归档才会以正式文件名出现在缓存中；跨域重定向劫持立即 fail-closed 不回退候选源；初始即持续低速时立即失败不重试，已取得实质进展后再遇抖动时允许按 Range 续传。
// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest.
import * as NodeCrypto from "node:crypto";

import type { DesktopSshEnvironmentTarget } from "@n9tools/contracts";
import {
  CLI_RELEASE_BASE_URL_ALIAS_ENV,
  CLI_RELEASE_CHECKSUMS_FILE,
  cliArchiveFileName,
  cliReleaseAssetUrl,
  isSameReleaseFeedOrigin,
  parseChecksums,
  type CliArchivePlatformKey,
} from "@n9tools/shared/cliRelease";
import * as HttpObservability from "@n9tools/shared/httpObservability";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import type { SshAuthOptions } from "./auth.ts";
import { runSshCommand, shellSingleQuote } from "./command.ts";

const DOWNLOAD_STALL_TIMEOUT = Duration.seconds(20);
// Enough for a 400 MB archive at MIN_DOWNLOAD_BYTES_PER_SECOND.
const DOWNLOAD_CEILING = Duration.minutes(150);
export const SLOW_DOWNLOAD_WINDOW_MS = 20_000;
export const MIN_DOWNLOAD_BYTES_PER_SECOND = 50 * 1024;
// ServerAliveInterval ends a dead upload within a minute; this only bounds a live, very slow one.
const UPLOAD_CEILING_MS = 150 * 60_000;
const DOWNLOAD_RETRY = { times: 4, schedule: Schedule.exponential("1 second") } as const;
const ABANDONED_PART_MS = 24 * 60 * 60_000;

export type DownloadThroughputCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly elapsedMs: number;
      readonly bytesPerSecond: number;
      readonly minBytesPerSecond: number;
      readonly progressed: boolean;
    };

export interface DownloadThroughputTracker {
  readonly record: (nowMs: number, chunkBytes: number) => DownloadThroughputCheck;
}

export const createDownloadThroughputTracker = (
  startedAtMs: number,
  windowMs = SLOW_DOWNLOAD_WINDOW_MS,
  minBytesPerSecond = MIN_DOWNLOAD_BYTES_PER_SECOND,
): DownloadThroughputTracker => {
  const samples: Array<{ atMs: number; bytes: number }> = [];
  let head = 0;
  let windowBytes = 0;
  let attemptBytes = 0;
  let lastAtMs = startedAtMs;
  const minProgressBytes = minBytesPerSecond * (windowMs / 1000);

  return {
    record: (nowMs, chunkBytes) => {
      const effectiveNowMs = Math.max(nowMs, lastAtMs);
      lastAtMs = effectiveNowMs;
      if (chunkBytes > 0) {
        attemptBytes += chunkBytes;
        const lastSample = samples.at(-1);
        if (
          lastSample !== undefined &&
          samples.length > head &&
          lastSample.atMs === effectiveNowMs
        ) {
          lastSample.bytes += chunkBytes;
        } else {
          samples.push({ atMs: effectiveNowMs, bytes: chunkBytes });
        }
        windowBytes += chunkBytes;
      }
      const cutoff = effectiveNowMs - windowMs;
      while (head < samples.length && samples[head]!.atMs < cutoff) {
        windowBytes -= samples[head]!.bytes;
        head += 1;
      }
      if (head > 64 && head * 2 >= samples.length) {
        samples.splice(0, head);
        head = 0;
      }
      const elapsedMs = effectiveNowMs - startedAtMs;
      if (elapsedMs >= windowMs && windowBytes * 1000 < minBytesPerSecond * windowMs) {
        return {
          ok: false,
          elapsedMs: windowMs,
          bytesPerSecond: Math.round((windowBytes * 1000) / windowMs),
          minBytesPerSecond,
          progressed: attemptBytes >= minProgressBytes,
        };
      }
      return { ok: true };
    },
  };
};

export class ReleaseArchiveError extends Schema.TaggedError<ReleaseArchiveError>()(
  "ReleaseArchiveError",
  {
    message: Schema.String,
    retryable: Schema.Boolean,
    untrustedRedirect: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface VerifiedReleaseArchive {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

const stalled = () =>
  new ReleaseArchiveError({
    message: `no data arrived for ${Duration.toSeconds(DOWNLOAD_STALL_TIMEOUT)} seconds`,
    retryable: true,
  });

const slowDownload = (failure: Extract<DownloadThroughputCheck, { readonly ok: false }>) => {
  const minKiBps = Math.round(failure.minBytesPerSecond / 1024);
  const rateKiBps = (failure.bytesPerSecond / 1024).toFixed(1);
  const windowSeconds = Math.round(failure.elapsedMs / 1000);
  return new ReleaseArchiveError({
    message: `download speed stayed below ${minKiBps} KB/s (${rateKiBps} KB/s over ${windowSeconds} seconds); check proxy settings or set ${CLI_RELEASE_BASE_URL_ALIAS_ENV} to a faster release mirror`,
    retryable: failure.progressed,
  });
};

export const guardDownloadThroughput = <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  windowMs = SLOW_DOWNLOAD_WINDOW_MS,
  minBytesPerSecond = MIN_DOWNLOAD_BYTES_PER_SECOND,
): Stream.Stream<Uint8Array, E | ReleaseArchiveError, R> =>
  Stream.suspend(() =>
    Stream.fromEffect(Clock.currentTimeMillis).pipe(
      Stream.flatMap((startedAtMs) => {
        const tracker = createDownloadThroughputTracker(startedAtMs, windowMs, minBytesPerSecond);
        return stream.pipe(
          Stream.mapEffect((chunk) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => {
                const check = tracker.record(nowMs, chunk.byteLength);
                return check.ok ? Effect.succeed(chunk) : Effect.fail(slowDownload(check));
              }),
            ),
          ),
        );
      }),
    ),
  );

const fromFileError = (cause: PlatformError.PlatformError) =>
  new ReleaseArchiveError({ message: cause.message, retryable: false, cause });

const fromHttpError = (cause: HttpClientError.HttpClientError) => {
  const status = cause.response?.status;
  if (cause.reason._tag === "StatusCodeError") {
    return new ReleaseArchiveError({
      message: `the server answered HTTP ${status}`,
      retryable: status === undefined || status >= 500 || status === 408 || status === 429,
      cause,
    });
  }
  const source = "cause" in cause.reason ? cause.reason.cause : undefined;
  return new ReleaseArchiveError({
    message: source instanceof Error ? source.message : cause.message,
    retryable: true,
    cause,
  });
};

const request = Effect.fn("ssh/releaseArchive.request")(function* (
  url: string,
  releaseBaseUrl: string,
  heldBytes: number,
) {
  const client = yield* HttpClient.HttpClient;
  const get = HttpClientRequest.get(url);
  const response = yield* client
    .execute(
      heldBytes === 0 ? get : HttpClientRequest.setHeader(get, "range", `bytes=${heldBytes}-`),
    )
    .pipe(
      Effect.mapError(fromHttpError),
      Effect.timeoutOrElse({
        duration: DOWNLOAD_STALL_TIMEOUT,
        orElse: () => Effect.fail(stalled()),
      }),
    );
  if (response.url !== "" && !isSameReleaseFeedOrigin(response.url, releaseBaseUrl)) {
    return yield* new ReleaseArchiveError({
      message: "the download was redirected to an untrusted host",
      retryable: false,
      untrustedRedirect: true,
    });
  }
  // 416 on a resume means nothing follows the held bytes; the checksum decides if they are whole.
  if (heldBytes > 0 && response.status === 416) return response;
  return yield* HttpClientResponse.filterStatusOk(response).pipe(Effect.mapError(fromHttpError));
});

const fetchExpectedSha256 = Effect.fn("ssh/releaseArchive.fetchExpectedSha256")(function* (
  version: string,
  fileName: string,
  releaseBaseUrl: string,
) {
  const text = yield* request(
    cliReleaseAssetUrl(version, CLI_RELEASE_CHECKSUMS_FILE, releaseBaseUrl),
    releaseBaseUrl,
    0,
  ).pipe(
    Effect.flatMap((response) =>
      response.text.pipe(
        Effect.mapError(fromHttpError),
        Effect.timeoutOrElse({
          duration: DOWNLOAD_STALL_TIMEOUT,
          orElse: () => Effect.fail(stalled()),
        }),
      ),
    ),
    Effect.retry({ ...DOWNLOAD_RETRY, while: (error) => error.retryable }),
  );
  const sha256 = parseChecksums(text).get(fileName);
  if (sha256 === undefined) {
    return yield* new ReleaseArchiveError({
      message: `the release does not list ${fileName}`,
      retryable: false,
    });
  }
  return sha256;
});

const sha256OfFile = Effect.fn("ssh/releaseArchive.sha256OfFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = NodeCrypto.createHash("sha256");
  yield* fs.stream(filePath).pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        hash.update(chunk);
      }),
    ),
  );
  return hash.digest("hex");
});

const fileSize = Effect.fn("ssh/releaseArchive.fileSize")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(filePath))) return 0;
  return Number((yield* fs.stat(filePath)).size);
});

const downloadTo = Effect.fn("ssh/releaseArchive.downloadTo")(function* (
  url: string,
  releaseBaseUrl: string,
  partPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  // Each retry asks only for what the part file is missing.
  yield* Effect.gen(function* () {
    const heldBytes = yield* fileSize(partPath).pipe(Effect.mapError(fromFileError));
    const response = yield* request(url, releaseBaseUrl, heldBytes);
    if (response.status === 416) return;
    const resumes =
      response.status === 206 &&
      (response.headers["content-range"] ?? "").startsWith(`bytes ${heldBytes}-`);
    if (response.status === 206 && !resumes) {
      yield* fs.remove(partPath, { force: true }).pipe(Effect.mapError(fromFileError));
      return yield* new ReleaseArchiveError({
        message: "the server resumed the download at the wrong place",
        retryable: true,
      });
    }
    yield* response.stream.pipe(
      Stream.mapError(fromHttpError),
      guardDownloadThroughput,
      Stream.timeoutOrElse({
        duration: DOWNLOAD_STALL_TIMEOUT,
        orElse: () => Stream.fail(stalled()),
      }),
      Stream.run(
        fs.sink(partPath, { flag: resumes ? "a" : "w" }).pipe(Sink.mapError(fromFileError)),
      ),
    );
  }).pipe(
    Effect.retry({ ...DOWNLOAD_RETRY, while: (error) => error.retryable }),
    Effect.timeoutOrElse({
      duration: DOWNLOAD_CEILING,
      orElse: () =>
        Effect.fail(
          new ReleaseArchiveError({
            message: `the download did not finish within ${Duration.toMinutes(DOWNLOAD_CEILING)} minutes`,
            retryable: false,
          }),
        ),
    }),
  );
});

/** Each archive is about 200 MB, so only the version in use stays, plus parts still being written. */
const pruneCache = Effect.fn("ssh/releaseArchive.pruneCache")(
  function* (cacheDir: string, version: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      yield* fs.readDirectory(cacheDir),
      Effect.fnUntraced(
        function* (name) {
          const filePath = path.join(cacheDir, name);
          const modifiedAt =
            Option.getOrUndefined((yield* fs.stat(filePath)).mtime)?.getTime() ?? now;
          const stale = name.endsWith(".part")
            ? now - modifiedAt > ABANDONED_PART_MS
            : !name.startsWith(`n9-${version}-`);
          if (stale) yield* fs.remove(filePath, { force: true });
        },
        (effect) => Effect.ignore(effect),
      ),
      { discard: true },
    );
  },
  (effect) => Effect.ignore(effect),
);

/**
 * The release archive for `platformKey` from `cacheDir`, downloaded there first when it is missing.
 * Callers in one process hold a lock per archive; other processes write their own part file.
 */
const ensureReleaseArchive = Effect.fn("ssh/releaseArchive.ensureReleaseArchive")(
  function* (input: {
    readonly version: string;
    readonly platformKey: CliArchivePlatformKey;
    readonly releaseBaseUrl: string;
    readonly cacheDir: string;
  }): Effect.fn.Return<
    VerifiedReleaseArchive,
    ReleaseArchiveError,
    FileSystem.FileSystem | HttpClient.HttpClient | Path.Path | SecureRandom.SecureRandom
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { version, releaseBaseUrl, cacheDir } = input;
    const fileName = cliArchiveFileName(version, input.platformKey);
    const archivePath = path.join(cacheDir, fileName);
    const sha256 = yield* fetchExpectedSha256(version, fileName, releaseBaseUrl);
    const verified = Effect.gen(function* () {
      return { path: archivePath, size: yield* fileSize(archivePath), sha256 };
    });
    return yield* Effect.gen(function* () {
      yield* fs.makeDirectory(cacheDir, { recursive: true });
      if ((yield* fs.exists(archivePath)) && (yield* sha256OfFile(archivePath)) === sha256) {
        return yield* verified;
      }
      yield* pruneCache(cacheDir, version);
      const random = yield* SecureRandom.SecureRandom;
      const partPath = `${archivePath}.${yield* random.uuidV4()}.part`;
      yield* Effect.addFinalizer(() => fs.remove(partPath, { force: true }).pipe(Effect.ignore));
      yield* downloadTo(
        cliReleaseAssetUrl(version, fileName, releaseBaseUrl),
        releaseBaseUrl,
        partPath,
      );
      if ((yield* sha256OfFile(partPath)) !== sha256) {
        return yield* new ReleaseArchiveError({
          message: `${fileName} does not match its published checksum`,
          retryable: false,
        });
      }
      yield* fs.rename(partPath, archivePath);
      return yield* verified;
    }).pipe(
      Effect.scoped,
      Effect.mapError((error) =>
        error._tag === "ReleaseArchiveError" ? error : fromFileError(error),
      ),
    );
  },
  // A mirror's query can sign the download under any name, such as a token or signature.
  HttpObservability.redactingEveryUrlParam,
);

/** Tries trusted candidate feeds in order; stops immediately on an untrusted redirect hijack. */
export const ensureReleaseArchiveFromCandidates = Effect.fn(
  "ssh/releaseArchive.ensureReleaseArchiveFromCandidates",
)(function* (input: {
  readonly version: string;
  readonly platformKey: CliArchivePlatformKey;
  readonly releaseBaseUrls: ReadonlyArray<string>;
  readonly cacheDir: string;
}): Effect.fn.Return<
  VerifiedReleaseArchive,
  ReleaseArchiveError,
  FileSystem.FileSystem | HttpClient.HttpClient | Path.Path | SecureRandom.SecureRandom
> {
  const { version, platformKey, releaseBaseUrls, cacheDir } = input;
  if (releaseBaseUrls.length === 0) {
    return yield* new ReleaseArchiveError({
      message: "no trusted release feed candidates were configured",
      retryable: false,
    });
  }
  const failures: Array<{
    readonly releaseBaseUrl: string;
    readonly error: ReleaseArchiveError;
  }> = [];
  for (const releaseBaseUrl of releaseBaseUrls) {
    const result = yield* Effect.result(
      ensureReleaseArchive({ version, platformKey, releaseBaseUrl, cacheDir }),
    );
    if (Result.isSuccess(result)) return result.success;
    if (result.failure.untrustedRedirect === true) return yield* result.failure;
    failures.push({ releaseBaseUrl, error: result.failure });
  }
  if (failures.length === 1) return yield* failures[0]!.error;
  return yield* new ReleaseArchiveError({
    message: failures
      .map(
        (entry) =>
          `${HttpObservability.redactConfiguredUrl(entry.releaseBaseUrl)}: ${entry.error.message}`,
      )
      .join("; "),
    retryable: failures.some((entry) => entry.error.retryable),
    cause: failures.at(-1)?.error,
  });
}, HttpObservability.redactingEveryUrlParam);

// Runs under the remote account's login shell, so it uses neither single quotes nor escapes. The
// size check catches a dropped connection, which reaches cat as a normal end of input.
const uploadScript = (uploadId: string, size: number) =>
  `umask 077; d="$HOME/.n9/runtime/uploads"; f="$d/${uploadId}"; fail() { rm -f "$f"; exit 1; }; trap fail HUP INT PIPE TERM; mkdir -p "$d" || exit 1; find "$d" -type f -mtime +0 -exec rm -f {} + 2>/dev/null; cat >"$f" || fail; [ "$(($(wc -c <"$f")))" -eq ${size} ] || fail`;

/** Streams a verified archive to the remote, where the runner named `uploadId` installs it. */
export const uploadReleaseArchive = Effect.fn("ssh/releaseArchive.uploadReleaseArchive")(function* (
  target: DesktopSshEnvironmentTarget,
  authOptions: SshAuthOptions,
  archive: VerifiedReleaseArchive,
  uploadId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* runSshCommand(target, {
    ...authOptions,
    remoteCommandArgs: ["sh", "-c", shellSingleQuote(uploadScript(uploadId, archive.size))],
    stdin: fs.stream(archive.path),
    timeoutMs: UPLOAD_CEILING_MS,
  });
});
