/**
 * 职责：动态 workflow（P72）经 RPC 与 CLI 使用的运行、审批与进度契约。
 * 边界：只含 Schema 与常量，不含服务端逻辑；本单元不向模型暴露工具，P77 才加工具入口。
 * 不变量：运行状态只能从 awaiting_approval 进入 running 再落终态；契约里没有让脚本代理
 *           提高运行模式的字段，封顶由服务端按发起线程执行（I32）。
 */
import * as Schema from "effect/Schema";

import { NodeId, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";

export const DYNAMIC_WORKFLOW_WS_METHODS = {
  dynamicWorkflowStart: "dynamicWorkflow.start",
  dynamicWorkflowApprove: "dynamicWorkflow.approve",
  dynamicWorkflowDeny: "dynamicWorkflow.deny",
  dynamicWorkflowStop: "dynamicWorkflow.stop",
  /** 原位暂停：运行保留，子线程与脚本都不重启。 */
  dynamicWorkflowPause: "dynamicWorkflow.pause",
  dynamicWorkflowResumePaused: "dynamicWorkflow.resumePaused",
  /** 停止单个代理：只中断它的子线程回合并让脚本收到 null。 */
  dynamicWorkflowStopAgent: "dynamicWorkflow.stopAgent",
  /** 用同一提示词重跑一个已停止或失败的代理。 */
  dynamicWorkflowRestartAgent: "dynamicWorkflow.restartAgent",
  dynamicWorkflowResume: "dynamicWorkflow.resume",
  dynamicWorkflowGet: "dynamicWorkflow.get",
  dynamicWorkflowList: "dynamicWorkflow.list",
  dynamicWorkflowSavedList: "dynamicWorkflow.savedList",
  dynamicWorkflowSave: "dynamicWorkflow.save",
} as const;
export type DynamicWorkflowWsMethod =
  (typeof DYNAMIC_WORKFLOW_WS_METHODS)[keyof typeof DYNAMIC_WORKFLOW_WS_METHODS];

export const DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS = 524288;
export const DYNAMIC_WORKFLOW_RESULT_INLINE_BYTES = 16000;

export const DynamicWorkflowRunStatus = Schema.Literals([
  "awaiting_approval",
  "running",
  "completed",
  "failed",
  "stopped",
  "denied",
]);
export type DynamicWorkflowRunStatus = typeof DynamicWorkflowRunStatus.Type;

export const DynamicWorkflowPhaseStatus = Schema.Literals(["pending", "running", "completed"]);
export type DynamicWorkflowPhaseStatus = typeof DynamicWorkflowPhaseStatus.Type;

export const DynamicWorkflowAgentStatus = Schema.Literals([
  "queued",
  "running",
  "completed",
  "failed",
  "stopped",
]);
export type DynamicWorkflowAgentStatus = typeof DynamicWorkflowAgentStatus.Type;

/** 审批卡上展示的一行阶段，来自脚本的 `meta.phases`。 */
export const DynamicWorkflowApprovalPhase = Schema.Struct({
  title: Schema.String,
  detail: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
});
export type DynamicWorkflowApprovalPhase = typeof DynamicWorkflowApprovalPhase.Type;

/** 运行前审批卡：名称、来源、阶段清单、用量提醒与能否记住。 */
export const DynamicWorkflowApproval = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  projectPath: Schema.String,
  scriptDigest: Schema.String,
  phases: Schema.Array(DynamicWorkflowApprovalPhase),
  /**
   * 按名称或脚本路径启动时实际解析到的来源文件（真实路径）；内联脚本没有来源文件。
   * 同名命令可能同时存在于项目与个人位置，审批人需要这个路径才能区分将运行哪一份。
   */
  sourcePath: Schema.optional(Schema.String),
  /**
   * 启动提示词解析出的 +N token 预算。随审批 JSON 落库，续跑/批准不再重新读取线程的
   * 最新一条消息（续跑指令通常不带 +N），预算封顶因此在整条运行链上保持一致。
   */
  budgetTotal: Schema.optional(Schema.Number),
  /** 大型运行提醒：超过 25 个代理或预计超过 150 万 token 时只提示、不拦截。 */
  largeRun: Schema.optional(Schema.Boolean),
  /** 只有按名称或脚本路径发起的运行才提供「始终」。 */
  canRemember: Schema.Boolean,
});
export type DynamicWorkflowApproval = typeof DynamicWorkflowApproval.Type;

