#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- 独立构建门禁无 Effect 运行时，直接用 Node 内建模块与标准输出。
// 职责：校验 web 产物首屏关键资源预算（原始与 brotli 字节）及第三方公共 CDN 引用。
// 边界：只读 distDir 内 HTML 与静态产物，不改写文件；首屏关键资源零容忍，惰性 chunk 默认仅告警。
// 不变量：index.html 或任一关键本地资源缺失/越界时 fail-closed；--strict-all-chunks 才将惰性 chunk 告警升为错误。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

export const DEFAULT_DIST_DIR = "apps/web/dist";
export const DEFAULT_MAX_CRITICAL_BROTLI_BYTES = 1536 * 1024;
export const BROTLI_QUALITY = 6;

export const DISALLOWED_CDN_HOSTS: ReadonlyArray<string> = [
  "unpkg.com",
  "cdn.jsdelivr.net",
  "jsdelivr.net",
  "cdnjs.cloudflare.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "registry.npmmirror.com",
  "esm.sh",
  "cdn.tailwindcss.com",
];

const SORTED_CDN_HOSTS = [...DISALLOWED_CDN_HOSTS].sort((a, b) => b.length - a.length);
const ESCAPED_CDN_HOSTS = SORTED_CDN_HOSTS.map((host) => host.replaceAll(".", "\\.")).join("|");
const CDN_HOST_PATTERN = new RegExp(
  `(?<![a-zA-Z0-9-])((?:[a-zA-Z0-9-]+\\.)*(?:${ESCAPED_CDN_HOSTS}))(?=$|[^a-zA-Z0-9.-]|\\.(?![a-zA-Z0-9-]))`,
  "giu",
);
const SCANNABLE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".css", ".html"]);
const SCHEME_PREFIX_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const ATTRIBUTE_PATTERN =
  /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
