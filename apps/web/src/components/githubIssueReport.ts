// 职责：提供脱敏后的 GitHub Issue 上报链接构造器与有界客户端运行时错误环形缓冲区。
// 边界与依赖：仅依赖 @n9tools/shared/cliRelease、APP_VERSION 与可选浏览器全局对象，无 React/RPC/网络副作用，避免与 ThreadErrorBanner 循环依赖。
// 核心不变量：所有敏感凭证与用户主目录名先脱敏再截断；路由仅保留 pathname 且剥离 query/hash；最终 URL 长度始终 <= 8192；错误缓存最多保留 5 条且连续去重。
import type { OrchestrationV2ProviderFailureClass } from "@n9tools/contracts";
import { CLI_RELEASES_PAGE_URL } from "@n9tools/shared/cliRelease";

import { APP_VERSION } from "../branding";

export const GITHUB_ISSUES_NEW_URL = `${CLI_RELEASES_PAGE_URL.replace(/\/releases$/u, "")}/issues/new`;
export const MAX_RECENT_ERRORS = 5;

const MAX_GITHUB_ISSUE_ERROR_CHARS = 2000;
const MAX_GITHUB_ISSUE_URL_LENGTH = 8192;
const MAX_RECENT_ERROR_CHARS = 500;
const MAX_USER_AGENT_CHARS = 160;
const MAX_ROUTE_PATH_CHARS = 160;
const MAX_LOCALE_CHARS = 32;
const MAX_META_CHARS = 64;
const MAX_TITLE_SUMMARY_CHARS = 80;
const TRUNCATION_SUFFIX = "\n…(truncated)";
const INLINE_TRUNCATION_SUFFIX = "…(truncated)";

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu;
const SK_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}/gu;
const SECRET_KV_PATTERN =
  /\b((?:api[_-]?key|token|secret|password)["']?\s*[=:]\s*["']?)(?!\[REDACTED\](?:[\s&"',;}]|$))[^\s&"',;}]+/giu;
const HOME_DIR_POSIX_PATTERN = /(^|[^A-Za-z0-9])(\/(?:Users|home)\/)[^/\\\s"'`:;,()<>?#]+/gu;
const HOME_DIR_WIN_PATTERN = /([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/))[^/\\\s"'`:;,()<>?#]+/giu;

const recentRuntimeErrors: string[] = [];
let errorCaptureRefCount = 0;
let removeErrorCaptureListeners: (() => void) | null = null;

function sliceSafe(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  const lastCodeUnit = value.charCodeAt(maxChars - 1);
  return value.slice(0, lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? maxChars - 1 : maxChars);
}

function clipWithSuffix(text: string, maxChars: number, suffix = TRUNCATION_SUFFIX): string {
  if (maxChars <= 0 || text.length === 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= suffix.length) return sliceSafe(text, maxChars);
  return `${sliceSafe(text, maxChars - suffix.length)}${suffix}`;
}

export function redactErrorForGithubIssue(raw: string): string {
  return raw
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(SK_KEY_PATTERN, "[REDACTED]")
    .replace(SECRET_KV_PATTERN, "$1[REDACTED]")
    .replace(HOME_DIR_POSIX_PATTERN, "$1$2[REDACTED]")
    .replace(HOME_DIR_WIN_PATTERN, "$1[REDACTED]");
}

function extractNestedErrorMessage(error: string): string {
  let payload: unknown;
  try {
    payload = JSON.parse(error);
  } catch {
    return error;
  }
  if (typeof payload !== "object" || payload === null || !("error" in payload)) {
    return error;
  }
  const nestedError = payload.error;
  if (typeof nestedError !== "object" || nestedError === null || !("message" in nestedError)) {
    return error;
  }
  return typeof nestedError.message === "string" && nestedError.message.trim().length > 0
    ? nestedError.message
    : error;
}

function sanitizeMetaValue(raw: string | null | undefined, maxChars: number): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = redactErrorForGithubIssue(raw).replace(/\s+/gu, " ").replaceAll("`", "'").trim();
  return cleaned.length > 0 ? sliceSafe(cleaned, maxChars) : null;
}

function sanitizeRoutePath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let pathname = trimmed;
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/u.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      pathname = trimmed;
    }
  }
  const cutIndex = pathname.search(/[?#]/u);
  if (cutIndex >= 0) {
    pathname = pathname.slice(0, cutIndex);
  }
  return sanitizeMetaValue(pathname, MAX_ROUTE_PATH_CHARS);
}

function readDefaultUserAgent(): string {
  return typeof navigator === "object" && typeof navigator.userAgent === "string"
    ? navigator.userAgent
    : "unknown";
}

function readDefaultLocale(): string | null {
  const docLang =
    typeof document === "object" && typeof document.documentElement?.lang === "string"
      ? document.documentElement.lang
      : "";
  const navLang =
    typeof navigator === "object" && typeof navigator.language === "string"
      ? navigator.language
      : "";
  return docLang.trim() || navLang.trim() || null;
}

function readDefaultRoutePath(): string | null {
  return typeof window === "object" && typeof window.location?.pathname === "string"
    ? window.location.pathname
    : null;
}

function detectDefaultRuntime(): "desktop" | "web" {
  return typeof window === "object" && Boolean(window.desktopBridge) ? "desktop" : "web";
}

function normalizeRecentErrorEntry(raw: string): string | null {
  const redacted = redactErrorForGithubIssue(raw).replace(/\s+/gu, " ").trim();
  if (redacted.length === 0) return null;
  return clipWithSuffix(redacted, MAX_RECENT_ERROR_CHARS, INLINE_TRUNCATION_SUFFIX);
}

function pushBoundedUnique(target: string[], entry: string): void {
  if (target.at(-1) === entry) return;
  target.push(entry);
  if (target.length > MAX_RECENT_ERRORS) {
    target.splice(0, target.length - MAX_RECENT_ERRORS);
  }
}

export function recordRecentRuntimeError(raw: string): void {
  const entry = normalizeRecentErrorEntry(raw);
  if (entry === null) return;
  pushBoundedUnique(recentRuntimeErrors, entry);
}

export function getRecentRuntimeErrors(): ReadonlyArray<string> {
  return [...recentRuntimeErrors];
}

export function resetRecentRuntimeErrorsForTest(): void {
  recentRuntimeErrors.length = 0;
}

function formatCapturedErrorEvent(event: Event): string {
  if ("error" in event && event.error instanceof Error) {
    return event.error.message ? `${event.error.name}: ${event.error.message}` : event.error.name;
  }
  if ("message" in event && typeof event.message === "string" && event.message.trim().length > 0) {
    return event.message;
  }
  return "";
}

function formatCapturedRejection(event: Event): string {
  const reason = "reason" in event ? event.reason : undefined;
  if (reason instanceof Error) {
    return reason.message ? `${reason.name}: ${reason.message}` : reason.name;
  }
  if (typeof reason === "string") {
    return reason;
  }
  if (reason !== undefined && reason !== null) {
    try {
      return JSON.stringify(reason) ?? String(reason);
    } catch {
      return String(reason);
    }
  }
  return "";
}

export function installRecentRuntimeErrorCapture(): () => void {
  if (typeof window === "undefined") {
    return () => undefined;
  }
  if (errorCaptureRefCount === 0) {
    const onError = (event: Event) => {
      const formatted = formatCapturedErrorEvent(event);
      if (formatted.length > 0) {
        recordRecentRuntimeError(formatted);
      }
    };
    const onUnhandledRejection = (event: Event) => {
      const formatted = formatCapturedRejection(event);
      if (formatted.length > 0) {
        recordRecentRuntimeError(formatted);
      }
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    removeErrorCaptureListeners = () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      removeErrorCaptureListeners = null;
    };
  }
  errorCaptureRefCount += 1;
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    errorCaptureRefCount = Math.max(0, errorCaptureRefCount - 1);
    if (errorCaptureRefCount === 0) {
      removeErrorCaptureListeners?.();
    }
  };
}

