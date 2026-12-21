// 职责：服务端仅限本机回环的 GitHub Issue 自动采集脱敏与自动上传（支持 GH_TOKEN/GITHUB_TOKEN 或本机 gh CLI）。
// 边界与依赖：复用 CLI_RELEASES_PAGE_URL 目标仓库与 TraceDiagnostics 诊断摘要；不接受客户端任意仓库或 shell 插值。
// 核心不变量：上传前在服务端二次脱敏凭证与用户目录名；同指纹 10 分钟去重、全局 10 分钟最多 5 次；未鉴权或失败时返回有界 fallbackUrl。
// oxlint-disable effecttsgo/node-builtin-import -- 调用本机 gh CLI 需要异步子进程与受控临时 body 文件。
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ServerTraceDiagnosticsResult } from "@n9tools/contracts";
import { CLI_RELEASES_PAGE_URL } from "@n9tools/shared/cliRelease";

export const LOCAL_REPORT_GITHUB_ISSUE_PATH = "/api/local/report-github-issue";
export const MAX_REPORT_ISSUE_BODY_BYTES = 32 * 1024;
export const REPORT_GITHUB_ISSUE_TIMEOUT_MS = 30_000;
const MAX_TITLE_CHARS = 120;
const MAX_BODY_CHARS = 16_000;
const MAX_FALLBACK_URL_LENGTH = 8_192;
const MAX_TRACE_ITEMS = 5;
const MAX_TRACE_MESSAGE_CHARS = 240;
const MAX_CLIENT_RECENT_ERRORS = 5;
const MAX_RECENT_ERROR_CHARS = 500;
const UPLOAD_WINDOW_MS = 10 * 60_000;
const MAX_UPLOADS_PER_WINDOW = 5;
const GITHUB_ISSUE_URL_PATTERN = /^https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/issues\/\d+\/?$/i;

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu;
const SK_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}/gu;
const GITHUB_TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})/gu;
const SECRET_KV_PATTERN =
  /\b((?:api[_-]?key|token|secret|password|authorization)["']?\s*[=:]\s*["']?)(?!\[REDACTED\](?:[\s&"',;}]|$))[^\s&"',;}]+/giu;
const HOME_DIR_POSIX_PATTERN = /(^|[^A-Za-z0-9])(\/(?:Users|home)\/)[^/\\\s"'`:;,()<>?#]+/gu;
const HOME_DIR_WIN_PATTERN = /([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/))[^/\\\s"'`:;,()<>?#]+/giu;

export function resolveIssueRepositoryFromReleasesUrl(
  releasesUrl: string = CLI_RELEASES_PAGE_URL,
): string | null {
  try {
    const url = new URL(releasesUrl);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") return null;
    const match = /^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/releases\/?$/u.exec(url.pathname);
    if (!match?.[1] || !match[2]) return null;
    return `${match[1]}/${match[2]}`;
  } catch {
    return null;
  }
}

export const DEFAULT_GITHUB_ISSUE_REPOSITORY =
  resolveIssueRepositoryFromReleasesUrl() ?? "kwannz/N9";
export const DEFAULT_GITHUB_ISSUES_NEW_URL = `https://github.com/${DEFAULT_GITHUB_ISSUE_REPOSITORY}/issues/new`;

function sliceSafe(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  const lastCodeUnit = value.charCodeAt(maxChars - 1);
  return value.slice(0, lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? maxChars - 1 : maxChars);
}

export function redactIssueText(raw: string): string {
  return raw
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(SK_KEY_PATTERN, "[REDACTED]")
    .replace(GITHUB_TOKEN_PATTERN, "[REDACTED]")
    .replace(SECRET_KV_PATTERN, "$1[REDACTED]")
    .replace(HOME_DIR_POSIX_PATTERN, "$1$2[REDACTED]")
    .replace(HOME_DIR_WIN_PATTERN, "$1[REDACTED]");
}

function sanitizeLine(raw: string | null | undefined, maxChars: number): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = redactIssueText(raw).replace(/\s+/gu, " ").replaceAll("`", "'").trim();
  return cleaned.length > 0 ? sliceSafe(cleaned, maxChars) : null;
}

export interface ParsedReportGithubIssueBody {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly source?: string | undefined;
  readonly error?: string | undefined;
  readonly recentErrors?: ReadonlyArray<string> | undefined;
}

export type ParseReportGithubIssueResult =
  | { readonly ok: true; readonly value: ParsedReportGithubIssueBody }
  | { readonly ok: false; readonly error: "invalid_request" };

export function parseReportGithubIssueBody(rawText: string): ParseReportGithubIssueResult {
  if (Buffer.byteLength(rawText, "utf8") > MAX_REPORT_ISSUE_BODY_BYTES) {
    return { ok: false, error: "invalid_request" };
  }
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "invalid_request" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "invalid_request" };
  }
  const record = parsed as Record<string, unknown>;
  for (const field of ["title", "body", "source", "error"] as const) {
    if (record[field] !== undefined && typeof record[field] !== "string") {
      return { ok: false, error: "invalid_request" };
    }
  }
  let recentErrors: ReadonlyArray<string> | undefined;
  if (record.recentErrors !== undefined) {
    if (
      !Array.isArray(record.recentErrors) ||
      !record.recentErrors.every((entry) => typeof entry === "string")
    ) {
      return { ok: false, error: "invalid_request" };
    }
    recentErrors = record.recentErrors
      .slice(0, MAX_CLIENT_RECENT_ERRORS)
      .map((entry) => sliceSafe(redactIssueText(entry), MAX_RECENT_ERROR_CHARS))
      .filter((entry) => entry.trim().length > 0);
  }
  return {
    ok: true,
    value: {
      title: typeof record.title === "string" ? record.title : undefined,
      body: typeof record.body === "string" ? record.body : undefined,
      source: typeof record.source === "string" ? record.source : undefined,
      error: typeof record.error === "string" ? record.error : undefined,
      recentErrors,
    },
  };
}