const URL_START_BEFORE_HOST_PATTERN = /(?:https?:)?\/\/[^\s"'<>()]*$/iu;

export interface MeasureCriticalBundleOptions {
  readonly distDir: string;
  readonly maxCriticalBrotliBytes?: number | undefined;
  readonly allowlist?: ReadonlyArray<string> | undefined;
  readonly strictAllChunks?: boolean | undefined;
}

export interface CriticalAssetMeasurement {
  readonly path: string;
  readonly rawBytes: number;
  readonly brotliBytes: number;
  readonly cdnRefs: ReadonlyArray<string>;
}

export interface ChunkCdnFinding {
  readonly path: string;
  readonly cdnRefs: ReadonlyArray<string>;
}

export interface CriticalBundleReport {
  readonly distDir: string;
  readonly indexPath: string;
  readonly maxCriticalBrotliBytes: number;
  readonly totalRawBytes: number;
  readonly totalBrotliBytes: number;
  readonly assets: ReadonlyArray<CriticalAssetMeasurement>;
  readonly missingAssets: ReadonlyArray<string>;
  readonly criticalCdnFindings: ReadonlyArray<ChunkCdnFinding>;
  readonly lazyCdnWarnings: ReadonlyArray<ChunkCdnFinding>;
  readonly errors: ReadonlyArray<string>;
  readonly ok: boolean;
}

const findTagEnd = (html: string, start: number): number => {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
};

const parseAttributes = (rawAttrs: string): Map<string, string> => {
  const attrs = new Map<string, string>();
  ATTRIBUTE_PATTERN.lastIndex = 0;
  let match = ATTRIBUTE_PATTERN.exec(rawAttrs);
  while (match !== null) {
    const name = match[1]?.toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (name !== undefined && !attrs.has(name)) {
      attrs.set(name, value);
    }
    match = ATTRIBUTE_PATTERN.exec(rawAttrs);
  }
  return attrs;
};

const normalizeLocalAssetPath = (rawUrl: string): string | null => {
  const trimmed = rawUrl.trim();
  if (trimmed === "" || trimmed.startsWith("//") || SCHEME_PREFIX_PATTERN.test(trimmed)) {
    return null;
  }
  if (!trimmed.startsWith("/")) return null;
  const queryIndex = trimmed.indexOf("?");
  const hashIndex = trimmed.indexOf("#");
  let cutIndex = trimmed.length;
  if (queryIndex !== -1 && queryIndex < cutIndex) cutIndex = queryIndex;
  if (hashIndex !== -1 && hashIndex < cutIndex) cutIndex = hashIndex;
  const cleaned = trimmed.slice(0, cutIndex);
  if (cleaned === "" || cleaned === "/") return null;
  return cleaned;
};

export function extractCriticalAssetPaths(indexHtml: string): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  const lowerHtml = indexHtml.toLowerCase();

  let cursor = 0;
  while (cursor < indexHtml.length) {
    const lt = indexHtml.indexOf("<", cursor);
    if (lt === -1) break;

    if (indexHtml.startsWith("<!--", lt)) {
      const commentEnd = indexHtml.indexOf("-->", lt + 4);
      if (commentEnd === -1) break;
      cursor = commentEnd + 3;
      continue;
    }

    const tagNameMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/u.exec(indexHtml.slice(lt, lt + 32));
    if (tagNameMatch === null) {
      cursor = lt + 1;
      continue;
    }

    const tagName = (tagNameMatch[1] ?? "").toLowerCase();
    const tagEnd = findTagEnd(indexHtml, lt + tagNameMatch[0].length);
    if (tagEnd === -1) break;

    const rawAttrs = indexHtml.slice(lt + tagNameMatch[0].length, tagEnd);
    let candidate: string | undefined;

    if (tagName === "script") {
      candidate = parseAttributes(rawAttrs).get("src");
    } else if (tagName === "link") {
      const attrs = parseAttributes(rawAttrs);
      const relTokens = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/u);
      if (relTokens.includes("stylesheet") || relTokens.includes("modulepreload")) {
        candidate = attrs.get("href");
      }
    }

    if (candidate !== undefined) {
      const normalized = normalizeLocalAssetPath(candidate);
      if (normalized !== null && !seen.has(normalized)) {
        seen.add(normalized);
        result.push(normalized);
      }
    }

    cursor = tagEnd + 1;
    // Skip raw text bodies so HTML-like strings inside inline scripts or styles are not parsed as tags.
    if (tagName === "script" || tagName === "style") {
      const closeIndex = lowerHtml.indexOf(`</${tagName}`, cursor);
      if (closeIndex === -1) break;
      const closeEnd = indexHtml.indexOf(">", closeIndex);
      if (closeEnd === -1) break;
      cursor = closeEnd + 1;
    }
  }

  return result;
}

const isHostMatch = (host: string, target: string): boolean =>
  host === target || host.endsWith(`.${target}`);

const isAllowedCdnMatch = (
  content: string,
  matchIndex: number,
  matchedHost: string,
  allowlist: ReadonlyArray<string>,
): boolean => {
  if (allowlist.length === 0) return false;
  let urlPrefix: string | null = null;

  for (const rawEntry of allowlist) {
    const entry = rawEntry.trim().toLowerCase().replace(/\/+$/u, "");
    if (entry === "") continue;
    if (!entry.includes("://") && !entry.includes("/")) {
      if (isHostMatch(matchedHost, entry)) return true;
      continue;
    }
    if (urlPrefix === null) {
      const lookbehind = content.slice(Math.max(0, matchIndex - 16), matchIndex);
      const schemeMatch = URL_START_BEFORE_HOST_PATTERN.exec(lookbehind);
      const start = schemeMatch ? matchIndex - schemeMatch[0].length : matchIndex;
      urlPrefix = content.slice(start, matchIndex + entry.length + 16).toLowerCase();
    }
    if (urlPrefix.startsWith(entry)) {
      const nextChar = urlPrefix[entry.length];
      if (nextChar === undefined || /[/#?"'\s),;]/u.test(nextChar)) {
        return true;
      }
    }
  }

  return false;
};

export function findDisallowedCdnRefs(
  content: string,
  allowlist: ReadonlyArray<string> = [],
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const hits: Array<string> = [];
  CDN_HOST_PATTERN.lastIndex = 0;

  let match = CDN_HOST_PATTERN.exec(content);
  while (match !== null) {
    const host = (match[1] ?? "").toLowerCase();
    if (
      host !== "" &&
      !seen.has(host) &&
      !isAllowedCdnMatch(content, match.index, host, allowlist)
    ) {
      seen.add(host);
      hits.push(host);
    }
    match = CDN_HOST_PATTERN.exec(content);
  }

  return hits;
}

const collectScannableFiles = (rootDir: string, currentDir: string, out: Array<string>): void => {
  const entries = NodeFS.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = NodePath.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectScannableFiles(rootDir, fullPath, out);
    } else if (
      entry.isFile() &&
      SCANNABLE_EXTENSIONS.has(NodePath.extname(entry.name).toLowerCase())
    ) {
      out.push(NodePath.relative(rootDir, fullPath).split(NodePath.sep).join("/"));
    }
  }
};

