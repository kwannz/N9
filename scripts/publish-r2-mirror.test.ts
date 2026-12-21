/**
 * 职责：验证 publish-r2-mirror 的清单改写、失败不写根清单、幂等重跑、防回滚与基于 fast-check 的清理属性不变量。
 * 边界：通过内存 R2ObjectStore 与 PublicHttpClient 替身测试，不访问真实 Cloudflare R2 或公网。
 * 核心不变量：上传/回读失败或预发布/旧版本绝不更新根目录清单；清理计划绝不删除 latest 或非严格 v<X.Y.Z>/ 目录。
 */

// oxlint-disable-next-line effecttsgo/node-builtin-import -- ephemeral loopback HTTP server to verify multi-chunk streaming read-back
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";
import fc from "fast-check";
import { fromYaml } from "@n9tools/shared/schemaYaml";

import {
  MANIFEST_CACHE_CONTROL,
  MirrorError,
  RELEASE_METADATA_NAME,
  VERSIONED_CACHE_CONTROL,
  hashBytes,
  makeFetchPublicHttpClient,
  planRetentionPrune,
  renderVersionDownloadPageHtml,
  resolveR2Config,
  rewriteUpdateManifestYaml,
  runExternalCommand,
  runMirrorSync,
  type PublicFetchResult,
  type PublicHttpClient,
  type R2ObjectStore,
  type RemoteObjectInfo,
} from "./publish-r2-mirror.ts";

const decodeYamlObject = Schema.decodeUnknownSync(
  fromYaml(Schema.Record(Schema.String, Schema.Unknown)),
);

interface MemoryObject {
  bytes: Uint8Array;
  cacheControl: string;
  contentType: string;
  sha256: string;
}

function makeMemoryR2(
  fs: FileSystem.FileSystem,
  options?: {
    failPutOn?: (key: string) => boolean;
    initialPrefixes?: ReadonlyArray<string>;
  },
) {
  const objects = new Map<string, MemoryObject>();
  const putCalls: string[] = [];
  const deleteCalls: string[] = [];
  const extraPrefixes = new Set<string>(options?.initialPrefixes ?? []);

  const store: R2ObjectStore = {
    headObject: (key) => {
      const item = objects.get(key);
      if (!item) return Effect.succeed(null);
      return Effect.succeed({
        contentLength: item.bytes.byteLength,
        sha256: item.sha256,
        cacheControl: item.cacheControl,
      } satisfies RemoteObjectInfo);
    },
    getObjectBytes: (key) => {
      const item = objects.get(key);
      if (!item) {
        return Effect.fail(
          new MirrorError({
            code: "REMOTE_READ_FAILED",
            message: `Missing object ${key}`,
          }),
        );
      }
      return Effect.succeed(item.bytes);
    },
    putObjectFile: ({ key, localPath, cacheControl, contentType, sha256 }) =>
      Effect.gen(function* () {
        putCalls.push(key);
        if (options?.failPutOn?.(key)) {
          return yield* new MirrorError({
            code: "UPLOAD_FAILED",
            message: `Simulated upload failure for ${key}`,
          });
        }
        const bytes = yield* fs.readFile(localPath).pipe(
          Effect.mapError(
            (error) =>
              new MirrorError({
                code: "UPLOAD_FAILED",
                message: `Failed to read staged file ${localPath}: ${error.message}`,
              }),
          ),
        );
        objects.set(key, { bytes, cacheControl, contentType, sha256 });
        const slash = key.indexOf("/");
        if (slash > 0) {
          extraPrefixes.add(key.slice(0, slash + 1));
        }
      }),
    listTopLevelPrefixes: () => Effect.succeed([...extraPrefixes]),
    deletePrefix: (prefix) =>
      Effect.sync(() => {
        deleteCalls.push(prefix);
        extraPrefixes.delete(prefix);
        for (const key of objects.keys()) {
          if (key.startsWith(prefix)) {
            objects.delete(key);
          }
        }
      }),
  };

  const makeHttp = (overrides?: {
    corruptKey?: string;
    failStatusKey?: string;
    cfCacheStatus?: string;
  }): PublicHttpClient => ({
    getHash: (url) => {
      const parsed = new URL(url);
      const key = parsed.pathname.replace(/^\/+/, "");
      if (overrides?.failStatusKey === key) {
        return Effect.succeed({
          status: 500,
          byteLength: 0,
          sha256: "",
          sha512: "",
        } satisfies PublicFetchResult);
      }
      const item = objects.get(key);
      if (!item) {
        return Effect.succeed({
          status: 404,
          byteLength: 0,
          sha256: "",
          sha512: "",
        } satisfies PublicFetchResult);
      }
      let body = item.bytes;
      if (overrides?.corruptKey === key) {
        body = new Uint8Array(item.bytes);
        body[0] = (body[0] ?? 0) ^ 0xff;
      }
      return Effect.succeed({
        status: 200,
        byteLength: body.byteLength,
        sha256: hashBytes(body, "sha256"),
        sha512: hashBytes(body, "sha512"),
        cacheControl: item.cacheControl,
        ...(overrides?.cfCacheStatus ? { cfCacheStatus: overrides.cfCacheStatus } : {}),
      } satisfies PublicFetchResult);
    },
  });

  return { objects, putCalls, deleteCalls, store, makeHttp };
}

