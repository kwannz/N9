#!/usr/bin/env node

/**
 * 职责：把 GitHub Release 产物经哈希校验后幂等同步到 Cloudflare R2 下载镜像，并规划旧版本清理。
 * 边界：仅依赖 Effect 平台服务、@n9tools/shared（YAML/semver）与 runner 自带 aws CLI，不新增 npm 依赖。
 * 核心不变量：上传 /v<ver>/ 并完成公开域名回读校验前绝不写入根目录清单；旧版本与预发布版绝不覆盖 latest；同名异内容拒绝覆盖。
 */

// oxlint-disable-next-line effecttsgo/node-builtin-import -- streaming sha256/sha512 hashing for large release artifacts
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- streaming read for hashing 270MB+ artifacts without buffering in RAM
import * as NodeFS from "node:fs";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Command, Flag } from "effect/cli";
import { fromYaml } from "@n9tools/shared/schemaYaml";
import { compareSemverVersions, parseSemver } from "@n9tools/shared/semver";

export const DEFAULT_KEEP_STABLE_VERSIONS = 5;
export const VERSIONED_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const MANIFEST_CACHE_CONTROL = "no-cache";
export const DESKTOP_MANIFEST_NAMES = ["latest.yml", "latest-mac.yml", "latest-linux.yml"] as const;
export const RELEASE_METADATA_NAME = "latest-release.json";
export const ROOT_MANIFEST_NAMES = [...DESKTOP_MANIFEST_NAMES, RELEASE_METADATA_NAME] as const;

const REQUIRED_ENV_KEYS = [
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
  "N9_DOWNLOAD_BASE_URL",
] as const;

const STRICT_STABLE_TAG_RE = /^v(\d+\.\d+\.\d+)$/;
const STRICT_STABLE_PREFIX_RE = /^v(\d+\.\d+\.\d+)\/$/;
const ANY_VERSION_TAG_RE = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const SHA256_LINE_RE = /^([0-9a-fA-F]{64})\s+\*?(.+)$/;

const YamlRecordSchema = fromYaml(Schema.Record(Schema.String, Schema.Unknown));
const decodeYamlRecord = Schema.decodeUnknownSync(YamlRecordSchema);
const encodeYamlRecord = Schema.encodeSync(YamlRecordSchema);

const MirrorErrorCode = Schema.Literals([
  "INVALID_CONFIG",
  "INVALID_TAG",
  "INVALID_MANIFEST",
  "CHECKSUM_MISMATCH",
  "CONTENT_CONFLICT",
  "OLDER_VERSION_REJECTED",
  "REMOTE_READ_FAILED",
  "UPLOAD_FAILED",
  "CDN_CACHE_INVALID",
  "EXTERNAL_COMMAND_FAILED",
]);

export class MirrorError extends Schema.TaggedError<MirrorError>()("MirrorError", {
  code: MirrorErrorCode,
  message: Schema.String,
}) {}

const isMirrorError = Schema.is(MirrorError);

const HeadObjectJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    ContentLength: Schema.optional(Schema.Number),
    Metadata: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    CacheControl: Schema.optional(Schema.String),
  }),
);
const decodeHeadObjectJson = Schema.decodeUnknownSync(HeadObjectJsonSchema);

const PrefixesJsonSchema = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownSync(PrefixesJsonSchema);
const encodeUnknownJson = Schema.encodeSync(PrefixesJsonSchema);

const ReleaseViewJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    isPrerelease: Schema.optional(Schema.Boolean),
  }),
);
const decodeReleaseViewJson = Schema.decodeUnknownSync(ReleaseViewJsonSchema);

export interface R2MirrorConfig {
  readonly accountId: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
  readonly downloadBaseUrl: string;
}

export type ConfigResolution =
  | { readonly status: "skip"; readonly reason: string }
  | { readonly status: "ready"; readonly config: R2MirrorConfig };

export interface ManifestFileEntry {
  readonly fileName: string;
  readonly originalUrl: string;
  readonly rewrittenUrl: string;
  readonly sha512: string;
  readonly size: number;
}

export interface RewrittenManifest {
  readonly manifestName: string;
  readonly version: string;
  readonly content: string;
  readonly files: ReadonlyArray<ManifestFileEntry>;
}

export interface ReleaseMetadata {
  readonly version: string;
  readonly databaseMigration?: number;
  readonly releasedAt?: string;
}

export interface RemoteObjectInfo {
  readonly contentLength: number;
  readonly sha256?: string;
  readonly cacheControl?: string;
}

export interface PublicFetchResult {
  readonly status: number;
  readonly byteLength: number;
  readonly sha256: string;
  readonly sha512: string;
  readonly cacheControl?: string;
  readonly cfCacheStatus?: string;
}

export interface R2ObjectStore {
  readonly headObject: (key: string) => Effect.Effect<RemoteObjectInfo | null, MirrorError>;
  readonly getObjectBytes: (key: string) => Effect.Effect<Uint8Array, MirrorError>;
  readonly putObjectFile: (input: {
    readonly key: string;
    readonly localPath: string;
    readonly cacheControl: string;
    readonly contentType: string;
    readonly sha256: string;
    readonly contentLength: number;
  }) => Effect.Effect<void, MirrorError>;
  readonly listTopLevelPrefixes: () => Effect.Effect<ReadonlyArray<string>, MirrorError>;
  readonly deletePrefix: (prefix: string) => Effect.Effect<void, MirrorError>;
}

export interface PublicHttpClient {
  readonly getHash: (url: string) => Effect.Effect<PublicFetchResult, MirrorError>;
}

export interface ParsedReleaseTag {
  readonly tag: string;
  readonly version: string;
  readonly isPrerelease: boolean;
}

export interface MirrorRunInput {
  readonly tag: string;
  readonly isPrerelease: boolean;
  readonly stagingDir: string;
  readonly downloadBaseUrl: string;
  readonly keepStableVersions?: number;
  readonly prune?: boolean;
  readonly pruneDryRun?: boolean;
}