export const DynamicWorkflowRunPhase = Schema.Struct({
  title: Schema.String,
  detail: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  status: DynamicWorkflowPhaseStatus,
});
export type DynamicWorkflowRunPhase = typeof DynamicWorkflowRunPhase.Type;

/** 一个脚本代理在发起线程上的投影行。子线程只是它下钻的入口。 */
export const DynamicWorkflowRunAgent = Schema.Struct({
  id: Schema.String,
  label: Schema.optional(Schema.String),
  phase: Schema.optional(Schema.String),
  status: DynamicWorkflowAgentStatus,
  prompt: Schema.optional(Schema.String),
  result: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  threadId: Schema.optional(ThreadId),
  turnId: Schema.optional(Schema.String),
  tokens: Schema.optional(Schema.Number),
  startedAt: Schema.optional(Schema.Number),
  completedAt: Schema.optional(Schema.Number),
});
export type DynamicWorkflowRunAgent = typeof DynamicWorkflowRunAgent.Type;

export const DynamicWorkflowRun = Schema.Struct({
  runId: Schema.String,
  parentThreadId: ThreadId,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  status: DynamicWorkflowRunStatus,
  scriptPath: Schema.String,
  scriptDigest: Schema.String,
  createdAt: Schema.Number,
  startedAt: Schema.optional(Schema.Number),
  endedAt: Schema.optional(Schema.Number),
  approval: Schema.optional(DynamicWorkflowApproval),
  phases: Schema.Array(DynamicWorkflowRunPhase),
  agents: Schema.Array(DynamicWorkflowRunAgent),
  totalTokens: Schema.optional(Schema.Number),
  /** 因 provider 用量上限而暂停、等待重置的时间点（epoch ms）；等待结束后移除。 */
  waitingForResetAt: Schema.optional(Schema.Number),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.String),
  resumeOfRunId: Schema.optional(Schema.String),
  /** 原位暂停中：运行仍是 running，只是不再启动排队代理；进程重启后不保留。 */
  paused: Schema.optional(Schema.Boolean),
  /** 投影在发起线程上的 app_owned 子代理记录。 */
  subagentId: Schema.optional(NodeId),
});
export type DynamicWorkflowRun = typeof DynamicWorkflowRun.Type;

export const DynamicWorkflowJournalEntry = Schema.Struct({
  seq: Schema.Number,
  group: Schema.Number,
  kind: Schema.Literals(["agent", "parallel", "pipeline", "workflow"]),
  signature: Schema.String,
  status: Schema.Literals(["started", "completed", "failed"]),
  prompt: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Json),
  ref: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Json),
  usage: Schema.optional(Schema.Json),
  outcome: Schema.optional(Schema.Literals(["ok", "null"])),
  nullReason: Schema.optional(Schema.String),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.String),
});
export type DynamicWorkflowJournalEntry = typeof DynamicWorkflowJournalEntry.Type;

export const DynamicWorkflowRunDetail = Schema.Struct({
  run: DynamicWorkflowRun,
  journal: Schema.Array(DynamicWorkflowJournalEntry),
  /** 结果的内联信封；超过上限时为取回说明。 */
  resultText: Schema.optional(Schema.String),
});
export type DynamicWorkflowRunDetail = typeof DynamicWorkflowRunDetail.Type;

export const DynamicWorkflowStartInput = Schema.Struct({
  parentThreadId: ThreadId,
  /** 脚本正文或脚本路径，二者其一；脚本路径优先。 */
  script: Schema.optional(
    Schema.String.check(Schema.isMaxLength(DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS)),
  ),
  scriptPath: Schema.optional(Schema.String),
  /** 按名称运行时审批卡的来源名，也参与记住的许可。 */
  name: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Json),
});
export type DynamicWorkflowStartInput = typeof DynamicWorkflowStartInput.Type;

export const DynamicWorkflowStartResult = Schema.Struct({
  runId: Schema.String,
  status: DynamicWorkflowRunStatus,
  scriptPath: Schema.String,
  approval: Schema.optional(DynamicWorkflowApproval),
});
export type DynamicWorkflowStartResult = typeof DynamicWorkflowStartResult.Type;

export const DynamicWorkflowApproveInput = Schema.Struct({
  runId: Schema.String,
  /** 记住这次许可（Auto 模式下后续同内容不再问）。 */
  remember: Schema.optional(Schema.Boolean),
});
export type DynamicWorkflowApproveInput = typeof DynamicWorkflowApproveInput.Type;

export const DynamicWorkflowDenyInput = Schema.Struct({ runId: Schema.String });
export type DynamicWorkflowDenyInput = typeof DynamicWorkflowDenyInput.Type;