function encodeIssueUrl(title: string, body: string): string {
  const params = new URLSearchParams({ title, body });
  return `${GITHUB_ISSUES_NEW_URL}?${params.toString()}`;
}

function fitMaxLength(
  upperBound: number,
  render: (length: number) => string,
): { readonly length: number; readonly url: string } {
  const fullUrl = render(upperBound);
  if (fullUrl.length <= MAX_GITHUB_ISSUE_URL_LENGTH) {
    return { length: upperBound, url: fullUrl };
  }
  const emptyUrl = render(0);
  if (emptyUrl.length > MAX_GITHUB_ISSUE_URL_LENGTH) {
    return { length: 0, url: emptyUrl };
  }
  let low = 0;
  let high = upperBound;
  let bestUrl = emptyUrl;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = render(mid);
    if (candidate.length <= MAX_GITHUB_ISSUE_URL_LENGTH) {
      low = mid;
      bestUrl = candidate;
    } else {
      high = mid - 1;
    }
  }
  return { length: low, url: bestUrl };
}

function buildBoundedGithubIssueUrl(
  title: string,
  maxBodyBudget: number,
  buildBody: (budget: number) => string,
): string {
  const fittedBody = fitMaxLength(maxBodyBudget, (budget) =>
    encodeIssueUrl(title, buildBody(budget)),
  );
  if (fittedBody.url.length <= MAX_GITHUB_ISSUE_URL_LENGTH) {
    return fittedBody.url;
  }
  const minimalBody = buildBody(0);
  const slicedBody = fitMaxLength(minimalBody.length, (len) =>
    encodeIssueUrl(title, sliceSafe(minimalBody, len)),
  );
  if (slicedBody.url.length <= MAX_GITHUB_ISSUE_URL_LENGTH) {
    return slicedBody.url;
  }
  return fitMaxLength(title.length, (len) => encodeIssueUrl(sliceSafe(title, len), "")).url;
}