const isContainedPath = (rootDir: string, targetPath: string): boolean =>
  targetPath === rootDir || targetPath.startsWith(`${rootDir}${NodePath.sep}`);

const formatKiB = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KiB`;

export function measureCriticalBundle(options: MeasureCriticalBundleOptions): CriticalBundleReport {
  const distDir = NodePath.resolve(options.distDir);
  const indexPath = NodePath.join(distDir, "index.html");
  const maxCriticalBrotliBytes =
    options.maxCriticalBrotliBytes ?? DEFAULT_MAX_CRITICAL_BROTLI_BYTES;
  const allowlist = options.allowlist ?? [];
  const strictAllChunks = options.strictAllChunks ?? false;

  const assets: Array<CriticalAssetMeasurement> = [];
  const missingAssets: Array<string> = [];
  const criticalCdnFindings: Array<ChunkCdnFinding> = [];
  const lazyCdnWarnings: Array<ChunkCdnFinding> = [];
  const errors: Array<string> = [];

  if (!Number.isFinite(maxCriticalBrotliBytes) || maxCriticalBrotliBytes < 0) {
    errors.push(`Invalid maxCriticalBrotliBytes: ${String(maxCriticalBrotliBytes)}`);
  }

  if (!NodeFS.existsSync(indexPath) || !NodeFS.statSync(indexPath).isFile()) {
    errors.push(`Missing index.html at ${indexPath}`);
    return {
      distDir,
      indexPath,
      maxCriticalBrotliBytes,
      totalRawBytes: 0,
      totalBrotliBytes: 0,
      assets,
      missingAssets,
      criticalCdnFindings,
      lazyCdnWarnings,
      errors,
      ok: false,
    };
  }

  const indexHtml = NodeFS.readFileSync(indexPath, "utf8");
  const indexCdnRefs = findDisallowedCdnRefs(indexHtml, allowlist);
  if (indexCdnRefs.length > 0) {
    criticalCdnFindings.push({ path: "index.html", cdnRefs: indexCdnRefs });
    errors.push(`Disallowed CDN refs in index.html: ${indexCdnRefs.join(", ")}`);
  }

  const criticalPaths = extractCriticalAssetPaths(indexHtml);
  const criticalRelativeSet = new Set<string>(["index.html"]);
  let totalRawBytes = 0;
  let totalBrotliBytes = 0;

  for (const assetPath of criticalPaths) {
    const relativePath = assetPath.replace(/^\/+/u, "");
    const resolvedPath = NodePath.resolve(distDir, relativePath);
    const normalizedRelative = NodePath.relative(distDir, resolvedPath)
      .split(NodePath.sep)
      .join("/");

    if (!isContainedPath(distDir, resolvedPath)) {
      missingAssets.push(assetPath);
      errors.push(`Critical asset escapes distDir: ${assetPath}`);
      continue;
    }
    if (!NodeFS.existsSync(resolvedPath) || !NodeFS.statSync(resolvedPath).isFile()) {
      missingAssets.push(assetPath);
      errors.push(`Missing critical asset: ${assetPath}`);
      continue;
    }

    criticalRelativeSet.add(normalizedRelative);
    const bytes = NodeFS.readFileSync(resolvedPath);
    const rawBytes = bytes.byteLength;
    const brotliBytes = NodeZlib.brotliCompressSync(bytes, {
      params: { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
    }).byteLength;
    const cdnRefs = findDisallowedCdnRefs(bytes.toString("utf8"), allowlist);

    totalRawBytes += rawBytes;
    totalBrotliBytes += brotliBytes;
    assets.push({ path: assetPath, rawBytes, brotliBytes, cdnRefs });

    if (cdnRefs.length > 0) {
      criticalCdnFindings.push({ path: assetPath, cdnRefs });
      errors.push(`Disallowed CDN refs in critical asset ${assetPath}: ${cdnRefs.join(", ")}`);
    }
  }

  if (
    Number.isFinite(maxCriticalBrotliBytes) &&
    maxCriticalBrotliBytes >= 0 &&
    totalBrotliBytes > maxCriticalBrotliBytes
  ) {
    errors.push(
      `Critical bundle brotli size ${formatKiB(totalBrotliBytes)} (${totalBrotliBytes} B) exceeds budget ${formatKiB(maxCriticalBrotliBytes)} (${maxCriticalBrotliBytes} B)`,
    );
  }

  const scannableFiles: Array<string> = [];
  collectScannableFiles(distDir, distDir, scannableFiles);
  scannableFiles.sort();

  for (const relativeFile of scannableFiles) {
    if (criticalRelativeSet.has(relativeFile)) continue;
    const content = NodeFS.readFileSync(NodePath.join(distDir, relativeFile), "utf8");
    const cdnRefs = findDisallowedCdnRefs(content, allowlist);
    if (cdnRefs.length > 0) {
      lazyCdnWarnings.push({ path: relativeFile, cdnRefs });
      if (strictAllChunks) {
        errors.push(`Disallowed CDN refs in lazy chunk ${relativeFile}: ${cdnRefs.join(", ")}`);
      }
    }
  }

  return {
    distDir,
    indexPath,
    maxCriticalBrotliBytes,
    totalRawBytes,
    totalBrotliBytes,
    assets,
    missingAssets,
    criticalCdnFindings,
    lazyCdnWarnings,
    errors,
    ok: errors.length === 0,
  };
}

const runCli = (): void => {
  const { values } = NodeUtil.parseArgs({
    args: process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2),
    options: {
      dist: { type: "string", default: DEFAULT_DIST_DIR },
      "max-critical-br-kb": {
        type: "string",
        default: String(DEFAULT_MAX_CRITICAL_BROTLI_BYTES / 1024),
      },
      "strict-all-chunks": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(
      "Usage: node scripts/verify-web-bundle.ts [--dist apps/web/dist] [--max-critical-br-kb 1536] [--strict-all-chunks]",
    );
    return;
  }

  const maxKb = Number(values["max-critical-br-kb"]);
  if (!Number.isFinite(maxKb) || maxKb <= 0) {
    console.error(`Invalid --max-critical-br-kb value: ${values["max-critical-br-kb"]}`);
    process.exitCode = 1;
    return;
  }

  const report = measureCriticalBundle({
    distDir: values.dist,
    maxCriticalBrotliBytes: Math.round(maxKb * 1024),
    strictAllChunks: values["strict-all-chunks"],
  });

  console.log(
    `[verify-web-bundle] critical assets=${report.assets.length}, raw=${formatKiB(report.totalRawBytes)} (${report.totalRawBytes} B), brotli=${formatKiB(report.totalBrotliBytes)} (${report.totalBrotliBytes} B), budget=${formatKiB(report.maxCriticalBrotliBytes)} (${report.maxCriticalBrotliBytes} B)`,
  );
  for (const asset of report.assets) {
    console.log(
      `  - ${asset.path}: raw=${formatKiB(asset.rawBytes)}, brotli=${formatKiB(asset.brotliBytes)}`,
    );
  }

  if (report.lazyCdnWarnings.length > 0) {
    const label = values["strict-all-chunks"] ? "errors" : "warnings";
    console.warn(`[verify-web-bundle] lazy chunk CDN ${label} (${report.lazyCdnWarnings.length}):`);
    for (const warning of report.lazyCdnWarnings) {
      console.warn(`  ! ${warning.path}: ${warning.cdnRefs.join(", ")}`);
    }
  }

  if (!report.ok) {
    for (const error of report.errors) {
      console.error(`[verify-web-bundle] FAIL: ${error}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log("[verify-web-bundle] OK");
};

if (import.meta.main) {
  runCli();
}
