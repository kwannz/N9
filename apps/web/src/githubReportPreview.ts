// 职责：错误报告发往公开仓库前的“先预览后确认”编排与一个单活确认队列。
// 边界：预览展示的 title/body 来自服务端成品，确认后上传的也是同一份；无宿主挂载则 fail-closed 不自动发。
// 不变量：队列单活；看到的即发出的（内容由服务端 previewId 绑定，客户端不回传正文）。
import {
  confirmGithubIssueUpload,
  previewGithubIssueViaServer,
  type GithubDiagnosticsIssueInput,
  type GithubIssueUploadResponse,
} from "./components/githubIssueReport";

export type GithubReportPreview = { readonly title: string; readonly body: string };

export type GithubReportPreviewState =
  | { readonly status: "idle" }
  | (GithubReportPreview & { readonly status: "confirming" | "closing" });

const idleState: GithubReportPreviewState = { status: "idle" };

function createQueue() {
  let state: GithubReportPreviewState = idleState;
  let pending: (GithubReportPreview & { readonly resolve: (confirmed: boolean) => void }) | null =
    null;
  const listeners = new Set<() => void>();

  const publish = (next: GithubReportPreviewState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) {
          pending?.resolve(false);
          pending = null;
          state = idleState;
        }
      };
    },
    /** Undefined when no host is mounted, so the caller can fail closed instead of sending blind. */
    request(preview: GithubReportPreview): Promise<boolean> | undefined {
      if (listeners.size === 0 || state.status !== "idle") return undefined;
      return new Promise<boolean>((resolve) => {
        pending = { ...preview, resolve };
        publish({ status: "confirming", title: preview.title, body: preview.body });
      });
    },
    // A late click or animation callback must not answer a question that already closed.
    respond(shown: GithubReportPreviewState, confirmed: boolean) {
      if (state !== shown || state.status !== "confirming") return;
      pending?.resolve(confirmed);
      pending = null;
      publish({ ...state, status: "closing" });
    },
    completeClose(shown: GithubReportPreviewState) {
      if (state === shown && state.status === "closing") publish(idleState);
    },
  };
}

export const githubReportPreviewQueue = createQueue();

/** Shows the server-composed report and resolves true to send. Undefined when no host is mounted. */
const requestGithubReportConfirm = (preview: GithubReportPreview): Promise<boolean> | undefined =>
  githubReportPreviewQueue.request(preview);

/** Injectable seams so the orchestration can be tested with plain fakes and no mocks. */
export interface ReportGithubIssueDeps {
  readonly preview?: typeof previewGithubIssueViaServer;
  readonly confirmUpload?: typeof confirmGithubIssueUpload;
  readonly requestConfirm?: (preview: GithubReportPreview) => Promise<boolean> | undefined;
}

/**
 * Previews the server-composed report, shows it for confirmation, and uploads only on confirm.
 * What the dialog shows is exactly what the server sends, because the confirm carries only the
 * preview id and the server uploads the stored body.
 */
export async function reportGithubIssueWithPreview(
  input: GithubDiagnosticsIssueInput = {},
  deps: ReportGithubIssueDeps = {},
): Promise<GithubIssueUploadResponse> {
  const runPreview = deps.preview ?? previewGithubIssueViaServer;
  const runConfirmUpload = deps.confirmUpload ?? confirmGithubIssueUpload;
  const askConfirm = deps.requestConfirm ?? requestGithubReportConfirm;
  const preview = await runPreview(input);
  if (preview.kind === "unsupported") {
    return {
      uploaded: false,
      reason: "unsupported",
      fallbackUrl: preview.fallbackUrl,
      collectedServerFailures: 0,
    };
  }
  if (preview.kind === "error") {
    return {
      uploaded: false,
      reason: preview.reason,
      fallbackUrl: preview.fallbackUrl,
      collectedServerFailures: 0,
    };
  }
  const confirmed = await askConfirm({ title: preview.title, body: preview.body });
  if (confirmed === undefined) {
    // No preview host: do not auto-send. Degrade to the prefilled form the caller opens.
    return {
      uploaded: false,
      reason: "unsupported",
      fallbackUrl: preview.fallbackUrl,
      collectedServerFailures: preview.collectedServerFailures,
    };
  }
  if (!confirmed) {
    return {
      uploaded: false,
      reason: "cancelled",
      fallbackUrl: preview.fallbackUrl,
      collectedServerFailures: 0,
    };
  }
  return runConfirmUpload(preview.previewId, preview.fallbackUrl);
}
