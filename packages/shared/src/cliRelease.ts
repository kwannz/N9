// 职责：统一发布 Feed 目录、三架构归档命名、受信 HTTPS URL 校验、最新版本元数据与 SHA256SUMS 解析。
// 边界：纯共享逻辑，无 Node/Effect 运行时依赖；只做格式、协议与受信域名判定，不发起网络请求。
// 不变量：只接受受信 HTTPS Feed（测试放行 loopback）；非受信主机、明文 HTTP、重定向跨域与环境注入一律 fail-closed。
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { readN9Env } from "./n9Env.ts";
import { compareSemverVersions } from "./semver.ts";

/** The GitHub repository this build's source, issues, docs and releases live in. */
export const RELEASE_FEED_REPOSITORY = "kwannz/N9";
export const N9_REPOSITORY_URL = `https://github.com/${RELEASE_FEED_REPOSITORY}`;
/** Files on that repository's main branch, as raw text. */
export const N9_REPOSITORY_RAW_URL = `https://raw.githubusercontent.com/${RELEASE_FEED_REPOSITORY}/main`;
export const CLI_RELEASES_PAGE_URL = `${N9_REPOSITORY_URL}/releases`;
/** Where the user guide says how to get the `n9` command. */
export const CLI_INSTALL_GUIDE_URL = `${N9_REPOSITORY_URL}/blob/main/docs/user/install.md#command-line`;
export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";
export const CLI_RELEASE_BASE_URL_ENV = "N9CODE_RELEASE_BASE_URL";
export const CLI_RELEASE_BASE_URL_ALIAS_ENV = "N9_RELEASE_BASE_URL";
export const N9CODE_DESKTOP_UPDATE_FEED_URL_ENV = "N9CODE_DESKTOP_UPDATE_FEED_URL";
/** The fork's release-fork.yml publishes each vX.Y.Z tag as a flat GitHub Release, read as a feed. */
export const DEFAULT_RELEASE_FEED_URL = `https://github.com/${RELEASE_FEED_REPOSITORY}/releases`;
/** Own-domain Cloudflare R2 mirror used as the preferred feed for Mainland China and direct downloads. */
export const DEFAULT_MIRROR_RELEASE_FEED_URL = "https://download.berserkapi.com";
/** Built-in default candidate order: R2 mirror first, then GitHub Releases. */
export const DEFAULT_RELEASE_FEED_CANDIDATES = [
  DEFAULT_MIRROR_RELEASE_FEED_URL,
  DEFAULT_RELEASE_FEED_URL,
] as const;
const TRUSTED_RELEASE_FEED_HOSTS = ["download.berserkapi.com"] as const;
// github.com hosts every repository, so only these repositories' release feeds are trusted.
const TRUSTED_GITHUB_RELEASE_REPOSITORIES = [RELEASE_FEED_REPOSITORY] as const;
// Where github.com/<owner>/<repo>/releases/download redirects asset downloads.
const GITHUB_RELEASE_ASSET_HOSTS = [
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
] as const;
const GITHUB_RELEASE_FEED_PATH = /^\/([^/]+)\/([^/]+)\/releases(?:\/latest\/download)?\/*$/u;
const LATEST_RELEASE_MANIFEST_FILE = "latest-release.json";
const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

// Keep archive keys aligned with the minimal 3-architecture release matrix:
// macOS arm64, Linux x64, and Windows x64. Node single-executables do not support
// darwin-x64 and segfault at startup.
export const CLI_ARCHIVE_PLATFORM_KEYS = ["darwin-arm64", "linux-x64", "win32-x64"] as const;
export type CliArchivePlatformKey = (typeof CLI_ARCHIVE_PLATFORM_KEYS)[number];

export function cliArchivePlatformKey(
  platform: NodeJS.Platform,
  arch: string,
): CliArchivePlatformKey | undefined {
  const key = `${platform}-${arch}`;
  return CLI_ARCHIVE_PLATFORM_KEYS.find((candidate) => candidate === key);
}

/** Use System32 bsdtar on Windows; Git-for-Windows GNU tar cannot open zip archives. */
export function cliArchiveTarCommand(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
  return `${systemRoot}\\System32\\tar.exe`;
}

