import {
  isGatewayKeyQuotaExceeded,
  isGatewayPaymentRequired,
  type OrchestrationV2ProviderFailureClass,
} from "@n9tools/contracts";
import { CLI_RELEASES_PAGE_URL } from "@n9tools/shared/cliRelease";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@n9tools/shared/usageLimits";
import { claimPurchaseNavigation } from "@n9tools/client-runtime/gateway-purchase";
import { msg, T, useGT } from "gt-react";
import { memo, useEffect } from "react";
import { m } from "../../i18n/messages";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { CircleAlertIcon, ExternalLinkIcon, XIcon } from "lucide-react";
import { readLocalApi } from "../../localApi";
import { OpenAI } from "../Icons";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { ExpandableText } from "../settings/ExpandableText";

const GITHUB_ISSUES_NEW_URL = `${CLI_RELEASES_PAGE_URL.replace(/\/releases$/u, "")}/issues/new`;
const MAX_GITHUB_ISSUE_ERROR_CHARS = 2000;

export function redactErrorForGithubIssue(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, "[REDACTED]")
    .replace(/\b((?:api[_-]?key|token|secret|password)\s*[=:]\s*)[^\s&"',;]+/giu, "$1[REDACTED]");
}

export function buildGithubErrorIssueUrl(input: {
  readonly error: string;
  readonly errorClass?: OrchestrationV2ProviderFailureClass | null | undefined;
  readonly errorCode?: string | null | undefined;
}): string {
  const diagnosisCode = threadErrorDiagnosisCode(input.errorClass, input.errorCode);
  const redactedFull = redactErrorForGithubIssue(input.error);
  const redactedSummary = redactErrorForGithubIssue(getThreadErrorBannerMessage(input.error))
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 80);
  const title = redactedSummary
    ? `fix: ${diagnosisCode} - ${redactedSummary}`
    : `fix: ${diagnosisCode}`;
  const clipped =
    redactedFull.length > MAX_GITHUB_ISSUE_ERROR_CHARS
      ? `${redactedFull.slice(0, MAX_GITHUB_ISSUE_ERROR_CHARS)}\n…(truncated)`
      : redactedFull;
  const userAgent =
    typeof navigator === "object" && typeof navigator.userAgent === "string"
      ? navigator.userAgent
      : "unknown";
  const body = [
    "## Error",
    `- Diagnosis: \`${diagnosisCode}\``,
    `- Platform: \`${userAgent.slice(0, 160)}\``,
    "",
    "```text",
    clipped,
    "```",
  ].join("\n");
  const params = new URLSearchParams({ title, body });
  return `${GITHUB_ISSUES_NEW_URL}?${params.toString()}`;
}

export function copyAdminRequest() {
  void writeTextToClipboard(CHATGPT_WORKSPACE_ADMIN_REQUEST, {
    target: "admin request",
    unavailableMessage: msg("Clipboard API is unavailable while copying admin request."),
    failureMessage: msg("Failed to copy admin request to the clipboard."),
  }).then(
    () =>
      toastManager.add({
        type: "success",
        title: m(msg("Request copied")),
        description: m(msg("Send it to your workspace admin.")),
      }),
    () => toastManager.add({ type: "error", title: m(msg("Could not copy the request")) }),
  );
}

function threadErrorDiagnosisCode(
  errorClass: OrchestrationV2ProviderFailureClass | null | undefined,
  errorCode: string | null | undefined,
): string {
  return errorCode && errorCode.trim().length > 0 ? errorCode : (errorClass ?? "provider_error");
}

function threadErrorRecoveryAction(
  errorClass: OrchestrationV2ProviderFailureClass | null | undefined,
  errorCode: string | null | undefined,
): string {
  if (errorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE) return "copy_admin_request";
  if (errorCode === CHATGPT_USAGE_LIMIT_CODE) return "open_usage_details";
  switch (errorClass) {
    case "usage_limit":
      return "retry_after_reset";
    case "permission_error":
      return "check_provider_permissions";
    case "transport_error":
      return "retry_after_connection";
    case "validation_error":
      return "review_provider_request";
    case "provider_error":
      return "retry_provider_turn";
    default:
      return "copy_error_details";
  }
}

