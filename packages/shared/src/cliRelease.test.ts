// 职责：守护共享发布 Feed 的纯净校验：版本比较、受信域名/URL、SHA256SUMS 与 latest-release 元数据解析。
// 边界：纯函数与 fast-check 属性测试；不发起网络请求，不读写文件。
// 不变量：个人版托管开关恒为 false；非受信/明文/跨域伪装 URL 与畸形校验和必须 fail-closed。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  CLI_ARCHIVE_PLATFORM_KEYS,
  DEFAULT_RELEASE_FEED_URL,
  cliArchiveFileName,
  cliArchivePlatformKey,
  cliArchiveTarCommand,
  isLoopbackFeedHostname,
  isSameReleaseFeedOrigin,
  isTrustedReleaseFeedUrl,
  latestReleaseManifestUrl,
  newestCliReleaseVersion,
  parseChecksums,
  parseLatestReleaseMetadata,
  resolveConfiguredReleaseFeedUrl,
  resolveServerReleaseFeed,
  resolveTrustedReleaseFeedUrl,
} from "./cliRelease.ts";
import { T4_HOSTED_SERVICES_ENABLED, T4_SELF_UPDATE_ENABLED } from "./personalBuild.ts";
import { compareSemverVersions } from "./semver.ts";

describe("cliRelease", () => {
  it("keeps hosted services off while enabling independent trusted-feed self updates", () => {
    expect(T4_HOSTED_SERVICES_ENABLED).toBe(false);
    expect(T4_SELF_UPDATE_ENABLED).toBe(true);
    expect(resolveServerReleaseFeed({ envFeedUrl: DEFAULT_RELEASE_FEED_URL })).toEqual({
      ok: true,
      url: DEFAULT_RELEASE_FEED_URL,
      origin: "https://t4.codes",
      configuredByPolicy: false,
    });
    expect(resolveServerReleaseFeed({ envFeedUrl: "https://evil.example/t4" })).toEqual({
      ok: false,
      reason: "The configured update feed URL is not a trusted HTTPS source.",
    });
  });

  it("aligns CLI archive naming with the three supported platforms", () => {
    expect(CLI_ARCHIVE_PLATFORM_KEYS).toEqual(["darwin-arm64", "linux-x64", "win32-x64"]);
    expect(cliArchivePlatformKey("darwin", "arm64")).toBe("darwin-arm64");
    expect(cliArchivePlatformKey("linux", "x64")).toBe("linux-x64");
    expect(cliArchivePlatformKey("win32", "x64")).toBe("win32-x64");
    expect(cliArchivePlatformKey("darwin", "x64")).toBeUndefined();
    expect(cliArchivePlatformKey("linux", "arm64")).toBeUndefined();
    expect(cliArchivePlatformKey("win32", "arm64")).toBeUndefined();
    expect(cliArchiveFileName("1.2.3", "darwin-arm64")).toBe("t4-1.2.3-darwin-arm64.tar.gz");
    expect(cliArchiveFileName("1.2.3", "linux-x64")).toBe("t4-1.2.3-linux-x64.tar.gz");
    expect(cliArchiveFileName("1.2.3", "win32-x64")).toBe("t4-1.2.3-win32-x64.zip");
  });

  it("validates trusted HTTPS feeds and only permits explicit loopback test hosts", () => {
    expect(isTrustedReleaseFeedUrl("https://t4.codes/t4")).toBe(true);
    expect(isTrustedReleaseFeedUrl("https://releases.t4.codes/t4/")).toBe(true);
    expect(isTrustedReleaseFeedUrl("https://t4.codes.evil.example/t4")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://t4.codes@evil.example/t4")).toBe(false);
    expect(isTrustedReleaseFeedUrl("http://t4.codes/t4")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://evil.example/t4")).toBe(false);
    expect(isTrustedReleaseFeedUrl("file:///var/t4")).toBe(false);
    expect(isTrustedReleaseFeedUrl("http://127.0.0.1:4311/t4")).toBe(true);
    expect(isTrustedReleaseFeedUrl("http://localhost:4311/t4")).toBe(true);
    expect(isTrustedReleaseFeedUrl("http://[::1]:4311/t4")).toBe(true);
    expect(isTrustedReleaseFeedUrl("http://127.0.0.2:4311/t4")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://user:pass@t4.codes/t4")).toBe(false);
    expect(isTrustedReleaseFeedUrl("https://t4.codes/t4#frag")).toBe(false);
    expect(resolveTrustedReleaseFeedUrl("https://t4.codes/t4/")).toBe("https://t4.codes/t4");
    expect(latestReleaseManifestUrl("https://t4.codes/t4")).toBe(
      "https://t4.codes/t4/latest-release.json",
    );
    expect(isSameReleaseFeedOrigin("https://t4.codes/t4/v1/file", "https://t4.codes/t4")).toBe(
      true,
    );
    expect(isSameReleaseFeedOrigin("https://evil.example/t4/v1/file", "https://t4.codes/t4")).toBe(
      false,
    );
    expect(isSameReleaseFeedOrigin("http://127.0.0.1:4311/v1/file", "http://127.0.0.1:4312")).toBe(
      false,
    );
    expect(isLoopbackFeedHostname("localhost")).toBe(true);
    expect(isLoopbackFeedHostname("127.0.0.2")).toBe(false);
  });

  it("allows configured build/admin HTTPS mirrors but rejects untrusted env injection", () => {
    expect(resolveConfiguredReleaseFeedUrl("https://updates.example.com/t4/")).toBe(
      "https://updates.example.com/t4",
    );
    expect(resolveConfiguredReleaseFeedUrl("http://updates.example.com/t4")).toBeUndefined();
    expect(
      resolveServerReleaseFeed({
        policyFeedUrl: "https://updates.example.com/t4",
        envFeedUrl: "https://evil.example/t4",
      }),
    ).toMatchObject({ ok: true, url: "https://updates.example.com/t4", configuredByPolicy: true });
    expect(
      resolveServerReleaseFeed({
        envFeedUrl: "http://127.0.0.1:4311/t4",
      }),
    ).toMatchObject({ ok: true, url: "http://127.0.0.1:4311/t4" });
    expect(
      resolveServerReleaseFeed({
        envFeedUrl: "https://updates.example.com/t4",
      }),
    ).toEqual({
      ok: false,
      reason: "The configured update feed URL is not a trusted HTTPS source.",
    });
  });

  it("parses latest-release.json in flat and legacy t4code.databaseMigration shapes", () => {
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
        t4code: { databaseMigration: 143 },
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
      parseLatestReleaseMetadata({ version: "1.2.3", t4code: { databaseMigration: 8 } }),
    ).toEqual({
      version: "1.2.3",
      databaseMigration: 8,
    });
  });

  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t4-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t4-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t4-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t4-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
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
    .map((name) => `t4-${name}`);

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
        expect(resolveTrustedReleaseFeedUrl(`https://t4.codes/${suffix}`)).toBe(
          expectedPath === "" ? "https://t4.codes" : `https://t4.codes/${expectedPath}`,
        );
        expect(resolveTrustedReleaseFeedUrl(`http://t4.codes/${suffix}`)).toBeUndefined();
        expect(resolveTrustedReleaseFeedUrl(`https://evil.example/${suffix}`)).toBeUndefined();
      }),
      { numRuns: 100 },
    );
  });
});
