// 职责：统一发布 Feed 目录、三架构归档命名、受信 HTTPS URL 校验、最新版本元数据与 SHA256SUMS 解析。
// 边界：纯共享逻辑，无 Node/Effect 运行时依赖；只做格式、协议与受信域名判定，不发起网络请求。
// 不变量：只接受受信 HTTPS Feed（测试放行 loopback）；非受信主机、明文 HTTP、重定向跨域与环境注入一律 fail-closed。
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { compareSemverVersions } from "./semver.ts";

const CLI_RELEASE_REPOSITORY = "pingdotgg/t4code";
export const CLI_RELEASES_PAGE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases`;
export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";
export const CLI_RELEASE_BASE_URL_ENV = "T4CODE_RELEASE_BASE_URL";
export const T4CODE_DESKTOP_UPDATE_FEED_URL_ENV = "T4CODE_DESKTOP_UPDATE_FEED_URL";
/** 统一 Generic HTTPS 静态更新源默认根地址；fork 可在受信域名常量中替换。 */
export const DEFAULT_RELEASE_FEED_URL = "https://t4.codes/t4";
export const TRUSTED_RELEASE_FEED_HOSTS = ["t4.codes", "releases.t4.codes"] as const;
export const LATEST_RELEASE_MANIFEST_FILE = "latest-release.json";
export const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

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
  return `t4-${version}-${platformKey}.${platformKey.startsWith("win32") ? "zip" : "tar.gz"}`;
}

const CLI_RELEASE_DEFAULT_BASE_URL = DEFAULT_RELEASE_FEED_URL;

export function cliReleaseDownloadBaseUrl(
  version: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return `${(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL).replace(/\/+$/, "")}/v${version}`;
}

/** `segments` added to `baseUrl`'s path, keeping its query, such as a signed mirror URL's token. */
export function releaseAssetUrl(baseUrl: string, ...segments: ReadonlyArray<string>): string {
  const url = new URL(baseUrl);
  url.pathname = [url.pathname.replace(/\/+$/, ""), ...segments.map(encodeURIComponent)].join("/");
  return url.toString();
}

/** A file of release `version`, from `baseUrl` laid out with `v<version>/` under it. */
export function cliReleaseAssetUrl(
  version: string,
  fileName: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return releaseAssetUrl(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL, `v${version}`, fileName);
}

export function latestReleaseManifestUrl(baseUrl: string): string {
  return releaseAssetUrl(baseUrl, LATEST_RELEASE_MANIFEST_FILE);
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
  const trustedHosts = options.trustedHosts ?? TRUSTED_RELEASE_FEED_HOSTS;
  if (!isTrustedHostname(url.hostname, trustedHosts)) return undefined;
  return normalizeFeedBaseUrl(url);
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

export function releaseFeedOriginOf(raw: string | undefined | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const url = parseFeedUrl(raw);
  return url?.origin;
}

export function isSameReleaseFeedOrigin(candidateUrl: string, trustedBaseUrl: string): boolean {
  const candidate = parseFeedUrl(candidateUrl);
  const trusted = parseFeedUrl(trustedBaseUrl);
  return candidate !== undefined && trusted !== undefined && candidate.origin === trusted.origin;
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
  return `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=${page}`;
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
  t4code: Schema.optionalKey(Schema.Struct({ databaseMigration: Schema.optionalKey(Schema.Int) })),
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
  const migration = decoded.databaseMigration ?? decoded.t4code?.databaseMigration;
  return typeof migration === "number" && Number.isInteger(migration) && migration >= 0
    ? migration
    : undefined;
}

/** Highest database migration a release knows, from its npm manifest or Generic Feed metadata. */
export function npmReleaseDatabaseMigration(manifest: unknown): number | undefined {
  return extractDatabaseMigration(manifest);
}

/** Parses `latest-release.json` in either flat or legacy `t4code.databaseMigration` shape. */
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