export function getThreadErrorBannerMessage(error: string): string {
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

export function getThreadErrorBannerKey(
  threadKey: string,
  error: string | null,
  source: string | null = null,
): string | null {
  return error === null ? null : `${threadKey}\u0000${source ?? ""}\u0000${error}`;
}

export function shouldShowThreadErrorBanner(
  threadKey: string,
  error: string | null,
  isDismissed: boolean,
): boolean {
  return getThreadErrorBannerKey(threadKey, error) !== null && !isDismissed;
}

const sessionDismissedThreadErrorBannerKeys = new Set<string>();

export function dismissThreadErrorBannerForSession(bannerKey: string | null): void {
  if (bannerKey !== null) {
    sessionDismissedThreadErrorBannerKeys.add(bannerKey);
  }
}

export function isThreadErrorBannerDismissedForSession(bannerKey: string | null): boolean {
  return bannerKey !== null && sessionDismissedThreadErrorBannerKeys.has(bannerKey);
}

export const ThreadErrorBanner = memo(function ThreadErrorBanner({
  error,
  onDismiss,
  errorClass,
  errorCode,
  purchaseUrl = null,
  keysUrl = null,
}: {
  error: string | null;
  errorClass?: OrchestrationV2ProviderFailureClass | null;
  errorCode?: string | null;
  /** Gateway purchase page for an HTTP 402 from a gateway instance. */
  purchaseUrl?: string | null;
  /** Gateway API key page for an HTTP 402 that only a higher key quota lifts. */
  keysUrl?: string | null;
  onDismiss?: () => void;
}) {
  const gt = useGT();
  const keyQuotaUrl =
    error !== null && keysUrl !== null && isGatewayKeyQuotaExceeded(error) ? keysUrl : null;
  const paymentUrl =
    keyQuotaUrl === null &&
    error !== null &&
    purchaseUrl !== null &&
    isGatewayPaymentRequired(error)
      ? purchaseUrl
      : null;
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- opens the gateway purchase page in the system browser once per HTTP 402 error
  useEffect(() => {
    if (!claimPurchaseNavigation(error, purchaseUrl) || purchaseUrl === null) return;
    void readLocalApi()
      ?.shell.openExternal(purchaseUrl)
      .catch(() => undefined);
  }, [error, purchaseUrl]);
  if (!error) return null;
  const workspaceLimit = errorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || errorCode === CHATGPT_USAGE_LIMIT_CODE;
  const variant =
    errorClass === "usage_limit" || chatGptLimit || paymentUrl !== null || keyQuotaUrl !== null
      ? "warning"
      : "error";
  const diagnosisCode = threadErrorDiagnosisCode(errorClass, errorCode);
  const recoveryAction =
    keyQuotaUrl !== null
      ? "open_key_quota"
      : paymentUrl !== null
        ? "open_purchase"
        : threadErrorRecoveryAction(errorClass, errorCode);
  const recoveryHint = chatGptLimit
    ? null
    : keyQuotaUrl !== null
      ? gt`This API key has used up its quota. Topping up does not lift it: raise the key's quota in the Berserk console, then retry the turn.`
      : paymentUrl !== null
        ? gt`Your balance is not enough for this request. Top up, then retry the turn.`
        : errorClass === "permission_error"
          ? gt`Check this provider's permissions on the environment, then retry.`
          : errorClass === "transport_error"
            ? gt`Check the connection, then retry from the composer.`
            : errorClass === "usage_limit"
              ? gt`Wait for the limit to reset, then retry the turn.`
              : gt`Review the error below, then retry from the composer.`;
  const githubIssueUrl = buildGithubErrorIssueUrl({ error, errorClass, errorCode });
  const copyError = () => {
    void writeTextToClipboard(error, {
      target: "error details",
      unavailableMessage: msg("Clipboard API is unavailable while copying error details."),
      failureMessage: msg("Failed to copy error details to the clipboard."),
    }).then(
      () =>
        toastManager.add({
          type: "success",
          title: m(msg("Error details copied")),
        }),
      () => toastManager.add({ type: "error", title: m(msg("Could not copy error details")) }),
    );
  };
  return (
    <div className="pointer-events-auto mx-auto w-fit max-w-[min(48rem,calc(100%-2rem))] pt-3">
      <Alert
        variant={variant}
        surface="glass"
        controlAlignment="first-line"
        data-variant={variant}
        data-diagnosis-code={diagnosisCode}
        data-recovery-action={recoveryAction}
      >
        {chatGptLimit ? (
          <OpenAI className="size-4 text-foreground!" aria-hidden="true" />
        ) : (
          <CircleAlertIcon />
        )}
        <AlertDescription>
          {chatGptLimit ? (
            <div className="space-y-1">
              <p className="font-medium">
                <T>ChatGPT usage limit reached</T>
              </p>
              {workspaceLimit ? (
                <p>
                  {gt`You've reached your workspace's limit for using your ChatGPT plan in other apps. Copy a request to ask your workspace admin for increased usage limits.`}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              <ExpandableText text={error} collapsedText={getThreadErrorBannerMessage(error)} />
              {recoveryHint ? (
                <p className="text-xs text-muted-foreground">{recoveryHint}</p>
              ) : null}
            </div>
          )}
        </AlertDescription>
        <AlertAction>
          {workspaceLimit ? (
            <Button variant="default" size="sm" onClick={copyAdminRequest}>
              <T>Copy request for admin</T>
            </Button>
          ) : chatGptLimit ? (
            <ChatGptUsageButton variant="default" size="sm" />
          ) : keyQuotaUrl !== null ? (
            <Button
              variant="default"
              size="sm"
              render={<a href={keyQuotaUrl} target="_blank" rel="noopener noreferrer" />}
            >
              <T>Open API keys</T>
              <ExternalLinkIcon />
            </Button>
          ) : paymentUrl !== null ? (
            <Button
              variant="default"
              size="sm"
              render={<a href={paymentUrl} target="_blank" rel="noopener noreferrer" />}
            >
              <T>Top up</T>
              <ExternalLinkIcon />
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={copyError}>
              <T>Copy error details</T>
            </Button>
          )}
          {!workspaceLimit && !chatGptLimit ? (
            <Button
              variant="outline"
              size="sm"
              render={<a href={githubIssueUrl} target="_blank" rel="noopener noreferrer" />}
            >
              <T>Report on GitHub</T>
              <ExternalLinkIcon />
            </Button>
          ) : null}
          {onDismiss ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Dismiss error`}
              onClick={onDismiss}
            >
              <XIcon />
            </Button>
          ) : null}
        </AlertAction>
      </Alert>
    </div>
  );
});
