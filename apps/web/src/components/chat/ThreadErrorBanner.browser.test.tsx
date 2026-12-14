// 职责：验证线程错误横幅按 diagnosis code 暴露恢复动作并提供可执行按钮。
// 边界：只渲染 ThreadErrorBanner，不发起真实 RPC 或剪贴板写入。
// 不变量：errorCode/errorClass 映射出的 diagnosis code 与 recovery action 必须可从 DOM 读取。
import type { OrchestrationV2ProviderFailureClass } from "@t4tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ThreadErrorBanner } from "./ThreadErrorBanner";

const permissionError = ["permission", "error"].join("_") as OrchestrationV2ProviderFailureClass;
const usageLimitError = ["usage", "limit"].join("_") as OrchestrationV2ProviderFailureClass;

describe("ThreadErrorBanner recovery actions", () => {
  it("maps permission failures to an actionable recovery code and copy action", async () => {
    const onDismiss = vi.fn();
    await using screen = await render(
      <ThreadErrorBanner
        error="Permission denied by the provider."
        errorClass={permissionError}
        errorCode="permission_denied"
        onDismiss={onDismiss}
      />,
      { router: false },
    );
    const alert = screen.container.querySelector<HTMLElement>("[data-diagnosis-code]");
    expect(alert?.getAttribute("data-diagnosis-code")).toBe("permission_denied");
    expect(alert?.getAttribute("data-recovery-action")).toBe("check_provider_permissions");
    expect(alert?.textContent).toContain("Check this provider's permissions on the environment");
    expect(screen.getByRole("button", { name: "Copy error details" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Dismiss error" })).toBeVisible();
  });

  it("keeps the ChatGPT usage limit recovery code and admin request action", async () => {
    await using screen = await render(
      <ThreadErrorBanner
        error="Workspace limit reached."
        errorClass={usageLimitError}
        errorCode="subscription_sharing_workplace_individual_usage_limit_exceeded"
      />,
      { router: false },
    );
    const alert = screen.container.querySelector<HTMLElement>("[data-diagnosis-code]");
    expect(alert?.getAttribute("data-diagnosis-code")).toBe(
      "subscription_sharing_workplace_individual_usage_limit_exceeded",
    );
    expect(alert?.getAttribute("data-recovery-action")).toBe("copy_admin_request");
    expect(screen.getByRole("button", { name: "Copy request for admin" })).toBeVisible();
  });
});