export function cliArchiveFileName(version: string, platformKey: CliArchivePlatformKey): string {
  return `n9-${version}-${platformKey}.${platformKey.startsWith("win32") ? "zip" : "tar.gz"}`;
}

/** The install script's one-liner for exactly `version`: PowerShell on Windows, sh elsewhere. */
export function cliInstallVersionCommand(version: string, windows = false): string {
  return windows
    ? `$env:N9_VERSION='${version}'; irm ${N9_REPOSITORY_RAW_URL}/scripts/install.ps1 | iex`
    : `curl -fsSL ${N9_REPOSITORY_RAW_URL}/scripts/install.sh | N9_VERSION=${version} sh`;
}

const CLI_RELEASE_DEFAULT_BASE_URL = DEFAULT_RELEASE_FEED_URL;

/** `segments` added to `baseUrl`'s path, keeping its query, such as a signed mirror URL's token. */
function releaseAssetUrl(baseUrl: string, ...segments: ReadonlyArray<string>): string {
  const url = new URL(baseUrl);
  url.pathname = [url.pathname.replace(/\/+$/, ""), ...segments.map(encodeURIComponent)].join("/");
  return url.toString();
}

/**
 * `https://github.com/<owner>/<repo>/releases` when `baseUrl` is a GitHub-release feed, whose
 * files sit flat on each release instead of under `v<version>/`.
 */
function githubReleaseFeedBase(baseUrl: string): string | undefined {
  const url = URL.parse(baseUrl.trim());
  if (url === null || url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") {
    return undefined;
  }
  if (url.port !== "" || url.username !== "" || url.password !== "" || url.search !== "") {
    return undefined;
  }
  const match = GITHUB_RELEASE_FEED_PATH.exec(url.pathname);
  if (match === null) return undefined;
  return `https://github.com/${match[1]}/${match[2]}/releases`;
}

function isTrustedGithubReleaseFeed(baseUrl: string): boolean {
  const base = githubReleaseFeedBase(baseUrl)?.toLowerCase();
  return TRUSTED_GITHUB_RELEASE_REPOSITORIES.some(
    (repository) => base === `https://github.com/${repository}/releases`.toLowerCase(),
  );
}

/** Where release `version`'s files sit: `v<version>` under a feed, or that tag's GitHub downloads. */
export function cliReleaseVersionBaseUrl(
  version: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  const feed = baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL;
  const github = githubReleaseFeedBase(feed);
  if (github !== undefined) return releaseAssetUrl(github, "download", `v${version}`);
  return releaseAssetUrl(feed, `v${version}`);
}

export function cliReleaseAssetUrl(
  version: string,
  fileName: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return releaseAssetUrl(cliReleaseVersionBaseUrl(version, baseUrl), fileName);
}

/** A file at the feed root (latest-release.json, latest*.yml), or the latest GitHub release's asset. */
export function latestReleaseFileUrl(baseUrl: string, fileName: string): string {
  const github = githubReleaseFeedBase(baseUrl);
  if (github !== undefined) return releaseAssetUrl(github, "latest", "download", fileName);
  return releaseAssetUrl(baseUrl, fileName);
}

/**
 * The base URL electron-updater's generic provider needs: it appends `latest*.yml` itself, and
 * GitHub answers `/releases/latest.yml` with an HTML page and status 200.
 */
export function desktopUpdaterFeedUrl(baseUrl: string): string {
  const github = githubReleaseFeedBase(baseUrl);
  return github === undefined ? baseUrl : `${github}/latest/download`;
}

export function latestReleaseManifestUrl(baseUrl: string): string {
  return latestReleaseFileUrl(baseUrl, LATEST_RELEASE_MANIFEST_FILE);
}

/** The page a person opens to download release `version` by hand. */
export function releaseDownloadPageUrl(
  version: string,
  baseUrl: string = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  const github = githubReleaseFeedBase(baseUrl);
  if (github !== undefined) return releaseAssetUrl(github, "tag", `v${version}`);
  return `${releaseAssetUrl(baseUrl, `v${version}`)}/`;
}