export function summarizeServerTraceDiagnostics(
  diagnostics: ServerTraceDiagnosticsResult | null | undefined,
): {
  readonly markdown: string;
  readonly failureCount: number;
} {
  if (!diagnostics) return { markdown: "", failureCount: 0 };
  const failures = diagnostics.latestFailures.slice(0, MAX_TRACE_ITEMS);
  const logs = diagnostics.latestWarningAndErrorLogs.slice(0, MAX_TRACE_ITEMS);
  const sections: string[] = [];
  if (failures.length > 0) {
    const lines = failures.map((failure) => {
      const span = sanitizeLine(failure.name, 80) ?? "unknown";
      const cause = sanitizeLine(failure.cause, MAX_TRACE_MESSAGE_CHARS) ?? "";
      return `- [${Math.round(failure.durationMs)}ms] ${span}${cause ? `: ${cause}` : ""}`;
    });
    sections.push("## Server Recent Failures", "```text", lines.join("\n"), "```");
  }
  if (logs.length > 0) {
    const lines = logs.map((entry) => {
      const level = sanitizeLine(entry.level, 16) ?? "WARN";
      const span = sanitizeLine(entry.spanName, 80) ?? "unknown";
      const message = sanitizeLine(entry.message, MAX_TRACE_MESSAGE_CHARS) ?? "";
      return `- [${level}] ${span}: ${message}`;
    });
    sections.push(
      ...(sections.length > 0 ? [""] : []),
      "## Server Warning/Error Logs",
      "```text",
      lines.join("\n"),
      "```",
    );
  }
  return {
    markdown: sections.join("\n"),
    failureCount: failures.length,
  };
}

