// 职责：守卫回合结束门禁状态行的标题解析，普通命令行与其他项不得被误判为门禁。
// 边界：纯函数测试，不渲染组件、不依赖服务端；标题字面量与 TurnEndGateStatusRow.tsx 的匹配规则一致。
// 核心不变量：只有服务端门禁标题前缀与尝试格式都被识别时才返回状态。

import type { OrchestrationV2TurnItem } from "@t4tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { turnEndGateStatus } from "./TurnEndGateStatusRow";

const commandItem = (
  overrides: Partial<{
    title: string | null;
    status: "running" | "completed" | "failed" | "cancelled";
    exitCode: number;
  }> = {},
): OrchestrationV2TurnItem =>
  ({
    type: "command_execution",
    title: null,
    status: "running",
    input: "pnpm test",
    ...overrides,
  }) as unknown as OrchestrationV2TurnItem;

describe("turnEndGateStatus", () => {
  it("ignores ordinary command rows", () => {
    expect(turnEndGateStatus(commandItem({ title: "Ran command" }))).toBeNull();
    expect(turnEndGateStatus(commandItem({ title: "Acceptance gatekeeper" }))).toBeNull();
    expect(
      turnEndGateStatus(commandItem({ title: "Acceptance gate · attempt many of 4" })),
    ).toBeNull();
    expect(turnEndGateStatus(commandItem())).toBeNull();
  });

  it("reads a running attempt", () => {
    expect(
      turnEndGateStatus(
        commandItem({ title: "Acceptance gate · attempt 2 of 4", status: "running" }),
      ),
    ).toEqual({ kind: "running", attempt: 2, budget: 4 });
  });

  it("keeps the attempt number on a result", () => {
    expect(
      turnEndGateStatus(
        commandItem({
          title: "Acceptance gate failed · attempt 3 of 4",
          status: "failed",
          exitCode: 1,
        }),
      ),
    ).toEqual({ kind: "failed", attempt: 3, budget: 4 });
    expect(
      turnEndGateStatus(
        commandItem({ title: "Acceptance gate passed · attempt 2 of 4", status: "completed" }),
      ),
    ).toEqual({ kind: "passed", attempt: 2, budget: 4 });
  });

  it("reads a skipped gate", () => {
    expect(
      turnEndGateStatus(commandItem({ title: "Acceptance gate skipped", status: "cancelled" })),
    ).toEqual({ kind: "skipped", attempt: null, budget: null });
  });

  it("a running title whose row failed reads as failed", () => {
    expect(
      turnEndGateStatus(
        commandItem({ title: "Acceptance gate · attempt 4 of 4", status: "failed" }),
      ),
    ).toEqual({ kind: "failed", attempt: 4, budget: 4 });
  });
});