export interface MirrorRunResult {
  readonly version: string;
  readonly isPrerelease: boolean;
  readonly uploadedVersioned: ReadonlyArray<string>;
  readonly skippedVersioned: ReadonlyArray<string>;
  readonly updatedRootManifests: ReadonlyArray<string>;
  readonly skippedRootManifests: ReadonlyArray<string>;
  readonly rootUpdated: boolean;
  readonly prunePlan: RetentionPrunePlan;
  readonly deletedPrefixes: ReadonlyArray<string>;
}

export interface RetentionPrunePlan {
  readonly latestVersion: string | null;
  readonly keepCount: number;
  readonly toKeep: ReadonlyArray<string>;
  readonly toDelete: ReadonlyArray<string>;
}

export function resolveR2Config(
  env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<ConfigResolution, MirrorError> {
  const missing = REQUIRED_ENV_KEYS.filter((key) => {
    const value = env[key];
    return value === undefined || value.trim().length === 0;
  });

  if (missing.length === REQUIRED_ENV_KEYS.length) {
    return Effect.succeed({
      status: "skip",
      reason: `All R2 mirror credentials/variables are unset (${REQUIRED_ENV_KEYS.join(", ")}). Skipping R2 mirror sync.`,
    });
  }

  if (missing.length > 0) {
    return Effect.fail(
      new MirrorError({
        code: "INVALID_CONFIG",
        message: `Incomplete R2 mirror configuration. Missing: ${missing.join(", ")}`,
      }),
    );
  }

  const rawBaseUrl = env.N9_DOWNLOAD_BASE_URL!.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    return Effect.fail(
      new MirrorError({
        code: "INVALID_CONFIG",
        message: `N9_DOWNLOAD_BASE_URL is not a valid URL: ${rawBaseUrl}`,
      }),
    );
  }
  if (parsed.protocol !== "https:") {
    return Effect.fail(
      new MirrorError({
        code: "INVALID_CONFIG",
        message: `N9_DOWNLOAD_BASE_URL must use https://, got: ${rawBaseUrl}`,
      }),
    );
  }

  return Effect.succeed({
    status: "ready",
    config: {
      accountId: env.R2_ACCOUNT_ID!.trim(),
      accessKeyId: env.R2_ACCESS_KEY_ID!.trim(),
      secretAccessKey: env.R2_SECRET_ACCESS_KEY!.trim(),
      bucket: env.R2_BUCKET!.trim(),
      downloadBaseUrl: rawBaseUrl,
    },
  });
}

export function parseReleaseTag(
  tag: string,
  releaseIsPrerelease = false,
): Effect.Effect<ParsedReleaseTag, MirrorError> {
  const trimmed = tag.trim();
  const match = ANY_VERSION_TAG_RE.exec(trimmed);
  if (!match?.[1]) {
    return Effect.fail(
      new MirrorError({
        code: "INVALID_TAG",
        message: `Release tag must match v<semver>, got: ${tag}`,
      }),
    );
  }
  const version = match[1];
  const isStableFormat = STRICT_STABLE_TAG_RE.test(trimmed);
  return Effect.succeed({
    tag: trimmed,
    version,
    isPrerelease: releaseIsPrerelease || !isStableFormat,
  });
}

export function extractSafeFileName(rawPath: string): Effect.Effect<string, MirrorError> {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      new MirrorError({
        code: "INVALID_MANIFEST",
        message: "Manifest path/url must not be empty.",
      }),
    );
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return Effect.fail(
      new MirrorError({
        code: "INVALID_MANIFEST",
        message: `Expected relative artifact path in manifest, got absolute URL: ${trimmed}`,
      }),
    );
  }
  const segments = trimmed
    .replaceAll("\\", "/")
    .split("/")
    .filter((s) => s.length > 0);
  if (segments.some((s) => s === ".." || s === ".")) {
    return Effect.fail(
      new MirrorError({
        code: "INVALID_MANIFEST",
        message: `Unsafe path traversal segment in manifest path: ${trimmed}`,
      }),
    );
  }
  const fileName = segments.at(-1);
  if (!fileName || fileName.includes("\0")) {
    return Effect.fail(
      new MirrorError({
        code: "INVALID_MANIFEST",
        message: `Invalid artifact file name in manifest: ${trimmed}`,
      }),
    );
  }
  return Effect.succeed(fileName);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 使用 @n9tools/shared/schemaYaml（底层 yaml 解析器）解析并改写 latest*.yml：
 * 仅将顶层 path 与 files[].url 改写为 v<version>/<fileName>，其余字段（sha512/size/extras）原样保留。
 */