export function composeGithubIssueDocument(input: {
  readonly client: ParsedReportGithubIssueBody;
  readonly serverVersion: string;
  readonly serverPlatform: string;
  readonly traceDiagnostics?: ServerTraceDiagnosticsResult | null | undefined;
}): {
  readonly title: string;
  readonly body: string;
  readonly fingerprint: string;
  readonly collectedServerFailures: number;
  readonly fallbackUrl: string;
} {
  const source = sanitizeLine(input.client.source, 64);
  const rawError = input.client.error ? redactIssueText(input.client.error).trim() : "";
  const clientTitle = sanitizeLine(input.client.title, MAX_TITLE_CHARS);
  const title =
    clientTitle ??
    (rawError
      ? sliceSafe(
          `bug: ${source ? `${source} - ` : ""}${rawError.replace(/\s+/gu, " ")}`,
          MAX_TITLE_CHARS,
        )
      : source
        ? `bug: ${source} issue`
        : "bug: auto-collected diagnostics");

  const traceSummary = summarizeServerTraceDiagnostics(input.traceDiagnostics);
  const parts: string[] = [];
  if (input.client.body && input.client.body.trim().length > 0) {
    parts.push(redactIssueText(input.client.body.trim()));
  } else {
    parts.push(
      "## Summary",
      "Auto-collected issue report.",
      "",
      "## Environment",
      `- Server version: \`${sanitizeLine(input.serverVersion, 64) ?? "unknown"}\``,
      `- Server platform: \`${sanitizeLine(input.serverPlatform, 64) ?? "unknown"}\``,
    );
    if (source) parts.push(`- Source: \`${source}\``);
    if (rawError) {
      parts.push("", "## Error", "```text", sliceSafe(rawError, 2_000), "```");
    }
    if (input.client.recentErrors && input.client.recentErrors.length > 0) {
      parts.push(
        "",
        "## Recent Errors",
        "```text",
        input.client.recentErrors.map((entry) => `- ${entry}`).join("\n"),
        "```",
      );
    }
  }
  if (traceSummary.markdown.length > 0) {
    parts.push("", traceSummary.markdown);
  }
  const body = sliceSafe(redactIssueText(parts.join("\n")), MAX_BODY_CHARS);
  const primarySignal =
    rawError.slice(0, 240) ||
    input.client.recentErrors?.[0]?.slice(0, 240) ||
    traceSummary.markdown.slice(0, 240) ||
    title;
  const fingerprint = NodeCrypto.createHash("sha256")
    .update(`${title}\0${primarySignal}`)
    .digest("hex")
    .slice(0, 16);

  return {
    title,
    body,
    fingerprint,
    collectedServerFailures: traceSummary.failureCount,
    fallbackUrl: buildBoundedFallbackIssueUrl(title, body),
  };
}

export function buildBoundedFallbackIssueUrl(
  title: string,
  body: string,
  issuesNewUrl: string = DEFAULT_GITHUB_ISSUES_NEW_URL,
): string {
  const safeTitle = sliceSafe(redactIssueText(title), MAX_TITLE_CHARS);
  const safeBody = redactIssueText(body);
  const encode = (t: string, b: string) =>
    `${issuesNewUrl}?${new URLSearchParams({ title: t, body: b }).toString()}`;
  const full = encode(safeTitle, safeBody);
  if (full.length <= MAX_FALLBACK_URL_LENGTH) return full;

  let low = 0;
  let high = safeBody.length;
  let best = encode(safeTitle, "");
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = encode(safeTitle, sliceSafe(safeBody, mid));
    if (candidate.length <= MAX_FALLBACK_URL_LENGTH) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best.length <= MAX_FALLBACK_URL_LENGTH ? best : encode(sliceSafe(safeTitle, 40), "");
}

interface UploadHistoryEntry {
  readonly fingerprint: string;
  readonly timestamp: number;
  issueUrl?: string | undefined;
}

export interface UploadRateLimitStore {
  readonly entries: UploadHistoryEntry[];
}

