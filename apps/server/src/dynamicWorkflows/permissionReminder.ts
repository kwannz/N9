// 职责：把动态 workflow 的发起许可写成交给模型的每轮 appContext 文本（含规模建议与 Ultracode 常设说明）。
// 边界：纯文本生成；许可来源与消息来源过滤由 permission.ts / permissionSource.ts 判定。
// 不变量：文本只陈述许可与建议，不承诺绕过运行前审批；相同来源与规模生成逐字节相同的文本。

import type { DynamicWorkflowScaleSuggestion } from "@n9tools/contracts";

import type { WorkflowPermissionSource } from "./permission.ts";

/** 3.7 规模建议：small 少于 5 个代理，medium 约 10 个，large 约 50 个，unrestricted 不设建议。 */
export const DYNAMIC_WORKFLOW_SCALE_AGENTS: Readonly<
  Record<Exclude<DynamicWorkflowScaleSuggestion, "unrestricted">, number>
> = {
  small: 5,
  medium: 10,
  large: 50,
};

export const DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY = "dynamic_workflow_permission";

/** Ultracode 选中但 Workflows 关闭时的每轮降级提示；与人工资格共用同一份 appContext。 */
export const ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY = "ultracode_workflows_off";

const scaleLine = (scale: DynamicWorkflowScaleSuggestion): string => {
  switch (scale) {
    case "small":
      return "Scale suggestion: small - keep runs to fewer than 5 agents unless the work clearly needs more.";
    case "medium":
      return "Scale suggestion: medium - aim for about 10 agents unless the work clearly needs more or fewer.";
    case "large":
      return "Scale suggestion: large - aim for about 50 agents unless the work clearly needs more or fewer.";
    case "unrestricted":
      return "Scale suggestion: unrestricted - size each run to the work; there is no agent-count suggestion.";
  }
};

/**
 * 模型可见文本。关键词许可只覆盖当前任务；Ultracode 是常设许可，并明确要求对实质任务
 * 主动规划 workflow、对闲聊与琐碎改动不发起。审批卡仍由运行模式决定。
 */
export function workflowPermissionReminder(input: {
  readonly source: WorkflowPermissionSource;
  readonly scale: DynamicWorkflowScaleSuggestion;
}): string {
  const lines = [
    "The person allowed dynamic workflows for this task. You may call t4_dynamic_workflow for it without asking permission first; the run's approval card still follows the thread's runtime mode.",
    scaleLine(input.scale),
  ];
  if (input.source === "ultracode") {
    lines.push(
      "Ultracode is on for this thread, so this permission is standing. Plan a dynamic workflow for substantive tasks without asking again; skip it for conversation and trivial edits.",
    );
  }
  return lines.join("\n");
}
