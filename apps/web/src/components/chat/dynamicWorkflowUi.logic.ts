// 职责：动态 workflow 审批卡与运行控制的纯逻辑：阶段渐进披露、预算徽章、内置运行不可保存为命令的判定，以及 Stop 的宽限期会话。
// 边界：只处理契约值与数字，并复用 @t4tools/shared/coyoteUndo 的状态转移；不发请求、不读时钟、不依赖 React。
// 不变量：内置命令（deep-research）永远不可保存；阶段折叠只在超过阈值时发生且顺序不变；一次 Stop 恰好一次 pause、一个 token。
import type { DynamicWorkflowApproval } from "@t4tools/contracts";
import {
  advanceWorkflowStop,
  runningWorkflowStop,
  type WorkflowStopEffect,
  type WorkflowStopState,
} from "@t4tools/shared/coyoteUndo";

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

/**
 * One Stop grace period. `armedRunId` is the run whose pause is holding, `token` identifies that
 * arming so a timer or a late pause failure from an earlier one is recognisable, and `nextToken`
 * only ever moves forward.
 */
export interface WorkflowStopCoyoteSession {
  readonly armedRunId: string | null;
  readonly token: number;
  readonly nextToken: number;
  readonly state: WorkflowStopState;
}

export const initialWorkflowStopCoyoteSession: WorkflowStopCoyoteSession = {
  armedRunId: null,
  token: 0,
  nextToken: 1,
  state: runningWorkflowStop,
};

export type WorkflowStopCoyoteEvent =
  | { readonly kind: "start"; readonly runId: string }
  | { readonly kind: "undo" }
  | { readonly kind: "timeout"; readonly token: number }
  | { readonly kind: "pauseFailed"; readonly token: number }
  | { readonly kind: "unmount" };

export interface WorkflowStopCoyoteAction {
  readonly kind: "pause" | "resume" | "stop";
  readonly runId: string;
}

export interface WorkflowStopCoyoteOutcome {
  readonly session: WorkflowStopCoyoteSession;
  /** The one server call this transition owes, or null when the event was absorbed. */
  readonly action: WorkflowStopCoyoteAction | null;
}

const idleSession = (
  session: WorkflowStopCoyoteSession,
  state: WorkflowStopState,
): WorkflowStopCoyoteSession => ({
  armedRunId: null,
  token: 0,
  nextToken: session.nextToken,
  state,
});

const actionForEffect = (
  effect: WorkflowStopEffect,
  runId: string,
): WorkflowStopCoyoteAction | null => (effect === "none" ? null : { kind: effect, runId });

/**
 * The Stop button's session machine: a `start` inside the grace period is the same stop, every
 * fresh `start` begins from `running` so an earlier commit, undo, or failed pause cannot lock the
 * next stop out, and `timeout`/`pauseFailed` only land on the token they were armed with.
 */
export function advanceWorkflowStopCoyote(
  session: WorkflowStopCoyoteSession,
  event: WorkflowStopCoyoteEvent,
): WorkflowStopCoyoteOutcome {
  switch (event.kind) {
    case "start": {
      if (session.armedRunId !== null) return { session, action: null };
      const outcome = advanceWorkflowStop(runningWorkflowStop, "pause");
      const token = session.nextToken;
      return {
        session: { armedRunId: event.runId, token, nextToken: token + 1, state: outcome.state },
        action: actionForEffect(outcome.effect, event.runId),
      };
    }
    case "undo": {
      if (session.armedRunId === null) return { session, action: null };
      const outcome = advanceWorkflowStop(session.state, "resumePaused");
      return {
        session: idleSession(session, outcome.state),
        action: actionForEffect(outcome.effect, session.armedRunId),
      };
    }
    case "timeout": {
      if (session.armedRunId === null || session.token !== event.token) {
        return { session, action: null };
      }
      const outcome = advanceWorkflowStop(session.state, "timeout");
      return {
        session: idleSession(session, outcome.state),
        action: actionForEffect(outcome.effect, session.armedRunId),
      };
    }
    case "pauseFailed": {
      // The pause never landed, so nothing is paused: drop the grace period without a resume.
      if (session.armedRunId === null || session.token !== event.token) {
        return { session, action: null };
      }
      return { session: idleSession(session, runningWorkflowStop), action: null };
    }
    case "unmount": {
      if (session.armedRunId === null) return { session, action: null };
      const outcome = advanceWorkflowStop(session.state, "stop");
      return {
        session: idleSession(session, outcome.state),
        action: actionForEffect(outcome.effect, session.armedRunId),
      };
    }
  }
}