export function isLoopbackFeedHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "[::1]" ||
    normalized === "::1"
  );
}

function parseFeedUrl(raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") return undefined;
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.hostname === "") return undefined;
  return url;
}

function normalizeFeedBaseUrl(url: URL): string {
  const github = githubReleaseFeedBase(url.toString());
  if (github !== undefined) return github;
  const pathname = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${pathname}${url.search}`;
}

function isTrustedHostname(hostname: string, trustedHosts: ReadonlyArray<string>): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/u, "");
  if (normalized === "[::1]" || normalized === "::1") return false;
  return trustedHosts.some((host) => normalized === host.toLowerCase().replace(/\.+$/u, ""));
}

export interface ReleaseFeedUrlOptions {
  /** Admin/build configured feed may target any HTTPS host; runtime env injection uses the allowlist. */
  readonly allowAnyHttpsHost?: boolean;
  readonly trustedHosts?: ReadonlyArray<string>;
  readonly allowLoopback?: boolean;
}

/**
 * Validates and normalizes a release feed base URL. Non-loopback feeds must use HTTPS; runtime
 * allowlists default to the built-in trusted hosts, while build/admin config may opt into any HTTPS host.
 */
export function resolveTrustedReleaseFeedUrl(
  raw: string | undefined | null,
  options: ReleaseFeedUrlOptions = {},
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const url = parseFeedUrl(trimmed);
  if (url === undefined) return undefined;

  const allowLoopback = options.allowLoopback ?? true;
  if (isLoopbackFeedHostname(url.hostname)) {
    if (!allowLoopback) return undefined;
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return normalizeFeedBaseUrl(url);
  }
  if (url.protocol !== "https:") return undefined;
  if (options.allowAnyHttpsHost === true) return normalizeFeedBaseUrl(url);
  if (options.trustedHosts === undefined && isTrustedGithubReleaseFeed(trimmed)) {
    return normalizeFeedBaseUrl(url);
  }
  const trustedHosts = options.trustedHosts ?? TRUSTED_RELEASE_FEED_HOSTS;
  if (!isTrustedHostname(url.hostname, trustedHosts)) return undefined;
  return normalizeFeedBaseUrl(url);
}

export function resolveDefaultReleaseFeedCandidates(): ReadonlyArray<string> {
  return DEFAULT_RELEASE_FEED_CANDIDATES;
}

/** `N9_RELEASE_BASE_URL` overrides `N9CODE_RELEASE_BASE_URL` (matching `applyN9EnvAliases`, including blank); untrusted values pass through to fail closed. */
export function resolveReleaseBaseUrlEnv(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return readN9Env(env, "RELEASE_BASE_URL")?.trim() || undefined;
}

/** Explicit non-empty URLs stay single-candidate (or `undefined` when untrusted); blank values fall back to default mirror order. */
export function resolveTrustedReleaseFeedCandidates(
  configuredBaseUrl?: string | null,
): ReadonlyArray<string> | undefined {
  const trimmed = configuredBaseUrl?.trim();
  if (trimmed !== undefined && trimmed !== "") {
    const trusted = resolveTrustedReleaseFeedUrl(trimmed);
    return trusted === undefined ? undefined : [trusted];
  }
  return resolveDefaultReleaseFeedCandidates();
}

export function isTrustedReleaseFeedUrl(
  raw: string | undefined | null,
  options: ReleaseFeedUrlOptions = {},
): boolean {
  return resolveTrustedReleaseFeedUrl(raw, options) !== undefined;
}

/** Validates an administrator/build-configured HTTPS feed URL (any HTTPS host, loopback for local tests). */
export function resolveConfiguredReleaseFeedUrl(
  raw: string | undefined | null,
): string | undefined {
  return resolveTrustedReleaseFeedUrl(raw, { allowAnyHttpsHost: true });
}

function releaseFeedOriginOf(raw: string | undefined | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const url = parseFeedUrl(raw);
  return url?.origin;
}

/**
 * Whether a response that ended at `candidateUrl` stayed within the feed. A GitHub-release feed
 * may end in its own repository's releases or on GitHub's release-asset hosts.
 */
export function isSameReleaseFeedOrigin(candidateUrl: string, trustedBaseUrl: string): boolean {
  const candidate = parseFeedUrl(candidateUrl);
  const trusted = parseFeedUrl(trustedBaseUrl);
  if (candidate === undefined || trusted === undefined) return false;
  const github = githubReleaseFeedBase(trustedBaseUrl);
  if (github === undefined) return candidate.origin === trusted.origin;
  if (candidate.protocol !== "https:" || candidate.port !== "") return false;
  const host = candidate.hostname.toLowerCase();
  if (GITHUB_RELEASE_ASSET_HOSTS.some((assetHost) => host === assetHost)) return true;
  return (
    host === "github.com" &&
    `${candidate.origin}${candidate.pathname}`.toLowerCase().startsWith(`${github.toLowerCase()}/`)
  );
}

export type ServerReleaseFeedResolution =
  | {
      readonly ok: true;
      readonly url: string;
      readonly origin: string;
      readonly configuredByPolicy: boolean;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolves the single server release feed. Managed policy wins; runtime env must match the trusted
 * host allowlist (or explicit loopback test host); malformed/untrusted injection fails closed.
 */
export function resolveServerReleaseFeed(input: {
  readonly policyFeedUrl?: string | undefined;
  readonly envFeedUrl?: string | undefined;
  readonly defaultFeedUrl?: string | undefined;
}): ServerReleaseFeedResolution {
  const policyRaw = input.policyFeedUrl?.trim();
  if (policyRaw) {
    const url = resolveConfiguredReleaseFeedUrl(policyRaw);
    if (url === undefined) {
      return {
        ok: false,
        reason: "The managed update mirror URL is not a trusted HTTPS source.",
      };
    }
    return { ok: true, url, origin: releaseFeedOriginOf(url)!, configuredByPolicy: true };
  }
  const envRaw = input.envFeedUrl?.trim();
  const url =
    envRaw === undefined || envRaw === ""
      ? resolveTrustedReleaseFeedUrl(input.defaultFeedUrl ?? DEFAULT_RELEASE_FEED_URL)
      : resolveTrustedReleaseFeedUrl(envRaw);
  if (url === undefined) {
    return {
      ok: false,
      reason: "The configured update feed URL is not a trusted HTTPS source.",
    };
  }
  return { ok: true, url, origin: releaseFeedOriginOf(url)!, configuredByPolicy: false };
}

export type ServerReleaseFeedCandidatesResolution =
  | {
      readonly ok: true;
      readonly urls: ReadonlyArray<string>;
      readonly configuredByPolicy: boolean;
      readonly isDefault: boolean;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolves ordered server release feed candidates. Explicit policy or env values stay single-source
 * (failing closed when untrusted); unset/blank values return `DEFAULT_RELEASE_FEED_CANDIDATES`.
 */
export function resolveServerReleaseFeedCandidates(input: {
  readonly policyFeedUrl?: string | undefined;
  readonly envFeedUrl?: string | undefined;
}): ServerReleaseFeedCandidatesResolution {
  const policyRaw = input.policyFeedUrl?.trim();
  const envRaw = input.envFeedUrl?.trim();
  const resolved = resolveServerReleaseFeed({
    policyFeedUrl: policyRaw,
    envFeedUrl: envRaw,
  });
  if (!resolved.ok) return resolved;
  const hasExplicitFeed =
    (policyRaw !== undefined && policyRaw !== "") || (envRaw !== undefined && envRaw !== "");
  if (hasExplicitFeed) {
    return {
      ok: true,
      urls: [resolved.url],
      configuredByPolicy: resolved.configuredByPolicy,
      isDefault: false,
    };
  }
  return {
    ok: true,
    urls: DEFAULT_RELEASE_FEED_CANDIDATES,
    configuredByPolicy: false,
    isDefault: true,
  };
}

export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const checksums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      checksums.set(match[2], match[1].toLowerCase());
    }
  }
  return checksums;
}

export type CliReleaseChannel = "stable" | "nightly" | "preview";
export const CLI_RELEASE_CHANNELS: ReadonlyArray<CliReleaseChannel> = [
  "stable",
  "nightly",
  "preview",
];

export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(version)?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

/** Whether updating between these versions crosses Stable and Nightly. Preview builds cross nothing.
 * Hosts refuse a crossing outside a track switch, which checks the database first. */
export function crossesReleaseTrack(fromVersion: string, toVersion: string): boolean {
  const from = cliReleaseChannelOf(fromVersion);
  const to = cliReleaseChannelOf(toVersion);
  return from !== to && from !== "preview" && to !== "preview";
}

/** The desktop update track a build belongs to. Preview builds have no feed and read as Stable. */
export function desktopUpdateChannelOf(version: string): "latest" | "nightly" {
  return cliReleaseChannelOf(version) === "nightly" ? "nightly" : "latest";
}

/**
 * The update feed file a desktop app on this platform reads, which an update mirror publishes at
 * its root beside the release's CLI archives.
 */
export function updateFeedFileName(
  channel: "latest" | "nightly",
  platform: NodeJS.Platform,
  _arch: string,
): string {
  if (platform === "darwin") return `${channel}-mac.yml`;
  if (platform === "linux") return `${channel}-linux.yml`;
  return `${channel}.yml`;
}

/** Whether a track switch may install `found` after its database check cleared `checked`: any build
 * on the switch's track at least as new, since later releases only add migrations. */
export function acceptsTrackSwitchRelease(
  found: string,
  channel: "latest" | "nightly",
  checked: string,
): boolean {
  return (
    cliReleaseChannelOf(found) === (channel === "nightly" ? "nightly" : "stable") &&
    compareSemverVersions(found, checked) >= 0
  );
}

/** Page until the channel matches; nightlies can push preview/stable releases past the first page. */
export function cliReleaseIndexPageUrl(page: number): string {
  return `https://api.github.com/repos/${RELEASE_FEED_REPOSITORY}/releases?per_page=100&page=${page}`;
}

