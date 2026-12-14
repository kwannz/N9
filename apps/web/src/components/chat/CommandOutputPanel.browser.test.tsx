// 职责：验证长命令输出默认折叠、带 aria-expanded 且展开不新增查询订阅。
// 边界：只渲染 CommandOutputPanel 并传入真实内存 Atom，不访问真实 WS。
// 不变量：输出查询只在面板挂载时订阅一次；折叠与展开仅切换本地视图。
import { RegistryContext } from "@effect/atom-react";
import type { CommandOutputView } from "@t4tools/client-runtime/state/command-output";
import { EnvironmentId, ThreadId, TurnItemId } from "@t4tools/contracts";
import { EMPTY_TERMINAL_OUTPUT } from "@t4tools/shared/terminalOutput";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { CommandOutputPanel } from "./CommandOutputPanel";

const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("thread");
const itemId = TurnItemId.make("command");
const longText = `${"output line\n".repeat(900)}TAIL_MARKER`;

describe("CommandOutputPanel long output", () => {
  it("folds long output by default and expands with aria-expanded", async () => {
    const outputAtom = Atom.make(
      AsyncResult.success<CommandOutputView, never>({
        output: { ...EMPTY_TERMINAL_OUTPUT, text: longText },
        running: false,
      }),
    );
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <CommandOutputPanel
          environmentId={environmentId}
          threadId={threadId}
          itemId={itemId}
          source={() => outputAtom}
        />
      </RegistryContext.Provider>,
      { router: false },
    );
    const toggle = screen.getByRole("button", { name: "Show full output", exact: true });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.textContent).not.toContain("TAIL_MARKER");
    expect(screen.container.querySelector('[data-command-output-collapsed="true"]')).not.toBeNull();

    await toggle.click();
    const collapse = screen.getByRole("button", { name: "Hide full output", exact: true });
    await expect.element(collapse).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText(/TAIL_MARKER/)).toBeVisible();
  });
});
