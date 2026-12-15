// 职责：验证限额恢复横幅按 diagnosis code 暴露恢复动作并提供可执行的定时恢复操作。
// 边界：只渲染 useUsageLimitRecoveryBannerItem 与 ComposerBannerStack，不执行真实恢复 RPC。
// 不变量：折叠/恢复状态使用结构化 code；按钮始终反映当前可执行动作。
import { useUsageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";
import { ComposerBannerStack } from "./ComposerBannerStack";
import type { RunId } from "@n9tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

function Harness({
  errorCode,
  resetAt,
  onChange,
}: {
  readonly errorCode: string | null;
  readonly resetAt: string | null;
  readonly onChange: (recovery: {
    readonly runId: RunId;
    readonly resetAt: string;
    readonly autoResume?: boolean | undefined;
    readonly snooze?: boolean | undefined;
  }) => Promise<void>;
}) {
  const item = useUsageLimitRecoveryBannerItem({
    runId: "run" as RunId,
    errorCode,
    resetAt,
    stoppedAt: "2026-01-01T00:00:00.000Z",
    settled: false,
    requestPending: false,
    snoozedUntil: null,
    recovery: null,
    timestampFormat: "locale",
    onChange,
  });
  return <ComposerBannerStack items={item ? [item] : []} />;
}

describe("UsageLimitRecoveryBanner", () => {
  it("exposes the workspace limit code and copies a recovery action", async () => {
    const onChange = vi.fn(async () => {});
    await using screen = await render(
      <Harness
        errorCode="subscription_sharing_workplace_individual_usage_limit_exceeded"
        resetAt="2099-01-01T00:00:00.000Z"
        onChange={onChange}
      />,
      { router: false },
    );
    const marker = screen.container.querySelector<HTMLElement>("[data-diagnosis-code]");
    expect(marker?.getAttribute("data-diagnosis-code")).toBe("workspace_usage_limit");
    expect(marker?.getAttribute("data-recovery-action")).toBe("copy_admin_request");
    expect(screen.getByRole("button", { name: "Copy request for admin" })).toBeVisible();
  });

  it("schedules recovery with the current action code and calls onChange", async () => {
    const onChange = vi.fn(async () => {});
    await using screen = await render(
      <Harness errorCode="usage_limit" resetAt="2099-01-01T00:00:00.000Z" onChange={onChange} />,
      { router: false },
    );
    const marker = screen.container.querySelector<HTMLElement>("[data-diagnosis-code]");
    expect(marker?.getAttribute("data-diagnosis-code")).toBe("usage_limit");
    expect(marker?.getAttribute("data-recovery-action")).toBe("schedule_auto_resume");
    const snooze = screen.getByRole("button", { name: "Snooze until reset" });
    await snooze.click();
    expect(onChange).toHaveBeenCalledWith({
      runId: "run",
      resetAt: "2099-01-01T00:00:00.000Z",
      snooze: true,
    });
  });
});