function makeManifestYaml(
  version: string,
  entries: ReadonlyArray<{ readonly fileName: string; readonly bytes: Uint8Array }>,
  pathFileName: string,
): string {
  const fileLines = entries.map(
    ({ fileName, bytes }) =>
      `  - url: ${fileName}\n    sha512: ${hashBytes(bytes, "sha512")}\n    size: ${bytes.byteLength}`,
  );
  const primary = entries.find((e) => e.fileName === pathFileName) ?? entries[0]!;
  return [
    `version: ${version}`,
    "files:",
    ...fileLines,
    `path: ${pathFileName}`,
    `sha512: ${hashBytes(primary.bytes, "sha512")}`,
    `releaseDate: '2026-12-21T00:00:00.000Z'`,
    "stagingPercentage: 100",
    "",
  ].join("\n");
}

const seedReleaseDir = Effect.fn("seedReleaseDir")(function* (
  dir: string,
  version: string,
  seedSuffix = "",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const enc = new TextEncoder();

  const winExe = enc.encode(`win-exe-${version}${seedSuffix}`);
  const winBlockmap = enc.encode(`win-blockmap-${version}${seedSuffix}`);
  const macDmg = enc.encode(`mac-dmg-${version}${seedSuffix}`);
  const macZip = enc.encode(`mac-zip-${version}${seedSuffix}`);
  const linuxAppImage = enc.encode(`linux-appimage-${version}${seedSuffix}`);
  const cliLinux = enc.encode(`cli-linux-${version}${seedSuffix}`);
  const cliDarwin = enc.encode(`cli-darwin-${version}${seedSuffix}`);
  const cliWin = enc.encode(`cli-win-${version}${seedSuffix}`);

  const files: Record<string, Uint8Array> = {
    [`N9-${version}-x64.exe`]: winExe,
    [`N9-${version}-x64.exe.blockmap`]: winBlockmap,
    [`N9-${version}-arm64.dmg`]: macDmg,
    [`N9-${version}-arm64.zip`]: macZip,
    "N9-x86_64.AppImage": linuxAppImage,
    [`n9-${version}-linux-x64.tar.gz`]: cliLinux,
    [`n9-${version}-darwin-arm64.tar.gz`]: cliDarwin,
    [`n9-${version}-win32-x64.zip`]: cliWin,
  };

  for (const [name, bytes] of Object.entries(files)) {
    yield* fs.writeFile(path.join(dir, name), bytes);
  }

  const sha256Lines = [
    `${hashBytes(cliLinux, "sha256")}  n9-${version}-linux-x64.tar.gz`,
    `${hashBytes(cliDarwin, "sha256")}  n9-${version}-darwin-arm64.tar.gz`,
    `${hashBytes(cliWin, "sha256")}  n9-${version}-win32-x64.zip`,
  ].join("\n");
  yield* fs.writeFileString(path.join(dir, "SHA256SUMS"), `${sha256Lines}\n`);

  yield* fs.writeFileString(
    path.join(dir, "latest.yml"),
    makeManifestYaml(
      version,
      [{ fileName: `N9-${version}-x64.exe`, bytes: winExe }],
      `N9-${version}-x64.exe`,
    ),
  );
  yield* fs.writeFileString(
    path.join(dir, "latest-mac.yml"),
    makeManifestYaml(
      version,
      [
        { fileName: `N9-${version}-arm64.zip`, bytes: macZip },
        { fileName: `N9-${version}-arm64.dmg`, bytes: macDmg },
      ],
      `N9-${version}-arm64.zip`,
    ),
  );
  yield* fs.writeFileString(
    path.join(dir, "latest-linux.yml"),
    makeManifestYaml(
      version,
      [{ fileName: "N9-x86_64.AppImage", bytes: linuxAppImage }],
      "N9-x86_64.AppImage",
    ),
  );
  yield* fs.writeFileString(
    path.join(dir, RELEASE_METADATA_NAME),
    JSON.stringify({ version, databaseMigration: 42, releasedAt: "2026-12-21T00:00:00Z" }),
  );

  return files;
});