export function createUploadRateLimitStore(): UploadRateLimitStore {
  return { entries: [] };
}

export type RateLimitReservation =
  | {
      readonly allowed: true;
      readonly release: () => void;
      readonly markUrl: (url: string) => void;
    }
  | {
      readonly allowed: false;
      readonly reason: "duplicate" | "rate_limited";
      readonly existingUrl?: string | undefined;
    };

export function reserveUploadSlot(
  store: UploadRateLimitStore,
  fingerprint: string,
  nowMs: number,
): RateLimitReservation {
  const cutoff = nowMs - UPLOAD_WINDOW_MS;
  while (store.entries.length > 0 && store.entries[0]!.timestamp < cutoff) {
    store.entries.shift();
  }
  const existing = store.entries.find((entry) => entry.fingerprint === fingerprint);
  if (existing !== undefined) {
    return { allowed: false, reason: "duplicate", existingUrl: existing.issueUrl };
  }
  if (store.entries.length >= MAX_UPLOADS_PER_WINDOW) {
    return { allowed: false, reason: "rate_limited" };
  }
  const entry: UploadHistoryEntry = { fingerprint, timestamp: nowMs };
  store.entries.push(entry);
  return {
    allowed: true,
    release: () => {
      const index = store.entries.indexOf(entry);
      if (index >= 0) store.entries.splice(index, 1);
    },
    markUrl: (url: string) => {
      entry.issueUrl = url;
    },
  };
}

export type GithubIssueUploadFailureReason =
  | "duplicate"
  | "rate_limited"
  | "unauthenticated"
  | "upload_failed";

export interface UploadGithubIssueResult {
  readonly uploaded: boolean;
  readonly reason?: GithubIssueUploadFailureReason | undefined;
  readonly issueUrl?: string | undefined;
  readonly fallbackUrl: string;
  readonly collectedServerFailures: number;
  readonly message?: string | undefined;
}

export interface GhCliRunnerResult {
  readonly error: {
    readonly code?: string | number | null | undefined;
    readonly message?: string | undefined;
  } | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type GhCliRunner = (input: {
  readonly repository: string;
  readonly title: string;
  readonly body: string;
  readonly signal?: AbortSignal | undefined;
}) => Promise<GhCliRunnerResult>;

export type GithubApiFetch = (
  url: string,
  init: RequestInit,
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly json: () => Promise<unknown>;
}>;

export function extractGithubIssueUrl(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (GITHUB_ISSUE_URL_PATTERN.test(trimmed)) return trimmed;
  }
  return null;
}

function isAuthErrorText(text: string): boolean {
  return /not logged into|gh auth login|bad credentials|authentication|unauthorized|http 401|http 403/i.test(
    text,
  );
}