/** Draft assets are not publicly downloadable; include them only when authenticated. */
export function newestCliReleaseVersion(
  releases: ReadonlyArray<{
    readonly tag_name: string;
    readonly draft?: boolean | undefined;
  }>,
  channel: CliReleaseChannel,
  options?: { readonly includeDrafts?: boolean },
): string | undefined {
  for (const release of releases) {
    if (release.draft && options?.includeDrafts !== true) continue;
    const version = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(release.tag_name)?.[1];
    if (version === undefined) continue;
    if (cliReleaseChannelOf(version) === channel) return version;
  }
  return undefined;
}

const NpmReleaseMigrationManifest = Schema.Struct({
  databaseMigration: Schema.optionalKey(Schema.Int),
  n9code: Schema.optionalKey(Schema.Struct({ databaseMigration: Schema.optionalKey(Schema.Int) })),
});
const decodeNpmReleaseMigrationManifest = Schema.decodeUnknownOption(NpmReleaseMigrationManifest);

export interface LatestReleaseMetadata {
  readonly version: string;
  readonly databaseMigration?: number;
}

function extractDatabaseMigration(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const decoded = Option.getOrUndefined(decodeNpmReleaseMigrationManifest(value));
  if (decoded === undefined) return undefined;
  const migration = decoded.databaseMigration ?? decoded.n9code?.databaseMigration;
  return typeof migration === "number" && Number.isInteger(migration) && migration >= 0
    ? migration
    : undefined;
}

/** Parses `latest-release.json` in either flat or legacy `n9code.databaseMigration` shape. */
export function parseLatestReleaseMetadata(value: unknown): LatestReleaseMetadata | undefined {
  let input = value;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input) as unknown;
    } catch {
      return undefined;
    }
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const version = (input as Record<string, unknown>).version;
  if (typeof version !== "string" || !RELEASE_VERSION_PATTERN.test(version)) return undefined;
  const databaseMigration = extractDatabaseMigration(input);
  return {
    version,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
  };
}
