// 职责：守护交给模型的许可文本：三种规模映射、unrestricted 无建议、Ultracode 常设说明只在 Ultracode 来源出现。
// 边界：纯文本断言；不经过 appContext 交付链路（由 RunExecutionService 合并）。
// 不变量：关键词来源绝不声称常设；任何来源都保留运行前审批仍然生效的说明。

import { describe, expect, it } from "vite-plus/test";

import {
  DYNAMIC_WORKFLOW_SCALE_AGENTS,
  ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY,
  workflowPermissionReminder,
} from "./permissionReminder.ts";

describe("workflow permission reminder", () => {
  it("keeps the Ultracode workflows-off notice under its own appContext key", () => {
    expect(ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY).toBe("ultracode_workflows_off");
  });
  it("maps small, medium and large to fewer than 5, about 10, and about 50 agents", () => {
    expect(DYNAMIC_WORKFLOW_SCALE_AGENTS).toEqual({ small: 5, medium: 10, large: 50 });
    expect(workflowPermissionReminder({ source: "keyword", scale: "small" })).toContain(
      "fewer than 5 agents",
    );
    expect(workflowPermissionReminder({ source: "keyword", scale: "medium" })).toContain(
      "about 10 agents",
    );
    expect(workflowPermissionReminder({ source: "keyword", scale: "large" })).toContain(
      "about 50 agents",
    );
  });

  it("gives no agent-count suggestion for unrestricted", () => {
    const text = workflowPermissionReminder({ source: "keyword", scale: "unrestricted" });
    expect(text).toContain("no agent-count suggestion");
    expect(text).not.toMatch(/about \d+ agents/u);
  });

  it("states the task permission and that the approval card still applies", () => {
    const text = workflowPermissionReminder({ source: "keyword", scale: "medium" });
    expect(text).toContain("The person allowed dynamic workflows for this task.");
    expect(text).toContain("approval card still follows the thread's runtime mode");
  });

  it("calls Ultracode standing, and only for the Ultracode source", () => {
    const ultracode = workflowPermissionReminder({ source: "ultracode", scale: "medium" });
    expect(ultracode).toContain("standing");
    expect(ultracode).toContain("without asking again");
    expect(ultracode).toContain("skip it for conversation and trivial edits");
    expect(workflowPermissionReminder({ source: "keyword", scale: "medium" })).not.toContain(
      "standing",
    );
  });
});