function sanitizeRecentErrorsList(entries: ReadonlyArray<string>): ReadonlyArray<string> {
  const result: string[] = [];
  for (const raw of entries) {
    const entry = normalizeRecentErrorEntry(raw);
    if (entry === null) continue;
    pushBoundedUnique(result, entry);
  }
  return result;
}

function collectSafeEnvironmentLines(input: {
  readonly currentVersion?: string | undefined;
  readonly runtime?: "desktop" | "web" | undefined;
  readonly userAgent?: string | null | undefined;
  readonly serverVersion?: string | null | undefined;
  readonly serverPlatform?: string | null | undefined;
  readonly routePath?: string | null | undefined;
  readonly locale?: string | null | undefined;
  readonly source?: string | undefined;
}): string[] {
  const version = sanitizeMetaValue(input.currentVersion ?? APP_VERSION, MAX_META_CHARS) ?? "0.0.0";
  const runtimeLabel = (input.runtime ?? detectDefaultRuntime()) === "desktop" ? "Desktop" : "Web";
  const userAgent =
    sanitizeMetaValue(
      input.userAgent !== undefined ? input.userAgent : readDefaultUserAgent(),
      MAX_USER_AGENT_CHARS,
    ) ?? "unknown";
  const serverVersion = sanitizeMetaValue(input.serverVersion, MAX_META_CHARS);
  const serverPlatform = sanitizeMetaValue(input.serverPlatform, MAX_META_CHARS);
  const routePath = sanitizeRoutePath(
    input.routePath !== undefined ? input.routePath : readDefaultRoutePath(),
  );
  const locale = sanitizeMetaValue(
    input.locale !== undefined ? input.locale : readDefaultLocale(),
    MAX_LOCALE_CHARS,
  );
  const source = sanitizeMetaValue(input.source, MAX_META_CHARS);
  const lines = [
    `- Version: \`${version}\``,
    `- Runtime: \`${runtimeLabel}\``,
    `- Platform: \`${userAgent}\``,
  ];
  if (serverVersion !== null) lines.push(`- Server version: \`${serverVersion}\``);
  if (serverPlatform !== null) lines.push(`- Server platform: \`${serverPlatform}\``);
  if (routePath !== null) lines.push(`- Route: \`${routePath}\``);
  if (locale !== null) lines.push(`- Locale: \`${locale}\``);
  if (source !== null) lines.push(`- Source: \`${source}\``);
  return lines;
}