describe("resolveR2Config", () => {
  it.effect("skips cleanly when all 5 config values are missing", () =>
    Effect.gen(function* () {
      const result = yield* resolveR2Config({});
      expect(result.status).toBe("skip");
    }),
  );

  it.effect("fails when only part of the configuration is set", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        resolveR2Config({ R2_ACCOUNT_ID: "acc", R2_BUCKET: "n9-releases" }),
      );
      expect(exit._tag).toBe("Failure");
    }),
  );
});

describe("rewriteUpdateManifestYaml", () => {
  it.effect("rewrites path and files[].url via YAML parser while keeping hashes and extras", () =>
    Effect.gen(function* () {
      const payload = new TextEncoder().encode("appimage-binary-bytes");
      const raw = makeManifestYaml(
        "0.3.4",
        [{ fileName: "N9-x86_64.AppImage", bytes: payload }],
        "N9-x86_64.AppImage",
      );
      const rewritten = yield* rewriteUpdateManifestYaml("latest-linux.yml", raw, "0.3.4");
      const parsed = decodeYamlObject(rewritten.content);
      expect(parsed.path).toBe("v0.3.4/N9-x86_64.AppImage");
      expect(parsed.stagingPercentage).toBe(100);
      expect(parsed.sha512).toBe(hashBytes(payload, "sha512"));
      const files = parsed.files as Array<{ url: string; sha512: string; size: number }>;
      expect(files).toHaveLength(1);
      expect(files[0]!.url).toBe("v0.3.4/N9-x86_64.AppImage");
      expect(files[0]!.sha512).toBe(hashBytes(payload, "sha512"));
      expect(files[0]!.size).toBe(payload.byteLength);
    }),
  );
});

