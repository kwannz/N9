// 职责：验证“先预览后确认”编排与单活队列——未明确确认不上传，且确认用服务端 previewId、展示即服务端成品。
// 边界：用注入的假 preview/confirm/requestConfirm，零 mock；不发真实请求。
// 不变量：取消/无宿主一律不上传；确认时按 previewId 上传；弹窗收到的 title/body 等于服务端返回。
import { describe, expect, it } from "vite-plus/test";

import type {
  GithubIssuePreviewResult,
  GithubIssueUploadResponse,
} from "./components/githubIssueReport";
import {
  githubReportPreviewQueue,
  reportGithubIssueWithPreview,
  type GithubReportPreview,
  type ReportGithubIssueDeps,
} from "./githubReportPreview";

const previewOk: GithubIssuePreviewResult = {
  kind: "preview",
  previewId: "preview-123",
  title: "bug: provider_error",
  body: "## Summary\nAuto-collected report.\n",
  fallbackUrl: "https://github.com/kwannz/N9/issues/new?title=x",
  collectedServerFailures: 0,
};

const uploaded: GithubIssueUploadResponse = {
  uploaded: true,
  issueUrl: "https://github.com/kwannz/N9/issues/9",
  fallbackUrl: previewOk.fallbackUrl,
  collectedServerFailures: 0,
};

/** Records the confirm-upload calls so a test can assert what (if anything) was sent. */
function recordingDeps(
  preview: GithubIssuePreviewResult,
  requestConfirm: NonNullable<ReportGithubIssueDeps["requestConfirm"]>,
) {
  const uploads: Array<readonly [string, string]> = [];
  const deps: ReportGithubIssueDeps = {
    preview: async () => preview,
    confirmUpload: async (previewId, fallbackUrl) => {
      uploads.push([previewId, fallbackUrl]);
      return uploaded;
    },
    requestConfirm,
  };
  return { deps, uploads };
}

describe("reportGithubIssueWithPreview", () => {
  it("fails closed to the prefilled form when the server cannot preview", async () => {
    const { deps, uploads } = recordingDeps({ kind: "unsupported", fallbackUrl: "fb" }, () => {
      throw new Error("must not ask for confirmation");
    });
    const result = await reportGithubIssueWithPreview({ source: "sidebar-bot-card" }, deps);
    expect(result).toMatchObject({ uploaded: false, reason: "unsupported" });
    expect(uploads).toEqual([]);
  });

  it("never uploads when no host answers the preview", async () => {
    const { deps, uploads } = recordingDeps(previewOk, () => undefined);
    const result = await reportGithubIssueWithPreview({ source: "sidebar-bot-card" }, deps);
    expect(result).toMatchObject({ uploaded: false, reason: "unsupported" });
    expect(uploads).toEqual([]);
  });

  it("shows the exact server body and does not upload on cancel", async () => {
    const shown: GithubReportPreview[] = [];
    const { deps, uploads } = recordingDeps(previewOk, async (preview) => {
      shown.push(preview);
      return false;
    });
    const result = await reportGithubIssueWithPreview({ source: "sidebar-bot-card" }, deps);
    expect(shown).toEqual([{ title: previewOk.title, body: previewOk.body }]);
    expect(result).toMatchObject({ uploaded: false, reason: "cancelled" });
    expect(uploads).toEqual([]);
  });

  it("uploads by preview id only after confirmation", async () => {
    const shown: GithubReportPreview[] = [];
    const { deps, uploads } = recordingDeps(previewOk, async (preview) => {
      shown.push(preview);
      return true;
    });
    const result = await reportGithubIssueWithPreview({ source: "sidebar-bot-card" }, deps);
    expect(shown).toEqual([{ title: previewOk.title, body: previewOk.body }]);
    expect(uploads).toEqual([[previewOk.previewId, previewOk.fallbackUrl]]);
    expect(result).toMatchObject({ uploaded: true });
  });
});

describe("githubReportPreviewQueue", () => {
  it("returns undefined with no host, and carries the preview verbatim to the host", async () => {
    expect(githubReportPreviewQueue.request({ title: "t", body: "b" })).toBeUndefined();

    let shown: GithubReportPreview | null = null;
    const unsubscribe = githubReportPreviewQueue.subscribe(() => {
      const state = githubReportPreviewQueue.read();
      if (state.status === "confirming") {
        shown = { title: state.title, body: state.body };
        githubReportPreviewQueue.respond(state, true);
        githubReportPreviewQueue.completeClose(githubReportPreviewQueue.read());
      }
    });
    const confirmed = await githubReportPreviewQueue.request({ title: "T!", body: "B\nbody" });
    unsubscribe();
    expect(shown).toEqual({ title: "T!", body: "B\nbody" });
    expect(confirmed).toBe(true);
    expect(githubReportPreviewQueue.read().status).toBe("idle");
  });
});
