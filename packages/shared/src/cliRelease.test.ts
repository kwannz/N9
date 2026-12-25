// 职责：守护共享发布 Feed 的纯净校验：版本比较、受信域名/URL、SHA256SUMS 与 latest-release 元数据解析。
// 边界：纯函数与 fast-check 属性测试；不发起网络请求，不读写文件。
// 不变量：个人版托管开关恒为 false；非受信/明文/跨域伪装 URL 与畸形校验和必须 fail-closed。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  CLI_ARCHIVE_PLATFORM_KEYS,
  CLI_RELEASE_BASE_URL_ALIAS_ENV,
  CLI_RELEASE_BASE_URL_ENV,
  DEFAULT_MIRROR_RELEASE_FEED_URL,
  DEFAULT_RELEASE_FEED_CANDIDATES,
  DEFAULT_RELEASE_FEED_URL,
  cliArchiveFileName,
  cliArchivePlatformKey,
  cliArchiveTarCommand,
  isLoopbackFeedHostname,
  isSameReleaseFeedOrigin,
  isTrustedReleaseFeedUrl,
  cliReleaseAssetUrl,
  cliReleaseIndexPageUrl,
  cliReleaseVersionBaseUrl,
  desktopUpdaterFeedUrl,
  CLI_RELEASES_PAGE_URL,
  latestReleaseFileUrl,
  latestReleaseManifestUrl,
  releaseDownloadPageUrl,
  newestCliReleaseVersion,
  parseChecksums,
  parseLatestReleaseMetadata,
  resolveConfiguredReleaseFeedUrl,
  resolveDefaultReleaseFeedCandidates,
  resolveReleaseBaseUrlEnv,
  resolveServerReleaseFeed,
  resolveServerReleaseFeedCandidates,
  resolveTrustedReleaseFeedCandidates,
  resolveTrustedReleaseFeedUrl,
} from "./cliRelease.ts";
import { N9_HOSTED_SERVICES_ENABLED, N9_SELF_UPDATE_ENABLED } from "./personalBuild.ts";
import { compareSemverVersions } from "./semver.ts";