const defaultGhCliRunner: GhCliRunner = async (input) => {
  let tempDir: string | null = null;
  try {
    tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-gh-issue-"));
    const bodyFile = NodePath.join(tempDir, "body.md");
    await NodeFSP.writeFile(bodyFile, input.body, { encoding: "utf8", mode: 0o600 });
    return await new Promise<GhCliRunnerResult>((resolve) => {
      NodeChildProcess.execFile(
        "gh",
        [
          "issue",
          "create",
          "--repo",
          input.repository,
          "--title",
          input.title,
          "--body-file",
          bodyFile,
        ],
        {
          timeout: REPORT_GITHUB_ISSUE_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
          ...(input.signal ? { signal: input.signal } : {}),
        },
        (error, stdout, stderr) => {
          resolve({
            error: error
              ? {
                  code: (error as NodeJS.ErrnoException).code ?? null,
                  message: error.message,
                }
              : null,
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
          });
        },
      );
    });
  } catch (error) {
    return {
      error: {
        code: (error as NodeJS.ErrnoException).code ?? null,
        message: error instanceof Error ? error.message : String(error),
      },
      stdout: "",
      stderr: "",
    };
  } finally {
    if (tempDir !== null) {
      await NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
};

export const defaultUploadRateLimitStore = createUploadRateLimitStore();

export async function uploadGithubIssue(input: {
  readonly repository?: string | undefined;
  readonly title: string;
  readonly body: string;
  readonly fingerprint: string;
  readonly collectedServerFailures: number;
  readonly fallbackUrl: string;
  readonly githubToken?: string | undefined;
  readonly rateLimitStore?: UploadRateLimitStore | undefined;
  readonly nowMs: number;
  readonly runGh?: GhCliRunner | undefined;
  readonly fetchImpl?: GithubApiFetch | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<UploadGithubIssueResult> {
  const repository = input.repository ?? DEFAULT_GITHUB_ISSUE_REPOSITORY;
  const store = input.rateLimitStore ?? defaultUploadRateLimitStore;
  const reservation = reserveUploadSlot(store, input.fingerprint, input.nowMs);
  if (!reservation.allowed) {
    return {
      uploaded: false,
      reason: reservation.reason,
      ...(reservation.existingUrl ? { issueUrl: reservation.existingUrl } : {}),
      fallbackUrl: input.fallbackUrl,
      collectedServerFailures: input.collectedServerFailures,
      message:
        reservation.reason === "duplicate"
          ? "A matching issue was already uploaded recently."
          : "Too many automatic GitHub issue uploads in a short window.",
    };
  }

  const token = input.githubToken?.trim();
  if (token) {
    const fetchFn = input.fetchImpl ?? fetch;
    try {
      const response = await fetchFn(`https://api.github.com/repos/${repository}/issues`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": "n9-diagnostics-uploader",
        },
        body: JSON.stringify({ title: input.title, body: input.body }),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (response.ok) {
        const data = (await response.json()) as { html_url?: unknown };
        if (typeof data.html_url === "string" && GITHUB_ISSUE_URL_PATTERN.test(data.html_url)) {
          reservation.markUrl(data.html_url);
          return {
            uploaded: true,
            issueUrl: data.html_url,
            fallbackUrl: input.fallbackUrl,
            collectedServerFailures: input.collectedServerFailures,
          };
        }
      }
      reservation.release();
      const unauthenticated = response.status === 401 || response.status === 403;
      return {
        uploaded: false,
        reason: unauthenticated ? "unauthenticated" : "upload_failed",
        fallbackUrl: input.fallbackUrl,
        collectedServerFailures: input.collectedServerFailures,
        message: `GitHub API returned HTTP ${response.status}.`,
      };
    } catch (error) {
      reservation.release();
      return {
        uploaded: false,
        reason: "upload_failed",
        fallbackUrl: input.fallbackUrl,
        collectedServerFailures: input.collectedServerFailures,
        message:
          error instanceof Error ? redactIssueText(error.message) : "GitHub API request failed.",
      };
    }
  }

  const runner = input.runGh ?? defaultGhCliRunner;
  const result = await runner({
    repository,
    title: input.title,
    body: input.body,
    signal: input.signal,
  });
  const issueUrl = result.error === null ? extractGithubIssueUrl(result.stdout) : null;
  if (issueUrl !== null) {
    reservation.markUrl(issueUrl);
    return {
      uploaded: true,
      issueUrl,
      fallbackUrl: input.fallbackUrl,
      collectedServerFailures: input.collectedServerFailures,
    };
  }
  reservation.release();
  const detail = [result.stderr, result.error?.message].filter(Boolean).join(" ").trim();
  const unauthenticated = result.error?.code === "ENOENT" || isAuthErrorText(detail);
  return {
    uploaded: false,
    reason: unauthenticated ? "unauthenticated" : "upload_failed",
    fallbackUrl: input.fallbackUrl,
    collectedServerFailures: input.collectedServerFailures,
    ...(detail ? { message: sliceSafe(redactIssueText(detail), 240) } : {}),
  };
}