export const rewriteUpdateManifestYaml = Effect.fn("rewriteUpdateManifestYaml")(function* (
  manifestName: string,
  rawYaml: string,
  expectedVersion: string,
) {
  const doc = yield* Effect.try({
    try: () => decodeYamlRecord(rawYaml),
    catch: (error) =>
      new MirrorError({
        code: "INVALID_MANIFEST",
        message: `Failed to parse ${manifestName} as YAML: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });

  const version = doc.version;
  if (typeof version !== "string" || version.trim().length === 0) {
    return yield* new MirrorError({
      code: "INVALID_MANIFEST",
      message: `${manifestName} is missing a valid string 'version'.`,
    });
  }
  if (version !== expectedVersion) {
    return yield* new MirrorError({
      code: "INVALID_MANIFEST",
      message: `${manifestName} version '${version}' does not match release version '${expectedVersion}'.`,
    });
  }

  const rawFiles = doc.files;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return yield* new MirrorError({
      code: "INVALID_MANIFEST",
      message: `${manifestName} is missing a non-empty 'files' array.`,
    });
  }

  const prefix = `v${expectedVersion}/`;
  const files: ManifestFileEntry[] = [];
  const nextFiles: Record<string, unknown>[] = [];

  for (const [index, entry] of rawFiles.entries()) {
    if (!isPlainRecord(entry)) {
      return yield* new MirrorError({
        code: "INVALID_MANIFEST",
        message: `${manifestName} files[${index}] must be a mapping.`,
      });
    }
    if (
      typeof entry.url !== "string" ||
      typeof entry.sha512 !== "string" ||
      entry.sha512.length === 0 ||
      typeof entry.size !== "number" ||
      !Number.isInteger(entry.size) ||
      entry.size <= 0
    ) {
      return yield* new MirrorError({
        code: "INVALID_MANIFEST",
        message: `${manifestName} files[${index}] must contain string url, non-empty sha512, and positive integer size.`,
      });
    }

    const fileName = yield* extractSafeFileName(entry.url);
    const rewrittenUrl = `${prefix}${fileName}`;
    files.push({
      fileName,
      originalUrl: entry.url,
      rewrittenUrl,
      sha512: entry.sha512,
      size: entry.size,
    });
    nextFiles.push({
      ...entry,
      url: rewrittenUrl,
    });
  }

  const nextDoc: Record<string, unknown> = {
    ...doc,
    files: nextFiles,
  };

  if (typeof doc.path === "string") {
    const pathFileName = yield* extractSafeFileName(doc.path);
    nextDoc.path = `${prefix}${pathFileName}`;
  }

  const content = yield* Effect.try({
    try: () => encodeYamlRecord(nextDoc),
    catch: (error) =>
      new MirrorError({
        code: "INVALID_MANIFEST",
        message: `Failed to serialize rewritten ${manifestName}: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });

  return {
    manifestName,
    version,
    content,
    files,
  } satisfies RewrittenManifest;
});

export function parseSha256Sums(
  raw: string,
): Effect.Effect<ReadonlyMap<string, string>, MirrorError> {
  const entries = new Map<string, string>();
  for (const [index, rawLine] of raw.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const match = SHA256_LINE_RE.exec(line);
    if (!match?.[1] || !match[2]) {
      return Effect.fail(
        new MirrorError({
          code: "INVALID_MANIFEST",
          message: `Invalid SHA256SUMS line ${index + 1}: ${line}`,
        }),
      );
    }
    const digest = match[1].toLowerCase();
    const rawName = match[2].trim();
    entries.set(rawName, digest);
  }
  if (entries.size === 0) {
    return Effect.fail(
      new MirrorError({
        code: "INVALID_MANIFEST",
        message: "SHA256SUMS is empty.",
      }),
    );
  }
  return Effect.succeed(entries);
}

export function hashFileStream(
  filePath: string,
  algorithm: "sha256" | "sha512",
): Effect.Effect<string, MirrorError> {
  return Effect.tryPromise({
    try: () =>
      new Promise<string>((resolve, reject) => {
        const hash = NodeCrypto.createHash(algorithm);
        const stream = NodeFS.createReadStream(filePath);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("error", reject);
        stream.on("end", () => {
          resolve(algorithm === "sha256" ? hash.digest("hex") : hash.digest("base64"));
        });
      }),
    catch: (error) =>
      new MirrorError({
        code: "CHECKSUM_MISMATCH",
        message: `Failed to compute ${algorithm} for ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });
}

export function hashBytes(bytes: Uint8Array, algorithm: "sha256" | "sha512"): string {
  const hash = NodeCrypto.createHash(algorithm);
  hash.update(bytes);
  return algorithm === "sha256" ? hash.digest("hex") : hash.digest("base64");
}

export function contentTypeForFile(fileName: string): string {
  if (fileName.endsWith(".yml") || fileName.endsWith(".yaml")) {
    return "application/yaml; charset=utf-8";
  }
  if (fileName.endsWith(".json")) {
    return "application/json; charset=utf-8";
  }
  if (fileName.endsWith(".html")) {
    return "text/html; charset=utf-8";
  }
  if (fileName === "SHA256SUMS") {
    return "text/plain; charset=utf-8";
  }
  return "application/octet-stream";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** 生成无 JS、确定性的 /v<version>/index.html 静态下载页，便于大陆用户与未签名 macOS 手动下载。 */
export function renderVersionDownloadPageHtml(input: {
  readonly version: string;
  readonly baseUrl: string;
  readonly files: ReadonlyArray<{
    readonly fileName: string;
    readonly size: number;
    readonly sha256: string;
  }>;
}): string {
  const baseUrl = input.baseUrl.replace(/\/+$/, "");
  const version = escapeHtml(input.version);
  const githubTagUrl = `https://github.com/kwannz/N9/releases/tag/v${encodeURIComponent(input.version)}`;
  const rows = [...input.files]
    .toSorted((a, b) => a.fileName.localeCompare(b.fileName))
    .map((file) => {
      const safeName = escapeHtml(file.fileName);
      const href = encodeURIComponent(file.fileName);
      const safeSha = escapeHtml(file.sha256);
      return `      <tr><td><a href="${href}">${safeName}</a></td><td class="num">${formatBytes(file.size)}</td><td><code>${safeSha}</code></td></tr>`;
    })
    .join("\n");

  return [
    "<!doctype html>",
    '<html lang="zh-CN">',
    "<head>",
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width,initial-scale=1">',
    `  <title>N9 ${version} 下载 / Downloads</title>`,
    "  <style>",
    "    body{font-family:system-ui,-apple-system,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#111;line-height:1.5}",
    "    h1{margin:0 0 .5rem}p{color:#444}pre{background:#f5f5f7;padding:.75rem 1rem;border-radius:8px;overflow-x:auto}",
    "    table{width:100%;border-collapse:collapse;margin-top:1rem}th,td{text-align:left;padding:.5rem;border-bottom:1px solid #e5e7eb;vertical-align:top}",
    "    td.num{white-space:nowrap}code{font-size:.82rem;word-break:break-all}a{color:#0969da;text-decoration:none}a:hover{text-decoration:underline}",
    "  </style>",
    "</head>",
    "<body>",
    `  <h1>N9 ${version}</h1>`,
    `  <p>Cloudflare R2 镜像直链下载（备用源：<a href="${githubTagUrl}">GitHub Release v${version}</a>）。</p>`,
    "  <h2>服务器 / CLI 安装（默认 R2 镜像优先，失败自动回退 GitHub）</h2>",
    "  <pre><code>curl -fsSL https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.sh | sh</code></pre>",
    "  <pre><code>irm https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.ps1 | iex</code></pre>",
    `  <p>如需强制单一来源并禁用自动回退，可设置 <code>N9_RELEASE_BASE_URL=${escapeHtml(baseUrl)}</code>（亦兼容 <code>N9CODE_RELEASE_BASE_URL</code>）。</p>`,
    "  <h2>全部文件与 SHA256 校验</h2>",
    "  <table>",
    "    <thead><tr><th>文件</th><th>大小</th><th>SHA256</th></tr></thead>",
    "    <tbody>",
    rows,
    "    </tbody>",
    "  </table>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

export function parseReleaseMetadataJson(raw: string): ReleaseMetadata | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || typeof parsed.version !== "string") {
      return null;
    }
    return {
      version: parsed.version,
      ...(typeof parsed.databaseMigration === "number"
        ? { databaseMigration: parsed.databaseMigration }
        : {}),
      ...(typeof parsed.releasedAt === "string" ? { releasedAt: parsed.releasedAt } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 清理规则（纯函数，不变量：绝不删除非严格 v<X.Y.Z>/ 目录，绝不删除 latestVersion 指向的版本）：
 * 仅保留最近 keepCount 个正式版 ∪ { latestVersion }。
 */
export function planRetentionPrune(
  prefixes: ReadonlyArray<string>,
  latestVersion: string | null,
  keepCount = DEFAULT_KEEP_STABLE_VERSIONS,
): RetentionPrunePlan {
  const normalizedKeep = Math.max(1, Math.floor(keepCount));
  const normalizedLatest = latestVersion ? latestVersion.replace(/^v/, "") : null;

  const stablePrefixes = new Map<string, string>();
  for (const prefix of prefixes) {
    const match = STRICT_STABLE_PREFIX_RE.exec(prefix);
    if (!match?.[1]) continue;
    stablePrefixes.set(match[1], prefix);
  }

  const sortedVersions = [...stablePrefixes.keys()].toSorted((a, b) => compareSemverVersions(b, a));

  const keepVersionSet = new Set<string>(sortedVersions.slice(0, normalizedKeep));
  if (normalizedLatest && parseSemver(normalizedLatest)) {
    keepVersionSet.add(normalizedLatest);
  }

  const toKeep: string[] = [];
  const toDelete: string[] = [];

  for (const version of sortedVersions) {
    const prefix = stablePrefixes.get(version)!;
    if (keepVersionSet.has(version)) {
      toKeep.push(prefix);
    } else {
      toDelete.push(prefix);
    }
  }

  return {
    latestVersion: normalizedLatest,
    keepCount: normalizedKeep,
    toKeep,
    toDelete,
  };
}

function shouldAllowRootUpdate(
  currentLatestVersion: string | null,
  targetVersion: string,
  isPrerelease: boolean,
): Effect.Effect<boolean, MirrorError> {
  if (isPrerelease) {
    return Effect.succeed(false);
  }
  if (!currentLatestVersion) {
    return Effect.succeed(true);
  }
  const cmp = compareSemverVersions(targetVersion, currentLatestVersion);
  if (cmp < 0) {
    return Effect.fail(
      new MirrorError({
        code: "OLDER_VERSION_REJECTED",
        message: `Refusing to overwrite root manifests: target version ${targetVersion} is older than current latest ${currentLatestVersion}.`,
      }),
    );
  }
  return Effect.succeed(true);
}

/** 依次执行：本地哈希校验与清单改写 -> 上传 /v<ver>/ -> 公开域名回读校验 -> 更新根目录清单。 */
export const runMirrorSync = Effect.fn("runMirrorSync")(function* (
  input: MirrorRunInput,
  deps: {
    readonly store: R2ObjectStore;
    readonly http: PublicHttpClient;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const parsedTag = yield* parseReleaseTag(input.tag, input.isPrerelease);
  const { version, isPrerelease } = parsedTag;
  const versionPrefix = `v${version}/`;
  const baseUrl = input.downloadBaseUrl.replace(/\/+$/, "");

  const stagingEntries = yield* fs.readDirectory(input.stagingDir).pipe(
    Effect.mapError(
      (error) =>
        new MirrorError({
          code: "INVALID_MANIFEST",
          message: `Cannot read staging directory ${input.stagingDir}: ${error.message}`,
        }),
    ),
  );
  const stagingFileSet = new Set(stagingEntries);

  // Step 1a: Require SHA256SUMS and verify all CLI archives.
  if (!stagingFileSet.has("SHA256SUMS")) {
    return yield* new MirrorError({
      code: "INVALID_MANIFEST",
      message: "Missing SHA256SUMS in release staging directory.",
    });
  }
  const sha256SumsRaw = yield* fs.readFileString(path.join(input.stagingDir, "SHA256SUMS")).pipe(
    Effect.mapError(
      (error) =>
        new MirrorError({
          code: "INVALID_MANIFEST",
          message: `Cannot read SHA256SUMS: ${error.message}`,
        }),
    ),
  );
  const sha256Map = yield* parseSha256Sums(sha256SumsRaw);

  const localSha256ByFile = new Map<string, string>();
  const localSha512ByFile = new Map<string, string>();
  const localSizeByFile = new Map<string, number>();

  for (const [rawName, expectedSha256] of sha256Map.entries()) {
    const fileName = yield* extractSafeFileName(rawName);
    if (!stagingFileSet.has(fileName)) {
      return yield* new MirrorError({
        code: "CHECKSUM_MISMATCH",
        message: `File listed in SHA256SUMS is missing: ${fileName}`,
      });
    }
    const fullPath = path.join(input.stagingDir, fileName);
    const actualSha256 = yield* hashFileStream(fullPath, "sha256");
    if (actualSha256 !== expectedSha256) {
      return yield* new MirrorError({
        code: "CHECKSUM_MISMATCH",
        message: `SHA256 mismatch for ${fileName}: expected ${expectedSha256}, got ${actualSha256}`,
      });
    }
    localSha256ByFile.set(fileName, actualSha256);
  }

  // Step 1b: Parse, rewrite, and verify desktop latest*.yml manifests.
  const rewrittenManifests = new Map<string, RewrittenManifest>();
  for (const manifestName of DESKTOP_MANIFEST_NAMES) {
    if (!stagingFileSet.has(manifestName)) {
      return yield* new MirrorError({
        code: "INVALID_MANIFEST",
        message: `Missing required desktop manifest: ${manifestName}`,
      });
    }
    const rawYaml = yield* fs.readFileString(path.join(input.stagingDir, manifestName)).pipe(
      Effect.mapError(
        (error) =>
          new MirrorError({
            code: "INVALID_MANIFEST",
            message: `Cannot read ${manifestName}: ${error.message}`,
          }),
      ),
    );
    const rewritten = yield* rewriteUpdateManifestYaml(manifestName, rawYaml, version);

    for (const file of rewritten.files) {
      if (!stagingFileSet.has(file.fileName)) {
        return yield* new MirrorError({
          code: "INVALID_MANIFEST",
          message: `${manifestName} references missing artifact: ${file.fileName}`,
        });
      }
      const fullPath = path.join(input.stagingDir, file.fileName);
      const stat = yield* fs.stat(fullPath).pipe(
        Effect.mapError(
          (error) =>
            new MirrorError({
              code: "INVALID_MANIFEST",
              message: `Cannot stat ${file.fileName}: ${error.message}`,
            }),
        ),
      );
      const actualSize = Number(stat.size);
      if (actualSize !== file.size) {
        return yield* new MirrorError({
          code: "CHECKSUM_MISMATCH",
          message: `Size mismatch for ${file.fileName}: expected ${file.size}, got ${actualSize}`,
        });
      }
      const actualSha512 = yield* hashFileStream(fullPath, "sha512");
      if (actualSha512 !== file.sha512) {
        return yield* new MirrorError({
          code: "CHECKSUM_MISMATCH",
          message: `SHA512 mismatch for ${file.fileName}: expected ${file.sha512}, got ${actualSha512}`,
        });
      }
      localSha512ByFile.set(file.fileName, actualSha512);
      localSizeByFile.set(file.fileName, actualSize);
    }

    rewrittenManifests.set(manifestName, rewritten);
  }

  // Step 1c: Require latest-release.json and validate its version.
  if (!stagingFileSet.has(RELEASE_METADATA_NAME)) {
    return yield* new MirrorError({
      code: "INVALID_MANIFEST",
      message: `Missing required metadata file: ${RELEASE_METADATA_NAME}`,
    });
  }
  const rawReleaseMeta = yield* fs
    .readFileString(path.join(input.stagingDir, RELEASE_METADATA_NAME))
    .pipe(
      Effect.mapError(
        (error) =>
          new MirrorError({
            code: "INVALID_MANIFEST",
            message: `Cannot read ${RELEASE_METADATA_NAME}: ${error.message}`,
          }),
      ),
    );
  const parsedReleaseMeta = parseReleaseMetadataJson(rawReleaseMeta);
  if (!parsedReleaseMeta || parsedReleaseMeta.version !== version) {
    return yield* new MirrorError({
      code: "INVALID_MANIFEST",
      message: `${RELEASE_METADATA_NAME} version does not match release version ${version}.`,
    });
  }

  // Step 1d: Check current root latest-release.json before touching anything for older stable releases.
  const existingRootMeta = yield* deps.store.headObject(RELEASE_METADATA_NAME);
  let currentLatestVersion: string | null = null;
  if (existingRootMeta) {
    const existingBytes = yield* deps.store.getObjectBytes(RELEASE_METADATA_NAME);
    const decoded = parseReleaseMetadataJson(new TextDecoder().decode(existingBytes));
    currentLatestVersion = decoded?.version ?? null;
  }

  const canUpdateRoot = yield* shouldAllowRootUpdate(currentLatestVersion, version, isPrerelease);

  // Collect all versioned files (everything in staging except root manifests).
  const rootNameSet = new Set<string>(ROOT_MANIFEST_NAMES);
  const versionedFiles = stagingEntries.filter((name) => !rootNameSet.has(name)).toSorted();

  for (const fileName of versionedFiles) {
    const fullPath = path.join(input.stagingDir, fileName);
    if (!localSha256ByFile.has(fileName)) {
      localSha256ByFile.set(fileName, yield* hashFileStream(fullPath, "sha256"));
    }
    if (!localSizeByFile.has(fileName)) {
      const stat = yield* fs.stat(fullPath).pipe(
        Effect.mapError(
          (error) =>
            new MirrorError({
              code: "INVALID_MANIFEST",
              message: `Cannot stat ${fileName}: ${error.message}`,
            }),
        ),
      );
      localSizeByFile.set(fileName, Number(stat.size));
    }
  }

  // Step 2: Generate deterministic static index.html and upload /v<version>/ files idempotently.
  const indexHtmlName = "index.html";
  const versionedFilePaths = new Map<string, string>();
  const uploadableFiles = [...versionedFiles];

  for (const fileName of versionedFiles) {
    versionedFilePaths.set(fileName, path.join(input.stagingDir, fileName));
  }

  if (!uploadableFiles.includes(indexHtmlName)) {
    const tempPageDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-r2-page-" }).pipe(
      Effect.mapError(
        (error) =>
          new MirrorError({
            code: "UPLOAD_FAILED",
            message: `Failed to create temp directory for index.html: ${error.message}`,
          }),
      ),
    );
    const indexHtmlContent = renderVersionDownloadPageHtml({
      version,
      baseUrl,
      files: versionedFiles.map((fileName) => ({
        fileName,
        size: localSizeByFile.get(fileName)!,
        sha256: localSha256ByFile.get(fileName)!,
      })),
    });
    const indexHtmlBytes = new TextEncoder().encode(indexHtmlContent);
    const indexHtmlPath = path.join(tempPageDir, indexHtmlName);
    yield* fs.writeFileString(indexHtmlPath, indexHtmlContent).pipe(
      Effect.mapError(
        (error) =>
          new MirrorError({
            code: "UPLOAD_FAILED",
            message: `Failed to write ${indexHtmlName}: ${error.message}`,
          }),
      ),
    );
    versionedFilePaths.set(indexHtmlName, indexHtmlPath);
    localSha256ByFile.set(indexHtmlName, hashBytes(indexHtmlBytes, "sha256"));
    localSizeByFile.set(indexHtmlName, indexHtmlBytes.byteLength);
    uploadableFiles.push(indexHtmlName);
  }

  const uploadedVersioned: string[] = [];
  const skippedVersioned: string[] = [];

  for (const fileName of uploadableFiles) {
    const key = `${versionPrefix}${fileName}`;
    const localPath = versionedFilePaths.get(fileName)!;
    const localSha256 = localSha256ByFile.get(fileName)!;
    const localSize = localSizeByFile.get(fileName)!;

    const existing = yield* deps.store.headObject(key);
    if (existing) {
      let remoteSha256 = existing.sha256;
      if (!remoteSha256 && existing.contentLength === localSize) {
        const remoteBytes = yield* deps.store.getObjectBytes(key);
        remoteSha256 = hashBytes(remoteBytes, "sha256");
      }
      if (existing.contentLength === localSize && remoteSha256 === localSha256) {
        skippedVersioned.push(key);
        continue;
      }
      return yield* new MirrorError({
        code: "CONTENT_CONFLICT",
        message: `Refusing to overwrite existing object ${key}: remote content differs from local artifact.`,
      });
    }

    yield* deps.store.putObjectFile({
      key,
      localPath,
      cacheControl: VERSIONED_CACHE_CONTROL,
      contentType: contentTypeForFile(fileName),
      sha256: localSha256,
      contentLength: localSize,
    });
    uploadedVersioned.push(key);
  }

  // Step 3: Stream-verify every /v<version>/ file from the public domain in O(1) memory.
  for (const fileName of uploadableFiles) {
    const key = `${versionPrefix}${fileName}`;
    const expectedSha256 = localSha256ByFile.get(fileName)!;
    const expectedSha512 = localSha512ByFile.get(fileName);
    const expectedSize = localSizeByFile.get(fileName)!;
    const url = `${baseUrl}/${key}`;

    const res = yield* deps.http.getHash(url);
    if (res.status < 200 || res.status >= 300) {
      return yield* new MirrorError({
        code: "REMOTE_READ_FAILED",
        message: `Public read-back failed for ${url}: HTTP ${res.status}`,
      });
    }
    if (res.byteLength !== expectedSize) {
      return yield* new MirrorError({
        code: "CHECKSUM_MISMATCH",
        message: `Public read-back size mismatch for ${url}: expected ${expectedSize}, got ${res.byteLength}`,
      });
    }
    if (res.sha256 !== expectedSha256) {
      return yield* new MirrorError({
        code: "CHECKSUM_MISMATCH",
        message: `Public read-back SHA256 mismatch for ${url}: expected ${expectedSha256}, got ${res.sha256}`,
      });
    }
    if (expectedSha512 && res.sha512 !== expectedSha512) {
      return yield* new MirrorError({
        code: "CHECKSUM_MISMATCH",
        message: `Public read-back SHA512 mismatch for ${url}: expected ${expectedSha512}, got ${res.sha512}`,
      });
    }
  }

  // Step 4: Upload root manifests only for non-prerelease versions >= current latest.
  const updatedRootManifests: string[] = [];
  const skippedRootManifests: string[] = [];

  if (canUpdateRoot) {
    const tempManifestDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-r2-manifests-" }).pipe(
      Effect.mapError(
        (error) =>
          new MirrorError({
            code: "UPLOAD_FAILED",
            message: `Failed to create temp directory for manifests: ${error.message}`,
          }),
      ),
    );

    const rootPayloads: ReadonlyArray<{ readonly key: string; readonly content: string }> = [
      ...DESKTOP_MANIFEST_NAMES.map((name) => ({
        key: name,
        content: rewrittenManifests.get(name)!.content,
      })),
      { key: RELEASE_METADATA_NAME, content: rawReleaseMeta },
    ];

    for (const item of rootPayloads) {
      const bytes = new TextEncoder().encode(item.content);
      const localSha256 = hashBytes(bytes, "sha256");
      const localSize = bytes.byteLength;
      const existing = yield* deps.store.headObject(item.key);

      if (existing) {
        let remoteSha256 = existing.sha256;
        if (!remoteSha256 && existing.contentLength === localSize) {
          const remoteBytes = yield* deps.store.getObjectBytes(item.key);
          remoteSha256 = hashBytes(remoteBytes, "sha256");
        }
        if (existing.contentLength === localSize && remoteSha256 === localSha256) {
          skippedRootManifests.push(item.key);
          continue;
        }
        // For same-version reruns, differing root manifest content is rejected instead of clobbered.
        if (currentLatestVersion === version) {
          return yield* new MirrorError({
            code: "CONTENT_CONFLICT",
            message: `Refusing to overwrite root manifest ${item.key} for same version ${version}: remote content differs.`,
          });
        }
      }

      const localPath = path.join(tempManifestDir, item.key);
      yield* fs.writeFileString(localPath, item.content).pipe(
        Effect.mapError(
          (error) =>
            new MirrorError({
              code: "UPLOAD_FAILED",
              message: `Failed to write temp manifest ${item.key}: ${error.message}`,
            }),
        ),
      );
      yield* deps.store.putObjectFile({
        key: item.key,
        localPath,
        cacheControl: MANIFEST_CACHE_CONTROL,
        contentType: contentTypeForFile(item.key),
        sha256: localSha256,
        contentLength: localSize,
      });
      updatedRootManifests.push(item.key);
    }

    // Verify root manifests from the public domain and confirm Cloudflare is not caching them as HIT.
    for (const item of rootPayloads) {
      const url = `${baseUrl}/${item.key}`;
      const expectedBytes = new TextEncoder().encode(item.content);
      const expectedSha256 = hashBytes(expectedBytes, "sha256");
      const res = yield* deps.http.getHash(url);
      if (res.status < 200 || res.status >= 300) {
        return yield* new MirrorError({
          code: "REMOTE_READ_FAILED",
          message: `Root manifest read-back failed for ${url}: HTTP ${res.status}`,
        });
      }
      if (res.sha256 !== expectedSha256) {
        return yield* new MirrorError({
          code: "CHECKSUM_MISMATCH",
          message: `Root manifest read-back SHA256 mismatch for ${url}: expected ${expectedSha256}, got ${res.sha256}`,
        });
      }
      if (res.cfCacheStatus && res.cfCacheStatus.toUpperCase() === "HIT") {
        return yield* new MirrorError({
          code: "CDN_CACHE_INVALID",
          message: `Root manifest ${url} returned cf-cache-status: ${res.cfCacheStatus}. Configure Cloudflare cache rule to bypass caching for root manifests.`,
        });
      }
    }
  }

  // Optional retention planning / pruning.
  const effectiveLatest = canUpdateRoot ? version : currentLatestVersion;
  const prefixes = yield* deps.store.listTopLevelPrefixes();
  const prunePlan = planRetentionPrune(
    prefixes,
    effectiveLatest,
    input.keepStableVersions ?? DEFAULT_KEEP_STABLE_VERSIONS,
  );
  const deletedPrefixes: string[] = [];

  if (input.prune && !input.pruneDryRun) {
    for (const prefix of prunePlan.toDelete) {
      yield* deps.store.deletePrefix(prefix);
      deletedPrefixes.push(prefix);
    }
  }

  return {
    version,
    isPrerelease,
    uploadedVersioned,
    skippedVersioned,
    updatedRootManifests,
    skippedRootManifests,
    rootUpdated: canUpdateRoot && updatedRootManifests.length > 0,
    prunePlan,
    deletedPrefixes,
  } satisfies MirrorRunResult;
});

export const runExternalCommand = Effect.fn("runExternalCommand")(function* (
  commandName: string,
  args: ReadonlyArray<string>,
  env?: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cmd = ChildProcess.make(commandName, [...args], {
    env: env ? { ...env } : undefined,
    extendEnv: true,
    stdout: "pipe",
    stderr: "pipe",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(cmd);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* new MirrorError({
          code: "EXTERNAL_COMMAND_FAILED",
          message: `${commandName} exited with code ${exitCode}: ${stderr.trim() || stdout.trim()}`,
        });
      }
      return stdout;
    }),
  ).pipe(
    Effect.mapError((error) =>
      isMirrorError(error)
        ? error
        : new MirrorError({
            code: "EXTERNAL_COMMAND_FAILED",
            message: `${commandName} failed: ${String(error)}`,
          }),
    ),
  );
});

export const makeAwsS3Store = Effect.fn("makeAwsS3Store")(function* (config: R2MirrorConfig) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const endpointUrl = `https://${config.accountId}.r2.cloudflarestorage.com`;
  const awsEnv: Record<string, string> = {
    AWS_ACCESS_KEY_ID: config.accessKeyId,
    AWS_SECRET_ACCESS_KEY: config.secretAccessKey,
    AWS_DEFAULT_REGION: "auto",
    AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
    AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
  };
  const baseArgs = ["--endpoint-url", endpointUrl, "--region", "auto"];

  const provideSpawner = <A, E>(
    effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
  ) => Effect.provideService(effect, ChildProcessSpawner.ChildProcessSpawner, spawner);

  return {
    headObject: (key) =>
      provideSpawner(
        runExternalCommand(
          "aws",
          [
            "s3api",
            "head-object",
            ...baseArgs,
            "--bucket",
            config.bucket,
            "--key",
            key,
            "--output",
            "json",
          ],
          awsEnv,
        ),
      ).pipe(
        Effect.flatMap((stdout) =>
          Effect.try({
            try: () => decodeHeadObjectJson(stdout),
            catch: (error) =>
              new MirrorError({
                code: "REMOTE_READ_FAILED",
                message: `Invalid head-object JSON for ${key}: ${String(error)}`,
              }),
          }),
        ),
        Effect.map((parsed): RemoteObjectInfo => ({
          contentLength: parsed.ContentLength ?? 0,
          ...(parsed.Metadata?.sha256 ? { sha256: parsed.Metadata.sha256 } : {}),
          ...(parsed.CacheControl ? { cacheControl: parsed.CacheControl } : {}),
        })),
        Effect.catchIf(
          (error) =>
            error.message.includes("404") ||
            error.message.includes("Not Found") ||
            error.message.includes("NoSuchKey"),
          () => Effect.succeed(null),
        ),
      ),

    getObjectBytes: (key) =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-r2-get-" });
          const target = path.join(tempDir, "object.bin");
          yield* provideSpawner(
            runExternalCommand(
              "aws",
              ["s3api", "get-object", ...baseArgs, "--bucket", config.bucket, "--key", key, target],
              awsEnv,
            ),
          );
          return yield* fs.readFile(target);
        }),
      ).pipe(
        Effect.mapError((error) =>
          isMirrorError(error)
            ? error
            : new MirrorError({
                code: "REMOTE_READ_FAILED",
                message: `Failed reading s3://${config.bucket}/${key}: ${String(error)}`,
              }),
        ),
      ),

    putObjectFile: ({ key, localPath, cacheControl, contentType, sha256 }) =>
      provideSpawner(
        runExternalCommand(
          "aws",
          [
            "s3api",
            "put-object",
            ...baseArgs,
            "--bucket",
            config.bucket,
            "--key",
            key,
            "--body",
            localPath,
            "--cache-control",
            cacheControl,
            "--content-type",
            contentType,
            "--metadata",
            `sha256=${sha256}`,
          ],
          awsEnv,
        ),
      ).pipe(Effect.asVoid),

    listTopLevelPrefixes: () =>
      provideSpawner(
        runExternalCommand(
          "aws",
          [
            "s3api",
            "list-objects-v2",
            ...baseArgs,
            "--bucket",
            config.bucket,
            "--delimiter",
            "/",
            "--query",
            "CommonPrefixes[].Prefix",
            "--output",
            "json",
          ],
          awsEnv,
        ),
      ).pipe(
        Effect.flatMap((stdout) =>
          Effect.try({
            try: () => {
              const parsed = decodeUnknownJson(stdout.trim() || "[]");
              return Array.isArray(parsed)
                ? parsed.filter((value): value is string => typeof value === "string")
                : [];
            },
            catch: (error) =>
              new MirrorError({
                code: "REMOTE_READ_FAILED",
                message: `Invalid list-objects-v2 JSON: ${String(error)}`,
              }),
          }),
        ),
      ),

    deletePrefix: (prefix) =>
      provideSpawner(
        runExternalCommand(
          "aws",
          ["s3", "rm", `s3://${config.bucket}/${prefix}`, "--recursive", ...baseArgs],
          awsEnv,
        ),
      ).pipe(Effect.asVoid),
  } satisfies R2ObjectStore;
});

async function hashResponseStream(
  body: ReadableStream<Uint8Array> | null,
): Promise<{ readonly byteLength: number; readonly sha256: string; readonly sha512: string }> {
  const sha256 = NodeCrypto.createHash("sha256");
  const sha512 = NodeCrypto.createHash("sha512");
  let byteLength = 0;

  if (body !== null) {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength === 0) continue;
        byteLength += value.byteLength;
        sha256.update(value);
        sha512.update(value);
      }
    } finally {
      reader.releaseLock();
    }
  }

  return {
    byteLength,
    sha256: sha256.digest("hex"),
    sha512: sha512.digest("base64"),
  };
}

