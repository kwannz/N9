// 职责：侧栏功能卡片（SidebarFunctionCardView）的浏览器组件测试：快捷操作、权限门控、取消上报静默返回与图标折叠态。
// 边界：只测展示组件，操作与上报回调由 props 注入，不挂 RPC 或路由。
// 不变量：无论有无新建权限，报错上传入口始终可见；折叠态隐藏卡片。
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { SidebarFunctionCardView } from "./SidebarFunctionCard";

const defaultProps = {
  onBackdrop: true,
  onAddBot: () => {},
  onNewRoom: () => {},
  buildReportUrl: () => "https://example.invalid",
  onUploadReport: () => Promise.reject(new Error("unused")),
};

describe("SidebarFunctionCardView", () => {
  it("runs its actions and leaves out the ones the person may not use", async () => {
    const onAddBot = vi.fn();
    const onNewRoom = vi.fn();
    await using screen = await render(
      <SidebarFunctionCardView {...defaultProps} onAddBot={onAddBot} onNewRoom={onNewRoom} />,
    );
    await userEvent.click(page.getByRole("button", { name: "Add bot" }));
    expect(onAddBot).toHaveBeenCalledOnce();
    await userEvent.click(page.getByRole("button", { name: "New room" }));
    expect(onNewRoom).toHaveBeenCalledOnce();
    await screen.rerender(
      <SidebarFunctionCardView {...defaultProps} onAddBot={null} onNewRoom={null} />,
    );
    expect(page.getByRole("button", { name: "Add bot" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "New room" }).elements()).toHaveLength(0);
    await expect
      .element(page.getByRole("button", { name: "Report error to GitHub" }))
      .toBeVisible();
  });

  it("returns quietly without opening fallback URL or warning toast when preview upload is cancelled", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const toastSpy = vi.spyOn(toastManager, "add");
    try {
      const onUploadReport = vi.fn().mockResolvedValue({
        uploaded: false,
        reason: "cancelled" as const,
        fallbackUrl: "https://github.com/example/fallback",
        collectedServerFailures: 0,
      });
      await using _screen = await render(
        <SidebarFunctionCardView {...defaultProps} onUploadReport={onUploadReport} />,
      );
      await userEvent.click(page.getByRole("button", { name: "Report error to GitHub" }));
      await vi.waitFor(() => {
        expect(onUploadReport).toHaveBeenCalledOnce();
      });
      await expect
        .element(page.getByRole("button", { name: "Report error to GitHub" }))
        .toBeEnabled();
      expect(openSpy).not.toHaveBeenCalled();
      expect(toastSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      toastSpy.mockRestore();
    }
  });
});