export const DynamicWorkflowStopInput = Schema.Struct({ runId: Schema.String });
export type DynamicWorkflowStopInput = typeof DynamicWorkflowStopInput.Type;

/** 单代理控制：按运行内下标或子线程定位；两者都没有或互相矛盾时拒绝。 */
export const DynamicWorkflowAgentControlInput = Schema.Struct({
  runId: Schema.String,
  agentIndex: Schema.optional(NonNegativeInt),
  childThreadId: Schema.optional(ThreadId),
});
export type DynamicWorkflowAgentControlInput = typeof DynamicWorkflowAgentControlInput.Type;

export const DynamicWorkflowResumeInput = Schema.Struct({
  runId: Schema.String,
  /** 改动后的脚本；缺省沿用存档里的脚本。 */
  script: Schema.optional(
    Schema.String.check(Schema.isMaxLength(DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS)),
  ),
  scriptPath: Schema.optional(Schema.String),
});
export type DynamicWorkflowResumeInput = typeof DynamicWorkflowResumeInput.Type;

export const DynamicWorkflowGetInput = Schema.Struct({ runId: Schema.String });
export type DynamicWorkflowGetInput = typeof DynamicWorkflowGetInput.Type;

export const DynamicWorkflowListInput = Schema.Struct({
  parentThreadId: Schema.optional(ThreadId),
});
export type DynamicWorkflowListInput = typeof DynamicWorkflowListInput.Type;

export const DynamicWorkflowListResult = Schema.Struct({
  runs: Schema.Array(DynamicWorkflowRun),
});
export type DynamicWorkflowListResult = typeof DynamicWorkflowListResult.Type;

/** 保存的位置：项目级 `.claude/workflows/`，个人级 N9 主目录的 `dynamic-workflows/`（D13）。 */
export const DynamicWorkflowSavedScope = Schema.Literals(["project", "personal"]);
export type DynamicWorkflowSavedScope = typeof DynamicWorkflowSavedScope.Type;

/** 一条保存为命令的脚本；`name` 既是文件名，也是 `/名称` 与工具 `name` 入参的名字。 */
export const DynamicWorkflowSavedWorkflow = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  scope: DynamicWorkflowSavedScope,
  path: Schema.String,
});
export type DynamicWorkflowSavedWorkflow = typeof DynamicWorkflowSavedWorkflow.Type;

export const DynamicWorkflowSavedListInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  /** 线程的工作目录；取自项目根之外时服务端忽略。 */
  workingDirectory: Schema.optional(Schema.String),
  /** 决定内置命令（如 `deep-research`）是否对这条线程可见；缺省时不提供内置命令。 */
  threadId: Schema.optional(ThreadId),
});
export type DynamicWorkflowSavedListInput = typeof DynamicWorkflowSavedListInput.Type;

export const DynamicWorkflowSavedListResult = Schema.Struct({
  workflows: Schema.Array(DynamicWorkflowSavedWorkflow),
});
export type DynamicWorkflowSavedListResult = typeof DynamicWorkflowSavedListResult.Type;

export const DynamicWorkflowSaveInput = Schema.Struct({
  runId: Schema.String,
  scope: DynamicWorkflowSavedScope,
  /** 文件名；缺省用运行的名称。 */
  name: Schema.optional(Schema.String),
});
export type DynamicWorkflowSaveInput = typeof DynamicWorkflowSaveInput.Type;

export const DynamicWorkflowSaveResult = Schema.Struct({
  name: Schema.String,
  scope: DynamicWorkflowSavedScope,
  path: Schema.String,
});
export type DynamicWorkflowSaveResult = typeof DynamicWorkflowSaveResult.Type;

export const DynamicWorkflowErrorReason = Schema.Literals([
  "disabled",
  "invalid-input",
  "script-path",
  "script-read",
  "preflight",
  "thread-not-found",
  "project-not-found",
  "not-found",
  "nothing-to-resume",
  "already-running",
  "approval-not-pending",
  "not-running",
  "unknown-agent",
  "agent-state",
  "unsupported",
]);
export type DynamicWorkflowErrorReason = typeof DynamicWorkflowErrorReason.Type;

/** RPC 层错误；服务内部错误在映射到这里时保留原因码与可读说明。 */
export class DynamicWorkflowRequestError extends Schema.TaggedError<DynamicWorkflowRequestError>()(
  "DynamicWorkflowRequestError",
  {
    reason: DynamicWorkflowErrorReason,
    detail: Schema.optional(Schema.String),
    runId: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.detail ?? this.reason;
  }
}