export function makeFetchPublicHttpClient(): PublicHttpClient {
  return {
    getHash: (url) =>
      Effect.tryPromise({
        try: async () => {
          // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- standalone CLI read-back verifier without HTTP client layer
          const res = await fetch(url, {
            method: "GET",
            headers: { "Cache-Control": "no-cache" },
          });
          const cacheControl = res.headers.get("cache-control");
          const cfCacheStatus = res.headers.get("cf-cache-status");
          const headers = {
            ...(cacheControl ? { cacheControl } : {}),
            ...(cfCacheStatus ? { cfCacheStatus } : {}),
          };

          if (res.status < 200 || res.status >= 300) {
            await res.body?.cancel();
            return {
              status: res.status,
              byteLength: 0,
              sha256: "",
              sha512: "",
              ...headers,
            } satisfies PublicFetchResult;
          }

          const digest = await hashResponseStream(res.body);
          return {
            status: res.status,
            ...digest,
            ...headers,
          } satisfies PublicFetchResult;
        },
        catch: (error) =>
          new MirrorError({
            code: "REMOTE_READ_FAILED",
            message: `HTTP GET failed for ${url}: ${error instanceof Error ? error.message : String(error)}`,
          }),
      }),
  };
}

const downloadGitHubRelease = Effect.fn("downloadGitHubRelease")(function* (
  tag: string,
  repo: string | undefined,
  destDir: string,
) {
  const args = ["release", "download", tag, "--dir", destDir, "--clobber"];
  if (repo) {
    args.push("--repo", repo);
  }
  yield* runExternalCommand("gh", args);

  const viewArgs = ["release", "view", tag, "--json", "isPrerelease"];
  if (repo) {
    viewArgs.push("--repo", repo);
  }
  const viewOut = yield* runExternalCommand("gh", viewArgs);
  const parsed = yield* Effect.try({
    try: () => decodeReleaseViewJson(viewOut),
    catch: (error) =>
      new MirrorError({
        code: "REMOTE_READ_FAILED",
        message: `Invalid gh release view JSON for ${tag}: ${String(error)}`,
      }),
  });
  return Boolean(parsed.isPrerelease);
});