describe("runMirrorSync", () => {
  it.effect("uploads versioned assets first, verifies read-back, then updates root manifests", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-r2-test-" });
        yield* seedReleaseDir(dir, "0.3.4");
        const r2 = makeMemoryR2(fs);

        const result = yield* runMirrorSync(
          {
            tag: "v0.3.4",
            isPrerelease: false,
            stagingDir: dir,
            downloadBaseUrl: "https://download.example.com",
          },
          { store: r2.store, http: r2.makeHttp() },
        );

        expect(result.rootUpdated).toBe(true);
        expect(result.uploadedVersioned.length).toBeGreaterThanOrEqual(9);
        expect(r2.objects.get("v0.3.4/N9-x86_64.AppImage")?.cacheControl).toBe(
          VERSIONED_CACHE_CONTROL,
        );
        expect(r2.objects.get("v0.3.4/index.html")?.contentType).toBe("text/html; charset=utf-8");
        expect(r2.objects.get("v0.3.4/index.html")?.cacheControl).toBe(VERSIONED_CACHE_CONTROL);
        expect(r2.objects.get("latest-linux.yml")?.cacheControl).toBe(MANIFEST_CACHE_CONTROL);

        // Every manifest url must resolve to an uploaded object key.
        const linuxManifest = decodeYamlObject(
          new TextDecoder().decode(r2.objects.get("latest-linux.yml")!.bytes),
        );
        expect(linuxManifest.path).toBe("v0.3.4/N9-x86_64.AppImage");
        const files = linuxManifest.files as Array<{ url: string }>;
        for (const f of files) {
          expect(r2.objects.has(f.url)).toBe(true);
        }

        // Second run must be idempotent and skip everything.
        const second = yield* runMirrorSync(
          {
            tag: "v0.3.4",
            isPrerelease: false,
            stagingDir: dir,
            downloadBaseUrl: "https://download.example.com",
          },
          { store: r2.store, http: r2.makeHttp() },
        );
        expect(second.uploadedVersioned).toHaveLength(0);
        expect(second.updatedRootManifests).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not touch root manifests when upload or read-back verification fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-r2-fail-" });
        yield* seedReleaseDir(dir, "0.3.4");

        const uploadFailR2 = makeMemoryR2(fs, {
          failPutOn: (key) => key === "v0.3.4/N9-x86_64.AppImage",
        });
        const uploadExit = yield* Effect.exit(
          runMirrorSync(
            {
              tag: "v0.3.4",
              isPrerelease: false,
              stagingDir: dir,
              downloadBaseUrl: "https://download.example.com",
            },
            { store: uploadFailR2.store, http: uploadFailR2.makeHttp() },
          ),
        );
        expect(uploadExit._tag).toBe("Failure");
        expect(uploadFailR2.objects.has("latest.yml")).toBe(false);
        expect(uploadFailR2.objects.has(RELEASE_METADATA_NAME)).toBe(false);

        const corruptR2 = makeMemoryR2(fs);
        const corruptExit = yield* Effect.exit(
          runMirrorSync(
            {
              tag: "v0.3.4",
              isPrerelease: false,
              stagingDir: dir,
              downloadBaseUrl: "https://download.example.com",
            },
            {
              store: corruptR2.store,
              http: corruptR2.makeHttp({ corruptKey: "v0.3.4/N9-x86_64.AppImage" }),
            },
          ),
        );
        expect(corruptExit._tag).toBe("Failure");
        expect(corruptR2.objects.has("latest-linux.yml")).toBe(false);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects differing content on rerun and prevents older version from overwriting latest",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dirNew = yield* fs.makeTempDirectoryScoped({ prefix: "n9-r2-new-" });
          const dirTampered = yield* fs.makeTempDirectoryScoped({ prefix: "n9-r2-tampered-" });
          const dirOld = yield* fs.makeTempDirectoryScoped({ prefix: "n9-r2-old-" });
          yield* seedReleaseDir(dirNew, "0.3.5");
          yield* seedReleaseDir(dirTampered, "0.3.5", "-different");
          yield* seedReleaseDir(dirOld, "0.3.4");

          const r2 = makeMemoryR2(fs);
          yield* runMirrorSync(
            {
              tag: "v0.3.5",
              isPrerelease: false,
              stagingDir: dirNew,
              downloadBaseUrl: "https://download.example.com",
            },
            { store: r2.store, http: r2.makeHttp() },
          );

          const conflictExit = yield* Effect.exit(
            runMirrorSync(
              {
                tag: "v0.3.5",
                isPrerelease: false,
                stagingDir: dirTampered,
                downloadBaseUrl: "https://download.example.com",
              },
              { store: r2.store, http: r2.makeHttp() },
            ),
          );
          expect(conflictExit._tag).toBe("Failure");

          const olderExit = yield* Effect.exit(
            runMirrorSync(
              {
                tag: "v0.3.4",
                isPrerelease: false,
                stagingDir: dirOld,
                downloadBaseUrl: "https://download.example.com",
              },
              { store: r2.store, http: r2.makeHttp() },
            ),
          );
          expect(olderExit._tag).toBe("Failure");
          const meta = JSON.parse(
            new TextDecoder().decode(r2.objects.get(RELEASE_METADATA_NAME)!.bytes),
          ) as { version: string };
          expect(meta.version).toBe("0.3.5");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uploads prerelease under /v<ver>/ without updating root latest manifests", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-r2-pre-" });
        yield* seedReleaseDir(dir, "0.4.0-rc.1");
        const r2 = makeMemoryR2(fs);

        const result = yield* runMirrorSync(
          {
            tag: "v0.4.0-rc.1",
            isPrerelease: true,
            stagingDir: dir,
            downloadBaseUrl: "https://download.example.com",
          },
          { store: r2.store, http: r2.makeHttp() },
        );
        expect(result.rootUpdated).toBe(false);
        expect(r2.objects.has("v0.4.0-rc.1/N9-x86_64.AppImage")).toBe(true);
        expect(r2.objects.has(RELEASE_METADATA_NAME)).toBe(false);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("planRetentionPrune", () => {
  it("prunes only oldest strict stable versions beyond keepCount and never deletes latest", () => {
    const prefixes = [
      "v0.3.1/",
      "v0.3.2/",
      "v0.3.3/",
      "v0.3.4/",
      "v0.3.5/",
      "v0.3.6/",
      "v0.3.7/",
      "v0.4.0-rc.1/",
      "backup-v0.3.0/",
      "assets/",
    ];
    const plan = planRetentionPrune(prefixes, "0.3.1", 5);
    expect(plan.toDelete).toEqual(["v0.3.2/"]);
    expect(plan.toKeep).toContain("v0.3.1/");
    expect(plan.toKeep).toContain("v0.3.7/");
    expect(plan.toDelete).not.toContain("v0.4.0-rc.1/");
    expect(plan.toDelete).not.toContain("backup-v0.3.0/");
    expect(plan.toDelete).not.toContain("assets/");
  });

  it("property: never deletes latestVersion or unrelated prefixes for arbitrary inputs", () => {
    const stableVerArb = fc
      .tuple(
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 20 }),
      )
      .map(([a, b, c]) => `${a}.${b}.${c}`);

    const unrelatedPrefixArb = fc.constantFrom(
      "v1.0.0-alpha.1/",
      "v2.0.0-rc.2/",
      "latest.yml",
      "backup-v0.1.0/",
      "v0.1/",
      "misc/",
      "v1.2.3",
    );

    fc.assert(
      fc.property(
        fc.array(stableVerArb, { minLength: 0, maxLength: 15 }),
        fc.array(unrelatedPrefixArb, { minLength: 0, maxLength: 6 }),
        stableVerArb,
        fc.integer({ min: 1, max: 8 }),
        (stableVersions, unrelated, latestVersion, keepCount) => {
          const prefixes = [
            ...stableVersions.map((v) => `v${v}/`),
            `v${latestVersion}/`,
            ...unrelated,
          ];
          const plan = planRetentionPrune(prefixes, latestVersion, keepCount);
          const deleteSet = new Set(plan.toDelete);

          expect(deleteSet.has(`v${latestVersion}/`)).toBe(false);
          for (const bad of unrelated) {
            expect(deleteSet.has(bad)).toBe(false);
          }
          for (const prefix of plan.toDelete) {
            expect(/^v\d+\.\d+\.\d+\/$/.test(prefix)).toBe(true);
            expect(plan.toKeep).not.toContain(prefix);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("runExternalCommand", () => {
  it.effect("decodes real Effect stdout/stderr streams instead of stringifying the stream", () =>
    Effect.gen(function* () {
      const stdout = yield* runExternalCommand("node", [
        "-e",
        "process.stdout.write(JSON.stringify({ isPrerelease: false }))",
      ]);
      expect(JSON.parse(stdout)).toEqual({ isPrerelease: false });

      const exit = yield* Effect.exit(
        runExternalCommand("node", ["-e", "process.stderr.write('boom-stderr'); process.exit(2)"]),
      );
      expect(exit._tag).toBe("Failure");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("renderVersionDownloadPageHtml", () => {
  it("escapes version/file fields and links all artifacts and SHA256SUMS", () => {
    const html = renderVersionDownloadPageHtml({
      version: '0.3.4"><script>',
      baseUrl: "https://download.berserkapi.com/",
      files: [
        { fileName: "N9-x86_64.AppImage", size: 271_869_835, sha256: "abc123" },
        { fileName: "SHA256SUMS", size: 276, sha256: "def456" },
      ],
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain('href="N9-x86_64.AppImage"');
    expect(html).toContain('href="SHA256SUMS"');
    expect(html).toContain(
      "https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.sh | sh",
    );
    expect(html).toContain("N9CODE_RELEASE_BASE_URL");
    expect(html).toContain("N9_RELEASE_BASE_URL=https://download.berserkapi.com");
    expect(html.match(/<pre>/g)).toHaveLength(2);
  });
});

describe("makeFetchPublicHttpClient.getHash", () => {
  it.live("streams multi-chunk responses to compute sha256/sha512 and cancels non-2xx bodies", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chunkA = new Uint8Array(64 * 1024).fill(0x41);
        const chunkB = new Uint8Array(64 * 1024).fill(0x42);
        const combined = new Uint8Array(chunkA.byteLength + chunkB.byteLength);
        combined.set(chunkA, 0);
        combined.set(chunkB, chunkA.byteLength);

        const server = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const srv = NodeHttp.createServer((req, res) => {
                  if (req.url === "/ok") {
                    res.writeHead(200, {
                      "Cache-Control": "public, max-age=31536000, immutable",
                      "cf-cache-status": "HIT",
                    });
                    res.write(chunkA);
                    res.end(chunkB);
                    return;
                  }
                  res.writeHead(404, { "cf-cache-status": "DYNAMIC" });
                  res.end("not-found-body");
                });
                srv.listen(0, "127.0.0.1", () => resolve(srv));
              }),
            catch: (cause) =>
              new MirrorError({
                code: "REMOTE_READ_FAILED",
                message: `Failed starting test HTTP server: ${String(cause)}`,
              }),
          }),
          (srv) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  srv.close(() => resolve());
                }),
            ),
        );

        const addr = server.address();
        if (!addr || typeof addr === "string") {
          throw new Error("Expected TCP server address");
        }
        const client = makeFetchPublicHttpClient();

        const ok = yield* client.getHash(`http://127.0.0.1:${addr.port}/ok`);
        expect(ok.status).toBe(200);
        expect(ok.byteLength).toBe(combined.byteLength);
        expect(ok.sha256).toBe(hashBytes(combined, "sha256"));
        expect(ok.sha512).toBe(hashBytes(combined, "sha512"));
        expect(ok.cacheControl).toBe("public, max-age=31536000, immutable");
        expect(ok.cfCacheStatus).toBe("HIT");

        const missing = yield* client.getHash(`http://127.0.0.1:${addr.port}/missing`);
        expect(missing.status).toBe(404);
        expect(missing.byteLength).toBe(0);
        expect(missing.sha256).toBe("");
        expect(missing.sha512).toBe("");
        expect(missing.cfCacheStatus).toBe("DYNAMIC");
      }),
    ),
  );
});