export function buildGithubErrorIssueUrl(input: {
  readonly error: string;
  readonly errorClass?: OrchestrationV2ProviderFailureClass | null | undefined;
  readonly errorCode?: string | null | undefined;
  readonly summary?: string | null | undefined;
}): string {
  const rawDiagnosis =
    input.errorCode && input.errorCode.trim().length > 0
      ? input.errorCode
      : (input.errorClass ?? "provider_error");
  const diagnosisCode = sanitizeMetaValue(rawDiagnosis, MAX_META_CHARS) ?? "provider_error";
  const redactedFull = redactErrorForGithubIssue(input.error);
  const maxErrorChars = Math.min(redactedFull.length, MAX_GITHUB_ISSUE_ERROR_CHARS);
  const summarySource =
    input.summary && input.summary.trim().length > 0
      ? input.summary
      : extractNestedErrorMessage(input.error);
  const redactedSummary = sliceSafe(
    redactErrorForGithubIssue(summarySource).replace(/\s+/gu, " ").trim(),
    MAX_TITLE_SUMMARY_CHARS,
  );
  const title = redactedSummary
    ? `fix: ${diagnosisCode} - ${redactedSummary}`
    : `fix: ${diagnosisCode}`;
  const headerLines = [
    "## Error",
    `- Diagnosis: \`${diagnosisCode}\``,
    ...collectSafeEnvironmentLines({}),
  ];
  return buildBoundedGithubIssueUrl(title, maxErrorChars, (budget) => {
    const clipped = clipWithSuffix(redactedFull, budget);
    return [...headerLines, "", "```text", clipped, "```"].join("\n");
  });
}

export interface GithubDiagnosticsIssueInput {
  readonly source?: string | undefined;
  readonly error?: string | null | undefined;
  readonly serverVersion?: string | null | undefined;
  readonly serverPlatform?: string | null | undefined;
  readonly currentVersion?: string | undefined;
  readonly runtime?: "desktop" | "web" | undefined;
  readonly routePath?: string | null | undefined;
  readonly locale?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
  readonly recentErrors?: ReadonlyArray<string> | undefined;
}

function buildGithubDiagnosticsParts(input: GithubDiagnosticsIssueInput = {}) {
  const source = sanitizeMetaValue(input.source, MAX_META_CHARS);
  const rawError =
    typeof input.error === "string" && input.error.trim().length > 0 ? input.error : "";
  const redactedFullError = rawError.length > 0 ? redactErrorForGithubIssue(rawError) : "";
  const maxErrorChars = Math.min(redactedFullError.length, MAX_GITHUB_ISSUE_ERROR_CHARS);
  const recentList = sanitizeRecentErrorsList(
    input.recentErrors !== undefined ? input.recentErrors : getRecentRuntimeErrors(),
  );
  const recentBlock = recentList.map((entry) => `- ${entry}`).join("\n");
  const summaryForTitle =
    rawError.length > 0
      ? sliceSafe(
          redactErrorForGithubIssue(extractNestedErrorMessage(rawError))
            .replace(/\s+/gu, " ")
            .trim(),
          MAX_TITLE_SUMMARY_CHARS,
        )
      : "";
  const title =
    summaryForTitle.length > 0
      ? `bug: ${source !== null ? `${source} - ` : ""}${summaryForTitle}`
      : source !== null
        ? `bug: ${source} issue`
        : "bug: diagnostics report";
  const staticLines = [
    "## Summary",
    "Auto-collected issue report.",
    "",
    "## Environment",
    ...collectSafeEnvironmentLines(input),
  ];
  const buildBody = (budget: number) => {
    const sections = [...staticLines];
    const errorBudget = Math.min(maxErrorChars, budget);
    const recentBudget = Math.max(0, budget - errorBudget);
    if (errorBudget > 0) {
      sections.push(
        "",
        "## Error",
        "```text",
        clipWithSuffix(redactedFullError, errorBudget),
        "```",
      );
    }
    if (recentBudget > 0 && recentBlock.length > 0) {
      sections.push(
        "",
        "## Recent Errors",
        "```text",
        clipWithSuffix(recentBlock, recentBudget),
        "```",
      );
    }
    return sections.join("\n");
  };
  return {
    title,
    source,
    rawError: redactedFullError,
    recentList,
    maxBodyBudget: maxErrorChars + recentBlock.length,
    buildBody,
  };
}

