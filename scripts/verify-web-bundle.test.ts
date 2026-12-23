// oxlint-disable effecttsgo/node-builtin-import -- 单测在临时目录构造真实 dist 产物以验证文件读取、压缩与越界防护。
// 职责：验证 verify-web-bundle 的关键资源提取、CDN 扫描、首屏预算判定与 fast-check 属性不变量。
// 边界：只写系统临时目录并在用例后清理，不依赖预构建的 apps/web/dist。
// 不变量：所有属性测试均包含非空 Witness，避免前提空真导致的假绿。
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  BROTLI_QUALITY,
  DISALLOWED_CDN_HOSTS,
  extractCriticalAssetPaths,
  findDisallowedCdnRefs,
  measureCriticalBundle,
} from "./verify-web-bundle.ts";

const tempDirs: Array<string> = [];

const createTempDist = (files: Record<string, string | Buffer>): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-verify-web-bundle-"));
  tempDirs.push(dir);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = NodePath.join(dir, relativePath);
    NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
    NodeFS.writeFileSync(fullPath, content);
  }
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("extractCriticalAssetPaths", () => {
  it("extracts script, stylesheet, and modulepreload local paths across quote styles", () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <link rel="icon" href="/favicon.ico" />
          <link rel="manifest" href="/manifest.webmanifest" />
          <link rel="stylesheet" href="/assets/main.css?v=123#top" />
          <link href='/assets/vendor.css#sec?foo=bar' rel='preload stylesheet' />
          <LINK REL="MODULEPRELOAD" HREF="/assets/chunk.js?hash=1">
          <link rel="modulepreload" href="/assets/chunk.js?hash=2" />
          <script type="module" data-x="a>b" src="/assets/entry.js?t=9"></script>
          <script src='/assets/boot.js#init'></script>
        </head>
        <body>
          <!-- <script src="/assets/commented.js"></script> -->
          <script>const s = '<script src="/assets/inline.js"><' + '/script>';</script>
          <style>/* <link rel="stylesheet" href="/assets/in-style.css" /> */</style>
        </body>
      </html>
    `;
    expect(extractCriticalAssetPaths(html)).toEqual([
      "/assets/main.css",
      "/assets/vendor.css",
      "/assets/chunk.js",
      "/assets/entry.js",
      "/assets/boot.js",
    ]);
  });

  it("ignores external URLs, protocol-relative URLs, data URLs, and non-root paths", () => {
    const html = `
      <script src="https://unpkg.com/react/umd/react.production.min.js"></script>
      <script src="http://example.com/a.js"></script>
      <script src="//cdn.jsdelivr.net/npm/a.js"></script>
      <script src="data:text/javascript,alert(1)"></script>
      <script src="blob:https://app.example/123"></script>
      <script src="relative/app.js"></script>
      <link rel="stylesheet" href="/" />
    `;
    expect(extractCriticalAssetPaths(html)).toEqual([]);
  });
});

describe("findDisallowedCdnRefs", () => {
  it.each(DISALLOWED_CDN_HOSTS)("detects %s", (host) => {
    const sample = `const url = "https://${host}/pkg/index.js";`;
    expect(findDisallowedCdnRefs(sample)).toEqual([host]);
  });

  it("handles subdomains, case-insensitivity, and deduplication without double-reporting", () => {
    const sample = `
      fetch("HTTPS://CDN.JSDELIVR.NET/npm/mathjax/es5/tex.js");
      fetch("https://cdn.jsdelivr.net/npm/other.js");
      fetch("https://sub.unpkg.com/pkg@1.0.0");
    `;
    expect(findDisallowedCdnRefs(sample)).toEqual(["cdn.jsdelivr.net", "sub.unpkg.com"]);
  });

  it("respects host and URL prefix allowlists", () => {
    const sample = `
      const a = "https://cdn.jsdelivr.net/npm/betteroffice/font.woff2";
      const b = "https://cdn.jsdelivr.net/npm/betteroffice-evil/x.js";
      const c = "https://cdn.jsdelivr.net/npm/evil/x.js";
      const d = "https://UNPKG.COM/react";
    `;
    expect(
      findDisallowedCdnRefs(sample, ["https://cdn.jsdelivr.net/npm/betteroffice", "unpkg.com"]),
    ).toEqual(["cdn.jsdelivr.net"]);
  });

  it.each([
    "https://notunpkg.com/lib.js",
    "https://my-unpkg.com/lib.js",
    "https://unpkg.com.example.test/lib.js",
    "https://unpkg.company/lib.js",
    "const p = '/assets/unpkg.com.js'",
    "const q = '/assets/unpkg.com-polyfill.js'",
    "https://esm.shop/product",
    "https://fonts.googleapis.local/css",
    "https://cdn-jsdelivr.net/npm/x",
  ])("does not false-positive on %s", (input) => {
    expect(findDisallowedCdnRefs(input)).toEqual([]);
  });
});

describe("measureCriticalBundle", () => {
  it("passes within budget and reports exact raw and brotli sizes", () => {
    const js = Buffer.from("console.log('hello n9');".repeat(40));
    const css = Buffer.from("body { color: #111; margin: 0; }");
    const expectedJsBr = NodeZlib.brotliCompressSync(js, {
      params: { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
    }).byteLength;
    const expectedCssBr = NodeZlib.brotliCompressSync(css, {
      params: { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
    }).byteLength;
    const distDir = createTempDist({
      "index.html":
        '<link rel="stylesheet" href="/assets/app.css"><script type="module" src="/assets/app.js"></script>',
      "assets/app.js": js,
      "assets/app.css": css,
    });

    const report = measureCriticalBundle({
      distDir,
      maxCriticalBrotliBytes: expectedJsBr + expectedCssBr,
    });
    expect(report.ok).toBe(true);
    expect(report.totalRawBytes).toBe(js.byteLength + css.byteLength);
    expect(report.totalBrotliBytes).toBe(expectedJsBr + expectedCssBr);
    expect(report.errors).toEqual([]);
  });

  it("fails when brotli size exceeds budget", () => {
    const payload = Buffer.from("abcdefghijklmnopqrstuvwxyz0123456789".repeat(20));
    const distDir = createTempDist({
      "index.html": '<script type="module" src="/assets/app.js"></script>',
      "assets/app.js": payload,
    });
    const report = measureCriticalBundle({ distDir, maxCriticalBrotliBytes: 10 });
    expect(report.ok).toBe(false);
    expect(report.errors.some((error) => error.includes("exceeds budget"))).toBe(true);
  });

  it("fails closed when index.html or a critical asset is missing or escapes distDir", () => {
    const emptyDir = createTempDist({});
    expect(measureCriticalBundle({ distDir: emptyDir }).ok).toBe(false);

    const missingAssetDir = createTempDist({
      "index.html":
        '<script type="module" src="/assets/missing.js"></script><script src="/../escape.js"></script>',
    });
    const report = measureCriticalBundle({ distDir: missingAssetDir });
    expect(report.ok).toBe(false);
    expect(report.missingAssets).toEqual(["/assets/missing.js", "/../escape.js"]);
  });

  it("fails on critical CDN refs and warns on lazy chunks unless strictAllChunks is enabled", () => {
    const criticalCdnDir = createTempDist({
      "index.html": '<script src="/assets/app.js"></script>',
      "assets/app.js": 'export const u = "https://unpkg.com/bad";',
    });
    const criticalReport = measureCriticalBundle({ distDir: criticalCdnDir });
    expect(criticalReport.ok).toBe(false);
    expect(criticalReport.criticalCdnFindings).toEqual([
      { path: "/assets/app.js", cdnRefs: ["unpkg.com"] },
    ]);

    const htmlCdnDir = createTempDist({
      "index.html": '<link rel="preconnect" href="https://fonts.gstatic.com" />',
    });
    const htmlReport = measureCriticalBundle({ distDir: htmlCdnDir });
    expect(htmlReport.ok).toBe(false);
    expect(htmlReport.criticalCdnFindings).toEqual([
      { path: "index.html", cdnRefs: ["fonts.gstatic.com"] },
    ]);

    const lazyDir = createTempDist({
      "index.html": '<script type="module" src="/assets/app.js"></script>',
      "assets/app.js": "console.log('clean');",
      "assets/lazy-worker.js": 'const cdn = "https://cdn.jsdelivr.net/npm/betteroffice";',
    });
    const warnReport = measureCriticalBundle({ distDir: lazyDir });
    expect(warnReport.ok).toBe(true);
    expect(warnReport.lazyCdnWarnings).toEqual([
      { path: "assets/lazy-worker.js", cdnRefs: ["cdn.jsdelivr.net"] },
    ]);

    const strictReport = measureCriticalBundle({ distDir: lazyDir, strictAllChunks: true });
    expect(strictReport.ok).toBe(false);
    expect(strictReport.errors.some((error) => error.includes("lazy-worker.js"))).toBe(true);
  });
});

describe("property invariants", () => {
  const segmentArb = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,12}$/u);
  const localPathArb = fc
    .tuple(segmentArb, segmentArb, fc.constantFrom("js", "css"))
    .map(([dir, name, ext]) => `/${dir}/${name}.${ext}`);
  const suffixArb = fc.constantFrom("", "?v=1", "#frag", "?a=1&b=2#x", "#x?a=1");
  const quoteArb = fc.constantFrom('"', "'");

  it("extractCriticalAssetPaths always returns unique, normalized root-relative paths", () => {
    const witness = extractCriticalAssetPaths(
      '<script src="/a/b.js?v=1"></script><script src="/a/b.js#x"></script>',
    );
    expect(witness).toEqual(["/a/b.js"]);

    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(localPathArb, suffixArb, quoteArb, fc.constantFrom("script", "css", "preload")),
          {
            minLength: 1,
            maxLength: 20,
          },
        ),
        (entries) => {
          const html = entries
            .map(([path, suffix, quote, kind]) => {
              const url = `${path}${suffix}`;
              if (kind === "script") return `<script src=${quote}${url}${quote}></script>`;
              if (kind === "css") return `<link rel="stylesheet" href=${quote}${url}${quote}>`;
              return `<link rel="modulepreload" href=${quote}${url}${quote}>`;
            })
            .join("\n");
          const actual = extractCriticalAssetPaths(html);
          const expected = [...new Set(entries.map(([path]) => path))];
          expect(actual).toEqual(expected);
          expect(
            actual.every((p) => p.startsWith("/") && !p.includes("?") && !p.includes("#")),
          ).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("findDisallowedCdnRefs detects every injected host unless allowlisted", () => {
    expect(findDisallowedCdnRefs("https://unpkg.com/a")).toEqual(["unpkg.com"]);

    fc.assert(
      fc.property(
        fc.constantFrom(...DISALLOWED_CDN_HOSTS),
        segmentArb,
        fc.boolean(),
        (host, token, allowHost) => {
          const content = `const ref = "/local/${token}.js"; const cdn = "https://${host}/${token}";`;
          const allowlist = allowHost ? [host] : [];
          const refs = findDisallowedCdnRefs(content, allowlist);
          if (allowHost) {
            expect(refs).toEqual([]);
          } else {
            expect(refs).toEqual([host]);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("measureCriticalBundle budget verdict matches compressed sum invariant", () => {
    const witnessDir = createTempDist({
      "index.html": '<script src="/assets/w.js"></script>',
      "assets/w.js": "export const witness = 1;",
    });
    expect(measureCriticalBundle({ distDir: witnessDir }).totalRawBytes).toBeGreaterThan(0);

    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-zA-Z0-9 _-]{1,64}$/u), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 512 }),
        (chunks, budget) => {
          const files: Record<string, string> = {};
          const tags: Array<string> = [];
          for (let i = 0; i < chunks.length; i += 1) {
            const name = `assets/c${i}.js`;
            files[name] = `export const v${i} = ${JSON.stringify(chunks[i])};`;
            tags.push(`<script type="module" src="/${name}"></script>`);
          }
          files["index.html"] = tags.join("");
          const dir = createTempDist(files);
          const report = measureCriticalBundle({ distDir: dir, maxCriticalBrotliBytes: budget });
          const sumRaw = report.assets.reduce((acc, item) => acc + item.rawBytes, 0);
          const sumBr = report.assets.reduce((acc, item) => acc + item.brotliBytes, 0);
          expect(report.totalRawBytes).toBe(sumRaw);
          expect(report.totalBrotliBytes).toBe(sumBr);
          expect(report.ok).toBe(sumBr <= budget);
        },
      ),
      { numRuns: 25 },
    );
  });
});