const publishR2MirrorCommand = Command.make(
  "publish-r2-mirror",
  {
    tag: Flag.String("tag").pipe(Flag.withDescription("GitHub Release tag (e.g. v0.3.4).")),
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Optional GitHub repository owner/name."),
      Flag.optional,
    ),
    stagingDir: Flag.String("staging-dir").pipe(
      Flag.withDescription("Optional local directory with downloaded release assets."),
      Flag.optional,
    ),
    keep: Flag.Int("keep").pipe(
      Flag.withDescription("Number of recent stable versions to retain."),
      Flag.withDefault(DEFAULT_KEEP_STABLE_VERSIONS),
    ),
    prune: Flag.Boolean("prune").pipe(
      Flag.withDescription("Execute deletion of old stable versions beyond --keep."),
      Flag.withDefault(false),
    ),
    pruneDryRun: Flag.Boolean("prune-dry-run").pipe(
      Flag.withDescription("Report old stable versions that would be deleted without deleting."),
      Flag.withDefault(true),
    ),
  },
  ({ tag, repo, stagingDir, keep, prune, pruneDryRun }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const envEntries = yield* Effect.all({
          R2_ACCOUNT_ID: Config.String("R2_ACCOUNT_ID").pipe(Config.withDefault("")),
          R2_ACCESS_KEY_ID: Config.String("R2_ACCESS_KEY_ID").pipe(Config.withDefault("")),
          R2_SECRET_ACCESS_KEY: Config.String("R2_SECRET_ACCESS_KEY").pipe(Config.withDefault("")),
          R2_BUCKET: Config.String("R2_BUCKET").pipe(Config.withDefault("")),
          N9_DOWNLOAD_BASE_URL: Config.String("N9_DOWNLOAD_BASE_URL").pipe(Config.withDefault("")),
        });
        const configResult = yield* resolveR2Config(envEntries);
        if (configResult.status === "skip") {
          yield* Console.log(configResult.reason);
          return;
        }
        const config = configResult.config;

        const fs = yield* FileSystem.FileSystem;
        let resolvedStagingDir: string;
        let isPrerelease = false;
        if (Option.isSome(stagingDir)) {
          resolvedStagingDir = stagingDir.value;
        } else {
          resolvedStagingDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-gh-release-" });
          isPrerelease = yield* downloadGitHubRelease(
            tag,
            Option.getOrUndefined(repo),
            resolvedStagingDir,
          );
        }

        const store = yield* makeAwsS3Store(config);
        const result = yield* runMirrorSync(
          {
            tag,
            isPrerelease,
            stagingDir: resolvedStagingDir,
            downloadBaseUrl: config.downloadBaseUrl,
            keepStableVersions: keep,
            prune,
            pruneDryRun,
          },
          {
            store,
            http: makeFetchPublicHttpClient(),
          },
        );

        yield* Console.log(
          encodeUnknownJson({
            version: result.version,
            isPrerelease: result.isPrerelease,
            uploadedVersioned: result.uploadedVersioned.length,
            skippedVersioned: result.skippedVersioned.length,
            updatedRootManifests: result.updatedRootManifests,
            skippedRootManifests: result.skippedRootManifests,
            rootUpdated: result.rootUpdated,
            prunePlan: result.prunePlan,
            deletedPrefixes: result.deletedPrefixes,
          }),
        );
      }),
    ),
).pipe(
  Command.withDescription(
    "Verify GitHub Release artifacts, sync them idempotently to Cloudflare R2, and plan retention pruning.",
  ),
);

if (import.meta.main) {
  Command.run(publishR2MirrorCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
