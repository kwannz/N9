// 职责：动态 workflow 审批卡与运行控制的纯逻辑：阶段渐进披露、预算徽章，以及内置运行不可保存为命令的判定。
// 边界：只处理契约值与数字；不发请求、不读时钟、不依赖 React。
// 不变量：内置命令（deep-research）永远不可保存；阶段折叠只在超过阈值时发生，并且顺序不变。
import type { DynamicWorkflowApproval } from "@t4tools/contracts";

/** The number of phases the approval card shows before someone opens the rest. */
export const APPROVAL_PHASES_VISIBLE = 3;

/** Reserved built-in names: the server resolves them to its own script and refuses to save them. */
const BUILTIN_WORKFLOW_RUN_NAMES: ReadonlySet<string> = new Set(["deep-research"]);

export function isBuiltinWorkflowRunName(name: string | null | undefined): boolean {
  return name !== null && name !== undefined && BUILTIN_WORKFLOW_RUN_NAMES.has(name);
}

/** How many phases to paint: every one once expanded, otherwise the first few. */
export function approvalPhaseCount(total: number, expanded: boolean): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  const count = Math.floor(total);
  return expanded ? count : Math.min(count, APPROVAL_PHASES_VISIBLE);
}

export interface ApprovalScaleFacts {
  /** The token cap resolved from the +N prompt, or null when the run has none. */
  readonly budgetTokens: number | null;
  /** The server's reminder for a run over 25 agents or 1.5M tokens. */
  readonly largeRun: boolean;
}

export function approvalScaleFacts(
  approval: Pick<DynamicWorkflowApproval, "budgetTotal" | "largeRun">,
): ApprovalScaleFacts {
  const budget = approval.budgetTotal;
  return {
    budgetTokens:
      budget !== undefined && Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : null,
    largeRun: approval.largeRun === true,
  };
}

/**
 * P78-L01: only an app-owned run with a user script can become `/name`. A built-in run owns no
 * user script, and the server reserves its name, so offering Save would only ever fail.
 */
export function canSaveWorkflowRunAsCommand(input: {
  readonly origin: "provider_native" | "app_owned";
  readonly runId: string | null;
  readonly workflowName: string | null;
}): boolean {
  if (input.origin !== "app_owned") return false;
  if (input.runId === null || input.runId.length === 0) return false;
  return !isBuiltinWorkflowRunName(input.workflowName);
}
