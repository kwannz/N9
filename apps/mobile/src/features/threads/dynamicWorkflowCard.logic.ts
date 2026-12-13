/**
 * 职责：workflow 审批卡与 interrogate 摘要的纯判定：何时等审批、阶段折叠、按钮门控与摘要文案。
 * 边界：不读 atom、不发 RPC、不碰 react-native；组件只负责订阅与渲染，判定都收在这里。
 * 核心不变量：Always 只随 canRemember 出现；可点必须同时具备展示性与权限；折叠不丢阶段。
 */
import type { RuntimeSubagentStatus } from "@t4tools/client-runtime/state/subagentRuntime";
import type {
  DynamicWorkflowApproval,
  DynamicWorkflowApprovalPhase,
  OrchestrationV2Subagent,
  WorkflowInterrogateSummary,
} from "@t4tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

/** 审批卡默认列出的阶段数；超过它就先折叠，展开才列全。 */
export const APPROVAL_PHASE_LIMIT = 3;

export interface ApprovalPhaseWindow {
  readonly visible: ReadonlyArray<DynamicWorkflowApprovalPhase>;
  readonly hiddenCount: number;
}

/**
 * 协调者仍在等这次运行被批准。卡片只在此时订阅运行详情，其余卡片不发 `dynamicWorkflow.get`。
 */
export function isAwaitingWorkflowApproval(
  subagent: {
    readonly origin: OrchestrationV2Subagent["origin"];
    readonly status: OrchestrationV2Subagent["status"];
    readonly progress?: string | undefined;
  },
  group: {
    readonly workflow: {
      readonly paused?: boolean | undefined;
      readonly runHandles: { readonly runId?: string | undefined } | null;
    };
  },
): boolean {
  return (
    subagent.origin === "app_owned" &&
    subagent.status === "waiting" &&
    group.workflow.paused !== true &&
    subagent.progress === "awaiting approval" &&
    group.workflow.runHandles?.runId !== undefined
  );
}

/**
 * 这次 Stop 走 3.5s 暂停撤回条，还是直接停。只有应用侧、还在跑的运行才值得先暂停：
 * 等审批/等输入时暂停会覆盖协调者自己的等待，已手动暂停的运行再撤就是误恢复。
 */
export function shouldUseWorkflowStopUndo(input: {
  readonly origin: "provider_native" | "app_owned";
  readonly runId: string | null | undefined;
  readonly status: RuntimeSubagentStatus;
  readonly paused?: boolean | undefined;
}): boolean {
  return (
    input.origin === "app_owned" &&
    input.runId != null &&
    input.runId.length > 0 &&
    input.status === "running" &&
    input.paused !== true
  );
}

/** 折叠窗口：默认只列前 `limit` 个阶段，展开或本来就不多时全列。 */
export function splitApprovalPhases(
  phases: ReadonlyArray<DynamicWorkflowApprovalPhase>,
  expanded: boolean,
  limit: number = APPROVAL_PHASE_LIMIT,
): ApprovalPhaseWindow {
  const shown = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : APPROVAL_PHASE_LIMIT;
  if (expanded || phases.length <= shown) return { visible: phases, hiddenCount: 0 };
  return { visible: phases.slice(0, shown), hiddenCount: phases.length - shown };
}

export interface WorkflowApprovalPermissions {
  readonly approve: boolean;
  readonly deny: boolean;
}

export interface WorkflowApprovalButtons {
  readonly showOnce: boolean;
  readonly showAlways: boolean;
  readonly showDeny: boolean;
  readonly canOnce: boolean;
  readonly canAlways: boolean;
  readonly canDeny: boolean;
}

/**
 * Once/Deny 恒在；Always 只有脚本记下了许可位置（按名称或脚本路径启动）才给。权限只关可点性。
 */
export function approvalButtonsFor(
  approval: Pick<DynamicWorkflowApproval, "canRemember">,
  permissions: WorkflowApprovalPermissions,
): WorkflowApprovalButtons {
  const remember = approval.canRemember === true;
  return {
    showOnce: true,
    showAlways: remember,
    showDeny: true,
    canOnce: permissions.approve,
    canAlways: remember && permissions.approve,
    canDeny: permissions.deny,
  };
}

function count(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** 去重后的厂商数：空白与大小写变体都算同一家，厂商名才算数而不是席位。 */
export function interrogateVendorCount(seats: ReadonlyArray<{ readonly vendor: string }>): number {
  const vendors = new Set<string>();
  for (const seat of seats) {
    const vendor = seat.vendor.trim().toLowerCase();
    if (vendor.length > 0) vendors.add(vendor);
  }
  return vendors.size;
}

export function formatInterrogateSummary(
  summary: Pick<WorkflowInterrogateSummary, "seats" | "survived" | "dropped">,
  resolve: MessageResolver = m,
): string {
  return resolve(
    msg`${{ seats: count(summary.seats.length) }} seats · ${{ vendors: interrogateVendorCount(summary.seats) }} vendors · ${{ survived: count(summary.survived) }} survived · ${{ dropped: count(summary.dropped) }} dropped`,
  );
}
