// 职责：验证超大文件默认展示静态轻量提示，并可通过按需展开入口离开轻量态。
// 边界：只渲染 LargeFilePreview / FileSurfaceOversizedNotice 与公开 props，不启动真实 Worker。
// 不变量：未展开前不挂载查看器；展开入口暴露 aria-expanded。
import { EnvironmentId, ThreadId } from "@t4tools/contracts";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { FileSurfaceOversizedNotice } from "./fileSurfaceChrome";
import { LARGE_TEXT_MAX_BYTES } from "./largeTextProtocol";
import LargeFilePreview from "./LargeFilePreview";

const threadRef = { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread") };

function preview(sizeBytes: number, isLocalFile = false) {
  return (
    <LargeFilePreview
      src="/api/file"
      isLocalFile={isLocalFile}
      name="huge.log"
      preview=""
      sizeBytes={sizeBytes}
      delimiter={null}
      markdownCwd={null}
      threadRef={threadRef}
      workspaceMutationId={null}
      copyContents={{ current: null }}
      onRetry={() => {}}
      revealLine={null}
      revealRequestId={0}
      wordWrap
    />
  );
}

function NoticeHarness() {
  const [expanded, setExpanded] = useState(false);
  return (
    <FileSurfaceOversizedNotice
      title="Oversized file"
      description="Load it on demand."
      expanded={expanded}
      onToggle={() => setExpanded((value) => !value)}
      expandLabel="Load preview"
      collapseLabel="Hide preview"
    />
  );
}

describe("LargeFilePreview oversized lightweight state", () => {
  it("gates remote files past the worker limit behind a static notice and expands on demand", async () => {
    await using screen = await render(preview(LARGE_TEXT_MAX_BYTES + 1));
    const notice = screen.container.querySelector("[data-file-surface-oversized]");
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain("This file is too large for an automatic preview.");
    const expand = screen.getByRole("button", { name: "Load preview" });
    await expect.element(expand).toHaveAttribute("aria-expanded", "false");
    await expand.click();
    expect(screen.container.querySelector("[data-file-surface-oversized]")).toBeNull();
  });

  it("toggles the lightweight notice entry with aria-expanded", async () => {
    await using screen = await render(<NoticeHarness />, { router: false });
    const toggle = screen.getByRole("button", { name: "Load preview" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    const collapse = screen.getByRole("button", { name: "Hide preview" });
    await expect.element(collapse).toHaveAttribute("aria-expanded", "true");
  });
});