describe("cliRelease", () => {
  it("keeps hosted services off while enabling independent trusted-feed self updates", () => {
    expect(N9_HOSTED_SERVICES_ENABLED).toBe(false);
    expect(N9_SELF_UPDATE_ENABLED).toBe(true);
    expect(resolveServerReleaseFeed({ envFeedUrl: DEFAULT_RELEASE_FEED_URL })).toEqual({
      ok: true,
      url: DEFAULT_RELEASE_FEED_URL,
      origin: "https://github.com",
      configuredByPolicy: false,
    });
    expect(resolveServerReleaseFeed({ envFeedUrl: "https://evil.example/n9" })).toEqual({
      ok: false,
      reason: "The configured update feed URL is not a trusted HTTPS source.",
    });
  });

  it("sends electron-updater to the latest release's files for every GitHub feed spelling", () => {
    const segment = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,20}$/);
    fc.assert(
      fc.property(
        segment,
        segment,
        fc.constantFrom("https://github.com", "https://GitHub.com", "HTTPS://github.com:443"),
        fc.constantFrom("", "/latest/download"),
        fc.constantFrom("", "/", "//"),
        fc.constantFrom("", " "),
        (owner, repo, origin, suffix, slashes, space) => {
          const raw = `${space}${origin}/${owner}/${repo}/releases${suffix}${slashes}${space}`;
          const configured = resolveConfiguredReleaseFeedUrl(raw);
          const releases = `https://github.com/${owner}/${repo}/releases`;
          // The CLI keeps the repository's releases URL; only electron-updater needs the long one.
          expect(configured).toBe(releases);
          for (const accepted of [raw, configured!]) {
            const url = desktopUpdaterFeedUrl(accepted);
            expect(url).toBe(`${releases}/latest/download`);
            expect(desktopUpdaterFeedUrl(url)).toBe(url);
            // electron-updater resolves the manifest against the base with one trailing slash.
            expect(new URL("latest.yml", `${url}/`).href).toBe(
              latestReleaseFileUrl(releases, "latest.yml"),
            );
          }
        },
      ),
    );
    for (const other of [
      "https://download.berserkapi.com/n9",
      "http://localhost:4141",
      "https://mirror.example/a/b/releases?token=x",
      "https://github.com/kwannz/N9/releases/download/v0.3.0",
    ]) {
      expect(desktopUpdaterFeedUrl(other)).toBe(other);
    }
  });

  it("aligns CLI archive naming with the three supported platforms", () => {
    expect(CLI_ARCHIVE_PLATFORM_KEYS).toEqual(["darwin-arm64", "linux-x64", "win32-x64"]);
    expect(cliArchivePlatformKey("darwin", "arm64")).toBe("darwin-arm64");
    expect(cliArchivePlatformKey("linux", "x64")).toBe("linux-x64");
    expect(cliArchivePlatformKey("win32", "x64")).toBe("win32-x64");
    expect(cliArchivePlatformKey("darwin", "x64")).toBeUndefined();
    expect(cliArchivePlatformKey("linux", "arm64")).toBeUndefined();
    expect(cliArchivePlatformKey("win32", "arm64")).toBeUndefined();
    expect(cliArchiveFileName("1.2.3", "darwin-arm64")).toBe("n9-1.2.3-darwin-arm64.tar.gz");
    expect(cliArchiveFileName("1.2.3", "linux-x64")).toBe("n9-1.2.3-linux-x64.tar.gz");
    expect(cliArchiveFileName("1.2.3", "win32-x64")).toBe("n9-1.2.3-win32-x64.zip");
  });

  it("validates trusted HTTPS feeds and only permits explicit loopback test hosts", () => {
    expect(isTrustedReleaseFeedUrl("https://n9.codes/n9")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://releases.n9.codes/n9/")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://download.berserkapi.com")).toBe(true);
    expect(isTrustedReleaseFeedUrl("https://download.berserkapi.com/")).toBe(true);
    expect(isTrustedReleaseFeedUrl("http://download.berserkapi.com")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://download.berserkapi.com.evil.example")).toBe(false);
    expect(resolveDefaultReleaseFeedCandidates()).toEqual([
      DEFAULT_MIRROR_RELEASE_FEED_URL,
      DEFAULT_RELEASE_FEED_URL,
    ]);
    expect(
      isSameReleaseFeedOrigin(
        "https://download.berserkapi.com/v0.3.4/N9-x86_64.AppImage",
        "https://download.berserkapi.com",
      ),
    ).toBe(true);
    expect(
      isSameReleaseFeedOrigin(
        "https://evil.example/v0.3.4/N9-x86_64.AppImage",
        "https://download.berserkapi.com",
      ),
    ).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://download.berserkapi.com.evil.example/n9")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://download.berserkapi.com@evil.example/n9")).toBe(false);
    expect(isTrustedReleaseFeedUrl("http://download.berserkapi.com/n9")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://evil.example/n9")).toBe(false);
    expect(isTrustedReleaseFeedUrl("file:///var/n9")).toBe(false);
    expect(isTrustedReleaseFeedUrl("http://127.0.0.1:4311/n9")).toBe(true);
    expect(isTrustedReleaseFeedUrl("http://localhost:4311/n9")).toBe(true);
    expect(isTrustedReleaseFeedUrl("http://[::1]:4311/n9")).toBe(true);
    expect(isTrustedReleaseFeedUrl("http://127.0.0.2:4311/n9")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://user:pass@download.berserkapi.com/n9")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://download.berserkapi.com/n9#frag")).toBe(false);
    expect(resolveTrustedReleaseFeedUrl("https://download.berserkapi.com/n9/")).toBe(
      "https://download.berserkapi.com/n9",
    );
    expect(latestReleaseManifestUrl("https://download.berserkapi.com/n9")).toBe(
      "https://download.berserkapi.com/n9/latest-release.json",
    );
    expect(
      isSameReleaseFeedOrigin(
        "https://download.berserkapi.com/n9/v1/file",
        "https://download.berserkapi.com/n9",
      ),
    ).toBe(true);
    expect(
      isSameReleaseFeedOrigin(
        "https://evil.example/n9/v1/file",
        "https://download.berserkapi.com/n9",
      ),
    ).toBe(false);
    expect(isSameReleaseFeedOrigin("http://127.0.0.1:4311/v1/file", "http://127.0.0.1:4312")).toBe(
      false,
    );
    expect(isLoopbackFeedHostname("localhost")).toBe(true);
    expect(isLoopbackFeedHostname("127.0.0.2")).toBe(false);
    expect(resolveTrustedReleaseFeedCandidates()).toEqual([
      DEFAULT_MIRROR_RELEASE_FEED_URL,
      DEFAULT_RELEASE_FEED_URL,
    ]);
    expect(resolveTrustedReleaseFeedCandidates("   ")).toEqual([
      DEFAULT_MIRROR_RELEASE_FEED_URL,
      DEFAULT_RELEASE_FEED_URL,
    ]);
    expect(resolveTrustedReleaseFeedCandidates("https://download.berserkapi.com/n9/")).toEqual([
      "https://download.berserkapi.com/n9",
    ]);
    expect(resolveTrustedReleaseFeedCandidates("http://evil.example/n9")).toBeUndefined();
    expect(CLI_RELEASE_BASE_URL_ALIAS_ENV).toBe("N9_RELEASE_BASE_URL");
    expect(
      resolveReleaseBaseUrlEnv({
        [CLI_RELEASE_BASE_URL_ALIAS_ENV]: "http://evil.example/n9",
        [CLI_RELEASE_BASE_URL_ENV]: DEFAULT_MIRROR_RELEASE_FEED_URL,
      }),
    ).toBe("http://evil.example/n9");
    expect(
      resolveReleaseBaseUrlEnv({
        [CLI_RELEASE_BASE_URL_ALIAS_ENV]: "   ",
        [CLI_RELEASE_BASE_URL_ENV]: " https://download.berserkapi.com/n9 ",
      }),
    ).toBeUndefined();
    expect(
      resolveReleaseBaseUrlEnv({
        [CLI_RELEASE_BASE_URL_ALIAS_ENV]: "",
        [CLI_RELEASE_BASE_URL_ENV]: " https://download.berserkapi.com/n9 ",
      }),
    ).toBeUndefined();
    expect(
      resolveReleaseBaseUrlEnv({
        [CLI_RELEASE_BASE_URL_ENV]: " https://download.berserkapi.com/n9 ",
      }),
    ).toBe("https://download.berserkapi.com/n9");
    expect(
      resolveReleaseBaseUrlEnv({
        [CLI_RELEASE_BASE_URL_ALIAS_ENV]: "",
        [CLI_RELEASE_BASE_URL_ENV]: "  ",
      }),
    ).toBeUndefined();
    expect(resolveServerReleaseFeedCandidates({})).toEqual({
      ok: true,
      urls: DEFAULT_RELEASE_FEED_CANDIDATES,
      configuredByPolicy: false,
      isDefault: true,
    });
  });

  it("enforces readN9Env precedence and fail-closed candidate resolution", () => {
    const trustedArb = fc.constantFrom(
      "https://download.berserkapi.com",
      "https://download.berserkapi.com/n9/",
      "https://github.com/kwannz/N9/releases/",
      "http://127.0.0.1:4311/n9",
    );
    const untrustedArb = fc.constantFrom(
      "http://download.berserkapi.com",
      "https://evil.example/n9",
      "https://github.com/evil/N9/releases",
      "not-a-url",
    );
    const blankArb = fc.constantFrom<string | undefined>(undefined, "", "   ");
    const witnesses = {
      aliasUntrustedBlocked: 0,
      aliasTrustedSingle: 0,
      aliasBlankOverridesPrimary: 0,
      primaryFallback: 0,
      defaultPair: 0,
    };
    fc.assert(
      fc.property(
        fc.oneof(trustedArb, untrustedArb, blankArb),
        fc.oneof(trustedArb, untrustedArb, blankArb),
        fc.constantFrom("", " "),
        (aliasRaw, primaryRaw, pad) => {
          const env = {
            [CLI_RELEASE_BASE_URL_ALIAS_ENV]:
              aliasRaw === undefined ? undefined : `${pad}${aliasRaw}${pad}`,
            [CLI_RELEASE_BASE_URL_ENV]:
              primaryRaw === undefined ? undefined : `${pad}${primaryRaw}${pad}`,
          };
          const resolved = resolveReleaseBaseUrlEnv(env);
          const candidates = resolveTrustedReleaseFeedCandidates(resolved);
          const serverCandidates = resolveServerReleaseFeedCandidates({ envFeedUrl: resolved });
          const primaryTrimmed = primaryRaw?.trim() || "";
          if (aliasRaw !== undefined) {
            const aliasTrimmed = aliasRaw.trim();
            if (aliasTrimmed === "") {
              expect(resolved).toBeUndefined();
              expect(candidates).toEqual(DEFAULT_RELEASE_FEED_CANDIDATES);
              expect(serverCandidates).toEqual({
                ok: true,
                urls: DEFAULT_RELEASE_FEED_CANDIDATES,
                configuredByPolicy: false,
                isDefault: true,
              });
              if (primaryTrimmed !== "") witnesses.aliasBlankOverridesPrimary += 1;
              else witnesses.defaultPair += 1;
            } else {
              expect(resolved).toBe(aliasTrimmed);
              const expected = resolveTrustedReleaseFeedUrl(aliasTrimmed);
              if (expected === undefined) {
                expect(candidates).toBeUndefined();
                expect(serverCandidates.ok).toBe(false);
                witnesses.aliasUntrustedBlocked += 1;
              } else {
                expect(candidates).toEqual([expected]);
                expect(serverCandidates).toEqual({
                  ok: true,
                  urls: [expected],
                  configuredByPolicy: false,
                  isDefault: false,
                });
                witnesses.aliasTrustedSingle += 1;
              }
            }
          } else if (primaryTrimmed !== "") {
            expect(resolved).toBe(primaryTrimmed);
            const expected = resolveTrustedReleaseFeedUrl(primaryTrimmed);
            expect(candidates).toEqual(expected === undefined ? undefined : [expected]);
            expect(serverCandidates.ok).toBe(expected !== undefined);
            witnesses.primaryFallback += 1;
          } else {
            expect(resolved).toBeUndefined();
            expect(candidates).toEqual(DEFAULT_RELEASE_FEED_CANDIDATES);
            expect(serverCandidates).toEqual({
              ok: true,
              urls: DEFAULT_RELEASE_FEED_CANDIDATES,
              configuredByPolicy: false,
              isDefault: true,
            });
            witnesses.defaultPair += 1;
          }
        },
      ),
      { numRuns: 150 },
    );
    expect(witnesses.aliasUntrustedBlocked).toBeGreaterThan(0);
    expect(witnesses.aliasTrustedSingle).toBeGreaterThan(0);
    expect(witnesses.aliasBlankOverridesPrimary).toBeGreaterThan(0);
    expect(witnesses.primaryFallback).toBeGreaterThan(0);
    expect(witnesses.defaultPair).toBeGreaterThan(0);
  });

  it("reads the fork's GitHub Releases as a flat feed and follows only GitHub asset redirects", () => {
    const feed = "https://github.com/kwannz/N9/releases";
    expect(DEFAULT_RELEASE_FEED_URL).toBe(feed);
    expect(resolveTrustedReleaseFeedUrl(`${feed}/`)).toBe(feed);
    expect(resolveTrustedReleaseFeedUrl(`${feed}/latest/download`)).toBe(feed);
    expect(isTrustedReleaseFeedUrl("https://github.com/evil/N9/releases")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://github.com/kwannz/N9/issues")).toBe(false);
    expect(isTrustedReleaseFeedUrl("http://github.com/kwannz/N9/releases")).toBe(false);
    expect(resolveConfiguredReleaseFeedUrl("https://github.com/other/fork/releases/")).toBe(
      "https://github.com/other/fork/releases",
    );

    expect(latestReleaseManifestUrl(feed)).toBe(`${feed}/latest/download/latest-release.json`);
    expect(latestReleaseFileUrl(feed, "latest.yml")).toBe(`${feed}/latest/download/latest.yml`);
    expect(cliReleaseAssetUrl("0.3.0", "SHA256SUMS", feed)).toBe(
      `${feed}/download/v0.3.0/SHA256SUMS`,
    );
    expect(cliReleaseAssetUrl("0.3.0", "n9-0.3.0-linux-x64.tar.gz")).toBe(
      `${feed}/download/v0.3.0/n9-0.3.0-linux-x64.tar.gz`,
    );
    expect(releaseDownloadPageUrl("0.3.0")).toBe(`${feed}/tag/v0.3.0`);
    expect(releaseDownloadPageUrl("1.2.3", "https://download.berserkapi.com/n9")).toBe(
      "https://download.berserkapi.com/n9/v1.2.3/",
    );
    expect(cliReleaseAssetUrl("1.2.3", "SHA256SUMS", "https://download.berserkapi.com/n9")).toBe(
      "https://download.berserkapi.com/n9/v1.2.3/SHA256SUMS",
    );
    expect(cliReleaseVersionBaseUrl("0.3.0")).toBe(`${feed}/download/v0.3.0`);
    expect(cliReleaseVersionBaseUrl("1.2.3", "https://download.berserkapi.com/n9/")).toBe(
      "https://download.berserkapi.com/n9/v1.2.3",
    );
    expect(CLI_RELEASES_PAGE_URL).toBe(feed);
    expect(cliReleaseIndexPageUrl(2)).toBe(
      "https://api.github.com/repos/kwannz/N9/releases?per_page=100&page=2",
    );

    for (const redirect of [
      "https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sig=x",
      "https://objects.githubusercontent.com/github-production-release-asset-2e65be/1/2",
      `${feed}/download/v0.3.0/SHA256SUMS`,
    ]) {
      expect(isSameReleaseFeedOrigin(redirect, feed)).toBe(true);
    }
    for (const redirect of [
      "http://release-assets.githubusercontent.com/a",
      "https://evil.githubusercontent.com/a",
      "https://github.com/evil/N9/releases/download/v0.3.0/SHA256SUMS",
      "https://github.com/kwannz/N9/archive/v0.3.0.zip",
    ]) {
      expect(isSameReleaseFeedOrigin(redirect, feed)).toBe(false);
    }
    expect(
      isSameReleaseFeedOrigin(
        "https://release-assets.githubusercontent.com/a",
        "https://download.berserkapi.com/n9",
      ),
    ).toBe(false);
  });

  it("allows configured build/admin HTTPS mirrors but rejects untrusted env injection", () => {
    expect(resolveConfiguredReleaseFeedUrl("https://updates.example.com/n9/")).toBe(
      "https://updates.example.com/n9",
    );
    expect(resolveConfiguredReleaseFeedUrl("http://updates.example.com/n9")).toBeUndefined();
    expect(
      resolveServerReleaseFeed({
        policyFeedUrl: "https://updates.example.com/n9",
        envFeedUrl: "https://evil.example/n9",
      }),
    ).toMatchObject({ ok: true, url: "https://updates.example.com/n9", configuredByPolicy: true });
    expect(
      resolveServerReleaseFeed({
        envFeedUrl: "http://127.0.0.1:4311/n9",
      }),
    ).toMatchObject({ ok: true, url: "http://127.0.0.1:4311/n9" });
    expect(
      resolveServerReleaseFeed({
        envFeedUrl: "https://updates.example.com/n9",
      }),
    ).toEqual({
      ok: false,
      reason: "The configured update feed URL is not a trusted HTTPS source.",
    });
  });

  it("parses latest-release.json in flat and legacy n9code.databaseMigration shapes", () => {
    expect(
      parseLatestReleaseMetadata({
        version: "1.2.3",
        databaseMigration: 143,
        releasedAt: "2026-12-14T00:00:00.000Z",
      }),
    ).toEqual({ version: "1.2.3", databaseMigration: 143 });
    expect(
      parseLatestReleaseMetadata({
        version: "1.2.3",
        n9code: { databaseMigration: 143 },
      }),
    ).toEqual({ version: "1.2.3", databaseMigration: 143 });
    expect(parseLatestReleaseMetadata('{"version":"1.2.3"}')).toEqual({ version: "1.2.3" });
    expect(parseLatestReleaseMetadata({ version: "v1.2.3" })).toBeUndefined();
    expect(parseLatestReleaseMetadata("not json")).toBeUndefined();
    expect(parseLatestReleaseMetadata({ version: "1.2.3", databaseMigration: 7 })).toEqual({
      version: "1.2.3",
      databaseMigration: 7,
    });
    expect(
      parseLatestReleaseMetadata({ version: "1.2.3", n9code: { databaseMigration: 8 } }),
    ).toEqual({
      version: "1.2.3",
      databaseMigration: 8,
    });
  });

  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  n9-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *n9-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("n9-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("n9-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });
});

describe("cliRelease properties", () => {
  const hexDigest = fc.stringMatching(/^[0-9a-f]{64}$/);
  const safeArchive = fc
    .stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/)
    .map((name) => `n9-${name}`);

  it("round-trips SHA256SUMS entries regardless of binary markers, casing, or CRLF", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(hexDigest, safeArchive, fc.boolean()), { maxLength: 12 }),
        (entries) => {
          const text = entries
            .map(
              ([digest, name, binary], index) =>
                `${index % 2 === 0 ? digest.toUpperCase() : digest}${binary ? " *" : "  "}${name}`,
            )
            .join("\r\n");
          const parsed = parseChecksums(text);
          // Duplicate archive names resolve to the last occurrence, matching sha256sum -c order.
          const expected = new Map<string, string>();
          for (const [digest, name] of entries) expected.set(name, digest.toLowerCase());
          expect(parsed).toEqual(expected);
          for (const value of parsed.values()) expect(value).toMatch(/^[0-9a-f]{64}$/);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("never accepts malformed checksum lines and keeps only valid entries", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (line) => {
        const parsed = parseChecksums(line);
        expect(parsed.size).toBeLessThanOrEqual(1);
        for (const [name, digest] of parsed) {
          expect(name.length).toBeGreaterThan(0);
          expect(digest).toMatch(/^[0-9a-f]{64}$/);
        }
      }),
      { numRuns: 100 },
    );
  });

  const safeVersion = fc
    .tuple(
      fc.integer({ min: 0, max: 99 }),
      fc.integer({ min: 0, max: 99 }),
      fc.integer({ min: 0, max: 99 }),
    )
    .map(([major, minor, patch]) => `${major}.${minor}.${patch}`);
  const prerelease = fc
    .array(fc.stringMatching(/^[A-Za-z0-9-]{1,8}$/), { minLength: 1, maxLength: 3 })
    .map((parts) => parts.join("."));

  it("orders semver versions reflexively, antisymmetrically, and stably above prereleases", () => {
    fc.assert(
      fc.property(safeVersion, safeVersion, safeVersion, prerelease, (a, b, c, pre) => {
        expect(compareSemverVersions(a, a)).toBe(0);
        expect(Math.sign(compareSemverVersions(a, b))).toBe(
          -Math.sign(compareSemverVersions(b, a)),
        );
        if (compareSemverVersions(a, b) <= 0 && compareSemverVersions(b, c) <= 0) {
          expect(compareSemverVersions(a, c)).toBeLessThanOrEqual(0);
        }
        expect(compareSemverVersions(`${a}-${pre}`, a)).toBeLessThan(0);
        expect(compareSemverVersions(a, `${a}-${pre}`)).toBeGreaterThan(0);
        expect(compareSemverVersions(`${a}-${pre}+build.1`, `${a}-${pre}+build.2`)).toBe(0);
      }),
      { numRuns: 150 },
    );
  });

  it("accepts only HTTPS trusted hosts or explicit loopback feeds for any generated URL path", () => {
    const path = fc.stringMatching(/^[A-Za-z0-9_/-]{0,40}$/);
    fc.assert(
      fc.property(path, (suffix) => {
        const expectedPath = suffix.replace(/\/+$/u, "");
        expect(resolveTrustedReleaseFeedUrl(`https://download.berserkapi.com/${suffix}`)).toBe(
          expectedPath === ""
            ? "https://download.berserkapi.com"
            : `https://download.berserkapi.com/${expectedPath}`,
        );
        expect(
          resolveTrustedReleaseFeedUrl(`http://download.berserkapi.com/${suffix}`),
        ).toBeUndefined();
        expect(resolveTrustedReleaseFeedUrl(`https://evil.example/${suffix}`)).toBeUndefined();
        expect(resolveTrustedReleaseFeedUrl(`https://n9.codes/${suffix}`)).toBeUndefined();
        expect(resolveTrustedReleaseFeedUrl(`https://releases.n9.codes/${suffix}`)).toBeUndefined();
      }),
      { numRuns: 100 },
    );
  });
});