export function buildGithubDiagnosticsIssueUrl(input: GithubDiagnosticsIssueInput = {}): string {
  const parts = buildGithubDiagnosticsParts(input);
  return buildBoundedGithubIssueUrl(parts.title, parts.maxBodyBudget, parts.buildBody);
}

export interface GithubIssueUploadResponse {
  readonly uploaded: boolean;
  readonly reason?:
    | "duplicate"
    | "rate_limited"
    | "unauthenticated"
    | "upload_failed"
    | "unsupported";
  readonly issueUrl?: string;
  readonly fallbackUrl: string;
  readonly collectedServerFailures: number;
  readonly message?: string;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export async function reportGithubIssueViaServer(
  input: GithubDiagnosticsIssueInput = {},
): Promise<GithubIssueUploadResponse> {
  const parts = buildGithubDiagnosticsParts(input);
  const fallbackUrl = buildBoundedGithubIssueUrl(parts.title, parts.maxBodyBudget, parts.buildBody);
  if (typeof window === "undefined" || !isLoopbackHost(window.location.hostname)) {
    return {
      uploaded: false,
      reason: "unsupported",
      fallbackUrl,
      collectedServerFailures: 0,
    };
  }
  try {
    const response = await fetch("/api/local/report-github-issue", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: parts.title,
        body: parts.buildBody(parts.maxBodyBudget),
        ...(parts.source ? { source: parts.source } : {}),
        ...(parts.rawError ? { error: parts.rawError } : {}),
        ...(parts.recentList.length > 0 ? { recentErrors: parts.recentList } : {}),
      }),
    });
    if (!response.ok) {
      return {
        uploaded: false,
        reason:
          response.status === 401 || response.status === 403 ? "unauthenticated" : "upload_failed",
        fallbackUrl,
        collectedServerFailures: 0,
      };
    }
    const payload = (await response.json()) as {
      uploaded?: unknown;
      reason?: unknown;
      issueUrl?: unknown;
      fallbackUrl?: unknown;
      collectedServerFailures?: unknown;
      message?: unknown;
    };
    const issueUrl = typeof payload.issueUrl === "string" ? payload.issueUrl : undefined;
    const reason =
      payload.reason === "duplicate" ||
      payload.reason === "rate_limited" ||
      payload.reason === "unauthenticated" ||
      payload.reason === "upload_failed"
        ? payload.reason
        : undefined;
    return {
      uploaded: payload.uploaded === true,
      ...(reason ? { reason } : {}),
      ...(issueUrl ? { issueUrl } : {}),
      fallbackUrl:
        typeof payload.fallbackUrl === "string" &&
        payload.fallbackUrl.startsWith(`${GITHUB_ISSUES_NEW_URL}?`)
          ? payload.fallbackUrl
          : fallbackUrl,
      collectedServerFailures:
        typeof payload.collectedServerFailures === "number" ? payload.collectedServerFailures : 0,
      ...(typeof payload.message === "string" ? { message: payload.message } : {}),
    };
  } catch {
    return {
      uploaded: false,
      reason: "upload_failed",
      fallbackUrl,
      collectedServerFailures: 0,
    };
  }
}
