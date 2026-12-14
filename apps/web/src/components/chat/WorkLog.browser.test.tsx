// 职责：验证 WorkLogRow 折叠态暴露 aria-expanded 且不挂载明细子树。
// 边界：只渲染 WorkLogRow 与探针子组件，不涉及真实时间线或查询。
// 不变量：toggle 存在且 aria-expanded=false 时 children 必须零渲染、零副作用。
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { WorkLogRow } from "./WorkLog";

function DetailProbe({ probe }: { readonly probe: () => void }) {
  probe();
  return <div>Folded details</div>;
}

describe("WorkLogRow disclosure", () => {
  it("keeps collapsed children unmounted and exposes aria-expanded", async () => {
    const probe = vi.fn();
    const toggle = {
      role: "button" as const,
      tabIndex: 0 as const,
      "aria-expanded": false,
      onClick: () => {},
    };
    await using screen = await render(
      <WorkLogRow icon={null} label="Command" toggle={toggle}>
        <DetailProbe probe={probe} />
      </WorkLogRow>,
      { router: false },
    );
    const row = screen.getByRole("button", { name: "Command" });
    await expect.element(row).toHaveAttribute("aria-expanded", "false");
    expect(probe).not.toHaveBeenCalled();
    expect(screen.container.textContent).not.toContain("Folded details");

    await screen.rerender(
      <WorkLogRow icon={null} label="Command" toggle={{ ...toggle, "aria-expanded": true }}>
        <DetailProbe probe={probe} />
      </WorkLogRow>,
    );
    await expect.element(row).toHaveAttribute("aria-expanded", "true");
    expect(probe).toHaveBeenCalledOnce();
    expect(screen.container.textContent).toContain("Folded details");
  });
});
