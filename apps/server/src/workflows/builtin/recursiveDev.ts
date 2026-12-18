// 职责：内置 recursive-dev workflow：架构评估（叶子/分解）→ 人工确认 → 子任务（issue/worktree/验证/递归）→ 集成与终局合入。
// 边界：只依赖 workflow/agent/ask/invoke/within/step 原语与内置 interrogate；服务端从不直接执行提交的命令。
// 核心不变量：深度 ≤ 3（默认 3，受引擎 invoke 深度限制）、任务预算（默认 30）、每任务自动尝试 ≤ 3；副作用都经 journaled step，
// 重放不重复派发或重复建 issue；集成只合并已验证的提交号，目标分支恒异于集成分支；full-access 自动终局合入，其余模式合入前必须人工确认。

import { RuntimeMode } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { WorkflowForge } from "../WorkflowForge.ts";
import { agent, ask, git } from "../api.ts";
import { type GateChecks, evaluateGates } from "../process/gates.ts";
import { type Gate, Verdict } from "../process/phase.ts";
import {
  type InRun,
  invoke,
  step,
  stop,
  text,
  within,
  workflow,
  type WorkflowStop,
} from "../workflow.ts";
import type { AgentThread } from "../workflowAgent.ts";
import { interrogate as interrogateWorkflow } from "./interrogate.ts";

const ModelRef = Schema.Struct({
  vendor: Schema.NonEmptyString,
  instanceId: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  options: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        value: Schema.Union([Schema.String, Schema.Boolean]),
      }),
    ),
  ),
});
export type ModelRef = typeof ModelRef.Type;

/**
 * 默认深度上限；调用方可降到更低。引擎的 invoke 深度上限是 5（含调用方自身），
 * 深度 d 的 run 链长 d+1，只有 d ≤ 3 的 run 还能 invoke interrogate 子 run，
 * 所以 3 是这里可用的硬上限；4/5 会把叶子带进永远无法验证的分支。
 */
export const DEFAULT_MAX_DEPTH = 3;
const MAX_DEPTH_CAP = 3;
/** 一棵递归树默认可派发的任务数上限，冲突解决任务也计入。 */
export const DEFAULT_TASK_BUDGET = 30;
/** 同一任务在问你之前的自动验证尝试次数。 */
const MAX_TASK_ATTEMPTS = 3;
/** 同时执行子任务的并发池大小。 */
const TASK_CONCURRENCY = 3;
/** 引擎的全局池名：所有执行代理共享 3 个位置。 */
const TASK_POOL = "recursive-dev-tasks";

export const ApprovedScript = Schema.Struct({
  id: Schema.NonEmptyString,
  command: Schema.NonEmptyString,
});
export type ApprovedScript = typeof ApprovedScript.Type;

/** 架构评估提交的子任务；依赖只用于排序，成环会在结构校验时被拒。 */
export const SubTask = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  brief: Schema.NonEmptyString,
  dependsOn: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});
export type SubTask = typeof SubTask.Type;

/** 架构评估只有两个答案：这是叶子，或把它分解成子任务。 */
export const Evaluation = Schema.Union([
  Schema.Struct({
    decision: Schema.Literal("leaf"),
    reason: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    decision: Schema.Literal("decompose"),
    reason: Schema.optional(Schema.String),
    subtasks: Schema.Array(SubTask).check(Schema.isMinLength(1)),
  }),
]);
export type Evaluation = typeof Evaluation.Type;

/** 实现者与冲突解决者提交的提交号；解决者还要列出父提交以证明它接在冲突子提交上。 */
export const TaskReport = Schema.Struct({
  commit: Schema.NonEmptyString,
  summary: Schema.optional(Schema.String),
  parents: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});
export type TaskReport = typeof TaskReport.Type;

/** 验证者在一个干净的 worktree 里跑已批准脚本后的结构化回报。 */
export const ScriptReport = Schema.Struct({
  scripts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      exitCode: Schema.NullOr(Schema.Number),
      detail: Schema.optional(Schema.String),
    }),
  ),
});
export type ScriptReport = typeof ScriptReport.Type;

/** interrogate 的裁决摘要；没有评审者完成或存在验证缺口时它自己是 INCONCLUSIVE。 */
export const InterrogationOutcome = Schema.Struct({
  verdict: Verdict,
  findings: Schema.Number,
  reviewers: Schema.Number,
  vendors: Schema.Array(Schema.String),
  /** 这一轮为何是缺口（如验证者没回报）；门禁据此拒绝把 INCONCLUSIVE 当通过。 */
  note: Schema.optional(Schema.String),
  /** 存活发现摘要；纠正指令据此点名要修的问题。 */
  surviving: Schema.optional(Schema.Array(Schema.String)),
});
export type InterrogationOutcome = typeof InterrogationOutcome.Type;

export const MergeOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("merged"), commit: Schema.String }),
  Schema.Struct({ status: Schema.Literal("conflict"), files: Schema.Array(Schema.String) }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);
export type MergeOutcome = typeof MergeOutcome.Type;

export const IssueOutcome = Schema.Struct({
  key: Schema.String,
  url: Schema.String,
});
export type IssueOutcome = typeof IssueOutcome.Type;

/** 冲突解决者拿到的合并上下文；它在新 worktree 里完成合并并提交。 */
export const ResolveReport = TaskReport;
export type ResolveReport = typeof ResolveReport.Type;

export const RecursivePayload = Schema.Struct({
  task: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  baseRef: Schema.NonEmptyString,
  /** 所有派生线程的运行模式上限，绝不高于调用方。 */
  runtimeMode: RuntimeMode,
  /** 执行实现与冲突解决的模型。 */
  builder: ModelRef,
  /** 做叶子/分解判断的模型。 */
  evaluator: ModelRef,
  /** 验证用的评审者；至少一席，单厂商照常裁决并标注（D17），席位不足时门禁判缺口。 */
  reviewers: Schema.Array(ModelRef).check(Schema.isMinLength(1)),
  resolver: Schema.optional(ModelRef),
  /** 验证阶段只运行这里列出的已批准脚本。 */
  approvedScripts: Schema.Array(ApprovedScript).check(Schema.isMinLength(1)),
  /** 集成检出：子任务提交按期望提交号合并到这里检出的分支。 */
  integration: Schema.Struct({
    cwd: Schema.NonEmptyString,
    branch: Schema.NonEmptyString,
    /** 人已经批准把已验证任务合进这个检出；没有时根 run 会先问一次才开始合并。 */
    humanApproved: Schema.optional(Schema.Boolean),
  }),
  /** 合入的目标检出；缺省时目标就是集成检出自身。 */
  destination: Schema.optional(
    Schema.Struct({
      cwd: Schema.NonEmptyString,
      branch: Schema.optional(Schema.NonEmptyString),
    }),
  ),
  /** 本 run 对应的来源 issue；叶子实现线程会挂到它上面。 */
  issue: Schema.optional(
    Schema.Struct({
      project: Schema.NonEmptyString,
      url: Schema.NonEmptyString,
    }),
  ),
  /** 本子树剩余的任务预算；根默认为 30。 */
  budget: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** 当前深度；根为 0。 */
  depth: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** 分解深度上限；默认 3，受引擎 invoke 深度限制，硬上限为 3。 */
  maxDepth: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MAX_DEPTH_CAP)),
  ),
  /** 分解前是否等你确认；默认开。 */
  confirmDecomposition: Schema.optional(Schema.Boolean),
});
export type RecursivePayload = typeof RecursivePayload.Type;

export const VerificationRecord = Schema.Struct({
  attempt: Schema.Number,
  commit: Schema.String,
  scripts: Schema.Array(
    Schema.Struct({ id: Schema.String, exitCode: Schema.NullOr(Schema.Number) }),
  ),
  interrogation: Schema.optional(InterrogationOutcome),
  verdict: Verdict,
});
export type VerificationRecord = typeof VerificationRecord.Type;

export const TaskSummary = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.Literals(["verified", "failed", "skipped"]),
  attempts: Schema.Number,
  verifications: Schema.Array(VerificationRecord),
  commit: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});
export type TaskSummary = typeof TaskSummary.Type;

export const IssueSummary = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  key: Schema.String,
  url: Schema.String,
});
export type IssueSummary = typeof IssueSummary.Type;

export const IntegrationSummary = Schema.Struct({
  head: Schema.optional(Schema.String),
  merged: Schema.Array(Schema.String),
  resolved: Schema.Array(Schema.String),
});
export type IntegrationSummary = typeof IntegrationSummary.Type;

export const LandingSummary = Schema.Struct({
  outcome: Schema.Literals(["merged", "rejected"]),
  commit: Schema.optional(Schema.String),
});
export type LandingSummary = typeof LandingSummary.Type;

export const RecursiveResult = Schema.Struct({
  task: Schema.String,
  decision: Schema.Literals(["leaf", "decompose"]),
  depth: Schema.Number,
  tasks: Schema.Array(TaskSummary),
  issues: Schema.Array(IssueSummary),
  truncated: Schema.optional(Schema.Number),
  integration: Schema.optional(IntegrationSummary),
  landing: Schema.optional(LandingSummary),
  verdict: Verdict,
});
export type RecursiveResult = typeof RecursiveResult.Type;

/** 结构校验与预算截断后的计划。 */
export type DecisionPlan =
  | { readonly kind: "leaf" }
  | {
      readonly kind: "decompose";
      readonly subtasks: ReadonlyArray<SubTask>;
      readonly truncated: number;
    }
  | { readonly kind: "rejected"; readonly reason: string };

export interface RecursiveLimits {
  readonly depth: number;
  readonly maxDepth: number;
  readonly budget: number;
}

/** 读护栏：深度默认 3、上限 3（invoke 深度限制）；任务预算默认 30 且至少 1。 */
export const limitsOf = (payload: RecursivePayload): RecursiveLimits => {
  const depth = Math.max(0, Math.trunc(payload.depth ?? 0));
  const asked = Math.trunc(payload.maxDepth ?? DEFAULT_MAX_DEPTH);
  const maxDepth = Math.min(MAX_DEPTH_CAP, Math.max(1, asked));
  const budget = Math.max(1, Math.trunc(payload.budget ?? DEFAULT_TASK_BUDGET));
  return { depth, maxDepth, budget };
};

/** 找到 dependsOn 图里的第一个环，返回环上的 id；无环时 undefined。 */
export const findDependencyCycle = (
  subtasks: ReadonlyArray<SubTask>,
): ReadonlyArray<string> | undefined => {
  const byId = new Map(subtasks.map((task) => [task.id, task]));
  const state = new Map<string, "visiting" | "done">();
  const stack: Array<string> = [];
  const visit = (id: string): ReadonlyArray<string> | undefined => {
    const seen = state.get(id);
    if (seen === "done") return undefined;
    if (seen === "visiting") {
      const start = stack.indexOf(id);
      return [...stack.slice(start === -1 ? 0 : start), id];
    }
    const task = byId.get(id);
    if (task === undefined) return undefined;
    state.set(id, "visiting");
    stack.push(id);
    for (const dependency of task.dependsOn ?? []) {
      const cycle = visit(dependency);
      if (cycle !== undefined) return cycle;
    }
    stack.pop();
    state.set(id, "done");
    return undefined;
  };
  for (const task of subtasks) {
    const cycle = visit(task.id);
    if (cycle !== undefined) return cycle;
  }
  return undefined;
};

/**
 * 校验架构评估：叶子直接通过；分解要做 id 唯一、依赖已知且无环的结构校验，
 * 再按剩余预算截断（留一个名额给本 run 可能的冲突解决任务）。
 */
export const planDecision = (
  evaluation: Evaluation | undefined,
  limits: RecursiveLimits,
): DecisionPlan => {
  if (evaluation === undefined) {
    return { kind: "rejected", reason: "the architecture evaluation returned no decision." };
  }
  if (evaluation.decision === "leaf") return { kind: "leaf" };
  if (limits.depth >= limits.maxDepth) {
    return {
      kind: "rejected",
      reason: `a run at depth ${limits.depth} may not decompose past the depth limit ${limits.maxDepth}.`,
    };
  }
  const subtasks = evaluation.subtasks;
  if (subtasks.length === 0) {
    return { kind: "rejected", reason: "a decomposition needs at least one subtask." };
  }
  const ids = new Set<string>();
  for (const task of subtasks) {
    if (ids.has(task.id)) {
      return { kind: "rejected", reason: `two subtasks share the id "${task.id}".` };
    }
    ids.add(task.id);
  }
  for (const task of subtasks) {
    for (const dependency of task.dependsOn ?? []) {
      if (!ids.has(dependency)) {
        return {
          kind: "rejected",
          reason: `subtask "${task.id}" depends on unknown subtask "${dependency}".`,
        };
      }
    }
  }
  const cycle = findDependencyCycle(subtasks);
  if (cycle !== undefined) {
    return {
      kind: "rejected",
      reason: `the subtask dependencies form a cycle: ${cycle.join(" -> ")}.`,
    };
  }
  // 一个名额留给冲突解决任务，所以分解最多用 budget - 1 个名额。
  const room = Math.max(0, limits.budget - 1);
  if (room === 0) {
    return {
      kind: "rejected",
      reason: `the remaining task budget ${limits.budget} leaves no room for a subtask.`,
    };
  }
  const accepted = subtasks.slice(0, room);
  return { kind: "decompose", subtasks: accepted, truncated: subtasks.length - accepted.length };
};

/** 把 budget - 1 个名额均分给已接受的子任务；和不超过 budget - 1，每个至少 1。 */
export const allocateBudget = (budget: number, count: number): ReadonlyArray<number> => {
  const usable = Math.max(0, budget - 1);
  const accepted = Math.min(count, usable);
  if (accepted <= 0) return [];
  const each = Math.floor(usable / accepted);
  const extra = usable % accepted;
  return Array.from({ length: accepted }, (_, index) => each + (index < extra ? 1 : 0));
};

const modelOf = (ref: ModelRef) => ({
  instanceId: ref.instanceId,
  model: ref.model,
  ...(ref.options !== undefined && ref.options.length > 0 ? { options: ref.options } : {}),
});

/** 多个裁决合成任务裁决：任一 NOT VERIFIED 即失败，全 VERIFIED 才通过，否则是缺口。 */
export const combineVerdicts = (verdicts: ReadonlyArray<Verdict>): Verdict =>
  verdicts.every((verdict) => verdict === "VERIFIED")
    ? "VERIFIED"
    : verdicts.some((verdict) => verdict === "NOT VERIFIED")
      ? "NOT VERIFIED"
      : "INCONCLUSIVE";

const EVALUATION_BRIEF_PREFIX =
  "You are the architecture evaluator for one recursive development run.";

export interface EvaluationBriefInput {
  readonly task: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly budget: number;
}

/**
 * 架构评估指令。叶子与分解是仅有的两个答案；分解必须满足结构约束与剩余预算。
 * 这段文本进模型可见面快照与 process-phases 评测，改动需同步两处。
 */
export const evaluationBrief = (input: EvaluationBriefInput): string =>
  [
    EVALUATION_BRIEF_PREFIX,
    `Task: ${input.task}`,
    `Depth: ${input.depth}/${input.maxDepth}. Task budget left for this subtree: ${input.budget}.`,
    input.depth >= input.maxDepth
      ? "The depth limit is reached: answer leaf. A decomposition here is rejected."
      : "Answer leaf when one agent can finish this task. Otherwise decompose it.",
    'Return JSON: { "decision": "leaf" } or { "decision": "decompose", "subtasks": [{ "id", "title", "brief", "dependsOn"? }] }. ' +
      `A decomposition may have at most ${Math.max(0, input.budget - 1)} subtasks (one budget slot is kept for conflict resolution). ` +
      "Ids are unique, dependsOn names only sibling ids, and dependencies must not form a cycle. " +
      "A decomposition that breaks these rules, or answers decompose at the depth limit, is rejected.",
  ].join("\n\n");

export const implementationBrief = (task: string, failure: string | undefined): string =>
  failure === undefined
    ? [
        "Implement this task in your worktree and commit the work.",
        `Task: ${task}`,
        'Return JSON: { "commit": "<full sha>", "summary"?: "<what changed>" }. The commit must be the head of your branch.',
      ].join("\n\n")
    : [
        "Your work did not pass verification. Fix it on this thread, then commit.",
        `Task: ${task}`,
        `What failed:\n${failure}`,
        'Return JSON: { "commit": "<full sha>", "summary"?: "<what changed>" } for the new head of your branch.',
      ].join("\n\n");

export const scriptVerificationBrief = (scripts: ReadonlyArray<ApprovedScript>): string =>
  [
    "You are the verifier for one recursive development task. Do not change the work.",
    "Run these approved scripts in this checkout and report their exit codes:",
    ...scripts.map((script) => `- ${script.id}: ${script.command}`),
    'Return JSON: { "scripts": [{ "id", "exitCode", "detail"? }] }. A script that could not be run reports a null exitCode.',
  ].join("\n\n");

export const resolverBrief = (input: {
  readonly task: string;
  readonly childCommit: string;
  readonly files: ReadonlyArray<string>;
}): string =>
  [
    "A verified change conflicts with the integration branch. Merge the child commit, resolve the conflicts, and commit the resolution.",
    `Task: ${input.task}`,
    `Child commit: ${input.childCommit}`,
    `Conflicted files: ${input.files.length === 0 ? "(git reported none)" : input.files.join(", ")}`,
    'Return JSON: { "commit": "<full sha>", "parents": ["<sha>", ...], "summary"?: "<how you resolved it>" }. The commit must be the head of your branch and list every parent, including the child commit you merged.',
  ].join("\n\n");

export interface EvaluateInput {
  readonly task: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly budget: number;
}

export interface TaskRunInput {
  readonly name: string;
  readonly task: string;
  readonly issue?: { readonly project: string; readonly url: string };
  /** 有值时继续这条线程，而不是新建 worktree。 */
  readonly thread?: AgentThread;
  /** 上一次失败的原因；有值时是同一条线程上的修复回合。 */
  readonly failure?: string;
}

export interface TaskRunOutcome {
  readonly report?: TaskReport;
  readonly thread?: AgentThread;
  readonly branch?: string;
  readonly reason?: string;
}

export interface ScriptRunInput {
  readonly name: string;
  readonly task: string;
  readonly commit: string;
}

export interface InterrogateInput {
  readonly name: string;
  readonly task: string;
  readonly baseRef: string;
}

export interface ResolveInput {
  readonly name: string;
  readonly task: string;
  readonly baseRef: string;
  readonly childCommit: string;
  readonly files: ReadonlyArray<string>;
}

export interface ConfirmInput {
  readonly name: string;
  readonly dialog: "decompose" | "task-failed" | "integrate" | "land";
  readonly title: string;
  readonly detail?: string;
  readonly choices: ReadonlyArray<string>;
}

export interface MergeInput {
  readonly name: string;
  readonly cwd: string;
  readonly source: string;
  readonly commit: string;
  readonly target?: string;
  readonly message?: string;
}

export interface IssueInput {
  readonly name: string;
  readonly id: string;
  readonly title: string;
  readonly body: string;
}

export interface ChildInput {
  readonly name: string;
  readonly payload: RecursivePayload;
}

export interface ChildOutcome {
  readonly outcome: "completed" | "failed" | "stopped";
  readonly value?: RecursiveResult;
  readonly reason?: string;
}

export interface RecursiveExecutor<R = never> {
  readonly evaluate: (input: EvaluateInput) => Effect.Effect<Evaluation | undefined, never, R>;
  readonly implement: (input: TaskRunInput) => Effect.Effect<TaskRunOutcome, never, R>;
  readonly verifyScripts: (
    input: ScriptRunInput,
  ) => Effect.Effect<ScriptReport | undefined, never, R>;
  readonly interrogate: (
    input: InterrogateInput,
  ) => Effect.Effect<InterrogationOutcome | undefined, never, R>;
  readonly resolve: (input: ResolveInput) => Effect.Effect<TaskRunOutcome, never, R>;
  readonly confirm: (input: ConfirmInput) => Effect.Effect<string | undefined, never, R>;
  readonly merge: (input: MergeInput) => Effect.Effect<MergeOutcome, never, R>;
  readonly createIssue: (input: IssueInput) => Effect.Effect<IssueOutcome | undefined, never, R>;
  readonly child: (input: ChildInput) => Effect.Effect<ChildOutcome, never, R>;
}

/**
 * 标记片段的单射编码：小写字母与数字保留，其余字符（含大写、空白、`-`、`_`）都变成
 * `_<codePoint 十六进制>_`。这样不同 id 不会归一成同一个标记，也不会有前缀包含
 * （`cli` 的标记不会命中 `cli-tests` 的 issue）。
 */
const encodeMarkerPart = (value: string): string =>
  Array.from(value)
    .map((char) => (/[a-z0-9]/u.test(char) ? char : `_${(char.codePointAt(0) ?? 0).toString(16)}_`))
    .join("");

/**
 * 建 issue 的幂等标记：run 内每个子任务的 issue 正文都带这一行，
 * 崩溃重放时先按它找回已提交的 issue，而不是再建一个。
 * 片段之间与末尾的 `~` 不在编码字母表里，所以标记两两互不为子串。
 */
export const issueMarkerOf = (runId: string, taskId: string) =>
  `n9-recursive-dev-run-${encodeMarkerPart(runId)}~-task-${encodeMarkerPart(taskId)}~`;

/** 真实执行者：每一步都经 step/agent/ask/invoke；建 issue 另带幂等标记，重放不重复创建。 */
export const realRecursiveExecutor = (
  payload: RecursivePayload,
  runId: string,
): RecursiveExecutor<InRun> => {
  const verifier = payload.reviewers[0];
  return {
    evaluate: (input) =>
      agent
        .try("evaluate", {
          project: payload.project,
          workspace: { type: "worktree", baseRef: payload.baseRef },
          runtimeMode: payload.runtimeMode,
          model: modelOf(payload.evaluator),
          brief: evaluationBrief(input),
          returns: Evaluation,
        })
        .pipe(Effect.map((result) => (result.outcome === "done" ? result.value : undefined))),
    implement: (input) =>
      within(
        TASK_POOL,
        { limit: TASK_CONCURRENCY },
        agent.try(
          input.name,
          input.thread === undefined
            ? {
                project: payload.project,
                workspace: { type: "worktree", baseRef: payload.baseRef },
                runtimeMode: payload.runtimeMode,
                model: modelOf(payload.builder),
                ...(input.issue === undefined ? {} : { issue: input.issue }),
                brief: implementationBrief(input.task, input.failure),
                returns: TaskReport,
              }
            : {
                thread: input.thread,
                brief: implementationBrief(input.task, input.failure),
                returns: TaskReport,
              },
        ),
      ).pipe(
        Effect.map((result) => ({
          ...(result.outcome === "done" ? { report: result.value } : { reason: result.reason }),
          ...(result.thread === undefined ? {} : { thread: result.thread }),
          ...(result.branch === undefined ? {} : { branch: result.branch }),
        })),
      ),
    verifyScripts: (input) =>
      verifier === undefined
        ? Effect.undefined
        : agent
            .try(input.name, {
              project: payload.project,
              workspace: { type: "worktree", baseRef: input.commit },
              runtimeMode: payload.runtimeMode,
              model: modelOf(verifier),
              brief: scriptVerificationBrief(payload.approvedScripts),
              returns: ScriptReport,
            })
            .pipe(Effect.map((result) => (result.outcome === "done" ? result.value : undefined))),
    interrogate: (input) =>
      invoke(input.name, interrogateWorkflow, {
        goal: input.task,
        project: payload.project,
        baseRef: input.baseRef,
        reviewers: payload.reviewers,
        runtimeMode: payload.runtimeMode,
        ...(verifier === undefined ? {} : { verifier }),
      }).pipe(
        Effect.map((result) =>
          result.outcome === "completed"
            ? {
                verdict: result.value.verdict,
                findings: result.value.findings.length,
                reviewers: result.value.reviewers.completed,
                vendors: result.value.reviewers.vendors,
                ...(result.value.note === undefined ? {} : { note: result.value.note }),
                ...(result.value.findings.length === 0
                  ? {}
                  : {
                      surviving: result.value.findings.map(
                        (finding) =>
                          `${finding.title}${finding.command === undefined ? "" : ` (${finding.command})`}`,
                      ),
                    }),
              }
            : undefined,
        ),
      ),
    resolve: (input) =>
      agent
        .try(input.name, {
          project: payload.project,
          workspace: { type: "worktree", baseRef: input.baseRef },
          runtimeMode: payload.runtimeMode,
          model: modelOf(payload.resolver ?? payload.builder),
          brief: resolverBrief(input),
          returns: ResolveReport,
        })
        .pipe(
          Effect.map((result) => ({
            ...(result.outcome === "done" ? { report: result.value } : { reason: result.reason }),
            ...(result.thread === undefined ? {} : { thread: result.thread }),
            ...(result.branch === undefined ? {} : { branch: result.branch }),
          })),
        ),
    confirm: (input) =>
      ask(input.name, {
        title: input.title,
        choices: input.choices,
        kind: "recursive-dev",
        ...(input.detail === undefined ? {} : { data: { detail: input.detail } }),
      }).pipe(Effect.map((answer) => (Option.isSome(answer) ? answer.value.choice : undefined))),
    merge: (input) =>
      step(
        input.name,
        { returns: MergeOutcome },
        Effect.result(
          git.merge({
            cwd: input.cwd,
            source: input.source,
            commit: input.commit,
            ...(input.target === undefined ? {} : { target: input.target }),
            ...(input.message === undefined ? {} : { message: input.message }),
          }),
        ).pipe(
          Effect.map((result): MergeOutcome =>
            Result.isFailure(result)
              ? { status: "refused", reason: text(result.failure) }
              : result.success.status === "conflict"
                ? { status: "conflict", files: [...result.success.files] }
                : { status: "merged", commit: result.success.commit },
          ),
        ),
      ),
    createIssue: (input) => {
      const marker = issueMarkerOf(runId, input.id);
      return step(
        input.name,
        { returns: IssueOutcome },
        Effect.gen(function* () {
          const forge = yield* WorkflowForge;
          // 崩溃可能落在 create 已提交、journal 尚未写入之间；正文里的标记让重放找回它。
          // 查找失败不能当成「没有 issue」：那会在重放时再建一个，所以让步骤失败并暂停，
          // 等 tracker 恢复后重放再判断（重放 N 次仍等于一次）。
          const listed = yield* forge.issues.list({
            project: payload.project,
            state: "all",
            query: marker,
            sort: "updated",
            limit: 10,
          });
          const found = yield* Effect.forEach(listed, (issue) =>
            forge.issues
              .read(issue)
              .pipe(
                Effect.map((detail) => ({ key: issue.key, url: issue.url, body: detail.body })),
              ),
          );
          for (const existing of found) {
            if (existing.body.includes(marker)) {
              return { key: existing.key, url: existing.url };
            }
          }
          const created = yield* forge.issues.create({
            project: payload.project,
            title: input.title,
            body: `${input.body}\n\n<!-- ${marker} -->`,
          });
          return { key: created.key, url: created.url };
        }),
      );
    },
    child: (input) =>
      invoke(input.name, recursiveDev, input.payload).pipe(
        Effect.map((result): ChildOutcome => {
          if (result.outcome === "completed") {
            return { outcome: "completed", value: result.value };
          }
          return {
            outcome:
              result.outcome === "stopped" ||
              result.outcome === "skipped" ||
              result.outcome === "cancelled"
                ? "stopped"
                : "failed",
            reason: result.reason,
          };
        }),
      ),
  };
};

const failedSummary = (task: { readonly id: string; readonly title: string }, reason: string) =>
  ({
    id: task.id,
    title: task.title,
    status: "failed",
    attempts: 0,
    verifications: [],
    reason,
  }) satisfies TaskSummary;

const skippedSummary = (task: { readonly id: string; readonly title: string }, reason: string) =>
  ({
    id: task.id,
    title: task.title,
    status: "skipped",
    attempts: 0,
    verifications: [],
    reason,
  }) satisfies TaskSummary;

const gatesOf = (payload: RecursivePayload): ReadonlyArray<Gate> => [
  ...payload.approvedScripts.map((script): Gate => ({ kind: "script", scriptId: script.id })),
  { kind: "interrogate", reviewers: payload.reviewers.length },
];

const describeVerification = (record: VerificationRecord): string => {
  const scripts =
    record.scripts.length === 0
      ? "no script result"
      : record.scripts
          .map(
            (script) =>
              `${script.id} exited ${script.exitCode === null ? "null" : script.exitCode}`,
          )
          .join(", ");
  const interrogation = record.interrogation;
  const surviving = interrogation?.surviving ?? [];
  const findings = surviving.length === 0 ? "" : `; surviving findings: ${surviving.join("; ")}`;
  const note = interrogation?.note === undefined ? "" : ` (${interrogation.note})`;
  return `${record.verdict}: ${scripts}; interrogation ${interrogation?.verdict ?? "missing"}${note}${findings}`;
};

/** 跑已批准脚本 + 不同厂商 interrogate，并用 P40 的门禁判定合成裁决。 */
const verifyCommit = Effect.fnUntraced(function* <R>(
  payload: RecursivePayload,
  executor: RecursiveExecutor<R>,
  task: { readonly id: string; readonly brief: string },
  commit: string,
  attempt: number,
) {
  const scripts = yield* executor.verifyScripts({
    name: `verify/${task.id}/scripts/${attempt}`,
    task: task.brief,
    commit,
  });
  const interrogation = yield* executor.interrogate({
    name: `interrogate/${task.id}/${attempt}`,
    task: task.brief,
    baseRef: commit,
  });
  const checks: GateChecks = {
    ...(scripts === undefined
      ? {}
      : {
          scripts: scripts.scripts.map((script) => ({
            scriptId: script.id,
            exitCode: script.exitCode,
            ...(script.detail === undefined ? {} : { detail: script.detail }),
          })),
        }),
    ...(interrogation === undefined
      ? {}
      : {
          interrogation: {
            reviewers: interrogation.reviewers,
            vendors: interrogation.vendors,
            findings: interrogation.findings,
            // 裁决必须一起进检查：否则 INCONCLUSIVE 的轮次会因为发现数为 0 被当成通过。
            verdict: interrogation.verdict,
            ...(interrogation.note === undefined ? {} : { note: interrogation.note }),
            ...(interrogation.surviving === undefined
              ? {}
              : { surviving: interrogation.surviving }),
          },
        }),
  };
  const verdict = combineVerdicts(
    evaluateGates(gatesOf(payload), undefined, checks).map((gate) => gate.verdict),
  );
  return {
    attempt,
    commit,
    scripts: (scripts?.scripts ?? []).map((script) => ({
      id: script.id,
      exitCode: script.exitCode,
    })),
    ...(interrogation === undefined ? {} : { interrogation }),
    verdict,
  } satisfies VerificationRecord;
});

/** 实现 → 脚本 + interrogate 验证 → 失败回同一线程，最多 3 次，之后问你。 */
const runLeafTask = Effect.fnUntraced(function* <R>(
  payload: RecursivePayload,
  leaf: { readonly id: string; readonly title: string; readonly brief: string },
  executor: RecursiveExecutor<R>,
): Effect.fn.Return<TaskSummary, WorkflowStop, R> {
  const verifications: Array<VerificationRecord> = [];
  let thread: AgentThread | undefined;
  let branch: string | undefined;
  let dispatches = 0;
  let totalAttempts = 0;
  let failure: string | undefined;

  for (let round = 0; ; round++) {
    let roundAttempts = 0;
    let report: TaskReport | undefined;
    while (roundAttempts < MAX_TASK_ATTEMPTS) {
      if (report === undefined) {
        const name =
          dispatches === 0 ? `implement/${leaf.id}` : `implement/${leaf.id}/${dispatches}`;
        dispatches += 1;
        const implemented = yield* executor.implement({
          name,
          task: leaf.brief,
          ...(payload.issue === undefined ? {} : { issue: payload.issue }),
          ...(thread === undefined ? {} : { thread }),
          ...(failure === undefined ? {} : { failure }),
        });
        thread = implemented.thread ?? thread;
        branch = implemented.branch ?? branch;
        if (implemented.report === undefined) {
          roundAttempts += 1;
          failure = implemented.reason ?? "The implementation agent returned no commit.";
          continue;
        }
        report = implemented.report;
      }
      const attempt = totalAttempts + 1;
      const record = yield* verifyCommit(payload, executor, leaf, report.commit, attempt);
      verifications.push(record);
      totalAttempts = attempt;
      if (record.verdict === "VERIFIED") {
        return {
          id: leaf.id,
          title: leaf.title,
          status: "verified",
          attempts: totalAttempts,
          verifications,
          commit: report.commit,
          ...(branch === undefined ? {} : { branch }),
        } satisfies TaskSummary;
      }
      failure = `Verification of ${report.commit} did not pass: ${describeVerification(record)}.`;
      report = undefined;
      roundAttempts += 1;
    }
    const answer = yield* executor.confirm({
      name: `human/${leaf.id}/${round}`,
      dialog: "task-failed",
      title: `Task "${leaf.title}" did not verify after ${MAX_TASK_ATTEMPTS} attempts.`,
      ...(failure === undefined ? {} : { detail: failure }),
      choices: ["retry", "stop"],
    });
    if (answer !== "retry") {
      return yield* stop(`The person stopped task "${leaf.title}" after its verification failed.`);
    }
    // 保留最后一次失败说明，下一轮仍在同一线程上带着它修复。
  }
});

interface SubtaskRun {
  readonly status: "verified" | "failed" | "skipped";
  readonly tasks: ReadonlyArray<TaskSummary>;
  readonly issues: ReadonlyArray<IssueSummary>;
}

/** 一个子任务：先建本地 issue，再交给递归子 run；返回它的叶子任务与 issue。 */
const runSubtask = Effect.fnUntraced(function* <R>(
  payload: RecursivePayload,
  limits: RecursiveLimits,
  subtask: SubTask,
  budget: number,
  executor: RecursiveExecutor<R>,
): Effect.fn.Return<SubtaskRun, never, R> {
  const issue = yield* executor.createIssue({
    name: `issue/${subtask.id}`,
    id: subtask.id,
    title: subtask.title,
    body: `Subtasks of: ${payload.task}\n\n${subtask.brief}`,
  });
  if (issue === undefined) {
    return {
      status: "failed",
      tasks: [failedSummary(subtask, "The local issue could not be created.")],
      issues: [],
    };
  }
  const issueSummary: IssueSummary = {
    id: subtask.id,
    title: subtask.title,
    key: issue.key,
    url: issue.url,
  };
  const child = yield* executor.child({
    name: `task/${subtask.id}`,
    payload: {
      ...payload,
      task: subtask.brief,
      depth: limits.depth + 1,
      budget,
      issue: { project: payload.project, url: issue.url },
    },
  });
  if (child.outcome !== "completed" || child.value === undefined) {
    return {
      status: "failed",
      tasks: [failedSummary(subtask, child.reason ?? "The subtask run did not complete.")],
      issues: [issueSummary],
    };
  }
  const tasks =
    child.value.tasks.length === 0
      ? [failedSummary(subtask, "The subtask run returned no task.")]
      : child.value.tasks.map((task) => ({ ...task, id: `${subtask.id}/${task.id}` }));
  const issues = child.value.issues.map((entry) => ({
    ...entry,
    id: `${subtask.id}/${entry.id}`,
  }));
  return {
    status: child.value.verdict === "VERIFIED" ? "verified" : "failed",
    tasks,
    issues: [issueSummary, ...issues],
  };
});

/** 根 run 的集成：按期望提交号合并每个已验证叶子；冲突交给解决者并重新验证。 */
const integrateAndLand = Effect.fnUntraced(function* <R>(
  payload: RecursivePayload,
  result: RecursiveResult,
  executor: RecursiveExecutor<R>,
): Effect.fn.Return<RecursiveResult, WorkflowStop, R> {
  const tasks = [...result.tasks];
  const merged: Array<string> = [];
  const resolved: Array<string> = [];
  // 任务预算也覆盖冲突解决任务：叶子已占用的名额之外，只剩预留的 1 个。
  const budget = limitsOf(payload).budget;
  let resolverTasks = 0;
  let head: string | undefined;
  let resolveChecks = 0;

  // 合并进调用方提供的检出是一次不可逆的落盘；没有被记录的人工批准就先问一次。
  const verifiedLeaves = tasks.filter((task) => task.status === "verified");
  if (verifiedLeaves.length > 0 && payload.integration.humanApproved !== true) {
    const approval = yield* executor.confirm({
      name: "confirm/integrate",
      dialog: "integrate",
      title: `Merge ${verifiedLeaves.length} verified task${verifiedLeaves.length === 1 ? "" : "s"} into ${payload.integration.branch}?`,
      detail: `Integration checkout: ${payload.integration.cwd}`,
      choices: ["approve", "reject"],
    });
    if (approval !== "approve") {
      return yield* stop(
        "The person declined to merge the verified tasks into the integration branch.",
      );
    }
  }

  for (const [index, leaf] of tasks.entries()) {
    if (leaf.status !== "verified") continue;
    if (leaf.commit === undefined || leaf.branch === undefined) {
      return yield* stop(`Task "${leaf.id}" verified without a branch and commit to merge.`);
    }
    let branch = leaf.branch;
    let commit = leaf.commit;
    let resolutions = 0;
    while (true) {
      const outcome = yield* executor.merge({
        name: resolutions === 0 ? `merge/${leaf.id}` : `merge/${leaf.id}/${resolutions}`,
        cwd: payload.integration.cwd,
        source: branch,
        commit,
        target: payload.integration.branch,
        message: `Merge ${leaf.id} (${commit})`,
      });
      if (outcome.status === "merged") {
        head = outcome.commit;
        merged.push(leaf.id);
        break;
      }
      if (outcome.status === "refused") {
        return yield* stop(`Cannot merge "${leaf.id}": ${outcome.reason}`);
      }
      resolutions += 1;
      if (resolutions > MAX_TASK_ATTEMPTS) {
        return yield* stop(
          `Task "${leaf.id}" still conflicts after ${MAX_TASK_ATTEMPTS} conflict resolutions.`,
        );
      }
      if (result.tasks.length + resolverTasks + 1 > budget) {
        return yield* stop(
          `The task budget ${budget} leaves no room for another conflict resolution.`,
        );
      }
      resolverTasks += 1;
      const resolution = yield* executor.resolve({
        name: `resolve/${leaf.id}/${resolutions}`,
        task: leaf.title,
        baseRef: payload.integration.branch,
        childCommit: commit,
        files: outcome.files,
      });
      if (resolution.report === undefined || resolution.branch === undefined) {
        return yield* stop(`The conflict resolver returned no commit for "${leaf.id}".`);
      }
      // 解决者提交必须接在冲突子提交上；否则它可能是另一条分支上的无关提交。
      if (!(resolution.report.parents ?? []).includes(commit)) {
        return yield* stop(
          `The conflict resolver's commit ${resolution.report.commit} does not list the conflicting child commit ${commit} as a parent, so it cannot be tied to the verified work.`,
        );
      }
      branch = resolution.branch;
      commit = resolution.report.commit;
      resolveChecks += 1;
      const record = yield* verifyCommit(
        payload,
        executor,
        { id: leaf.id, brief: leaf.title },
        commit,
        1_000 + resolveChecks,
      );
      const updated: TaskSummary = {
        ...leaf,
        commit,
        branch,
        verifications: [...leaf.verifications, record],
      };
      tasks[index] = updated;
      if (record.verdict !== "VERIFIED") {
        return yield* stop(
          `The resolved commit for "${leaf.id}" did not verify: ${describeVerification(record)}.`,
        );
      }
      if (!resolved.includes(leaf.id)) resolved.push(leaf.id);
    }
  }

  const integration: IntegrationSummary = {
    ...(head === undefined ? {} : { head }),
    merged,
    resolved,
  };
  const integrated: RecursiveResult = { ...result, tasks, integration };
  if (head === undefined) {
    return yield* stop("No verified task produced a commit to integrate.");
  }

  // Land only into an explicit destination. Never default to the integration branch: when
  // that is the caller's own branch, defaulting would collapse the two checkouts.
  if (payload.destination === undefined) {
    return integrated;
  }
  if (payload.destination.branch === payload.integration.branch) {
    return yield* stop(
      "The integration branch must differ from the destination branch; recursive-dev never lands into its own integration branch.",
    );
  }
  const destination = payload.destination;
  if (payload.runtimeMode !== "full-access") {
    const approval = yield* executor.confirm({
      name: "confirm/land",
      dialog: "land",
      title: `Merge the verified recursive-dev result into ${destination.branch ?? "the checked-out branch"}?`,
      detail: `Integration head: ${head}`,
      choices: ["approve", "reject"],
    });
    if (approval !== "approve") {
      return { ...integrated, landing: { outcome: "rejected" } } satisfies RecursiveResult;
    }
  }
  const landed = yield* executor.merge({
    name: "land",
    cwd: destination.cwd,
    source: payload.integration.branch,
    commit: head,
    ...(destination.branch === undefined ? {} : { target: destination.branch }),
    message: `Land recursive-dev: ${payload.task}`,
  });
  if (landed.status === "refused") {
    return yield* stop(`Cannot land the integration branch: ${landed.reason}`);
  }
  if (landed.status === "conflict") {
    return yield* stop(
      `Landing the integration branch conflicted in ${landed.files.join(", ") || "unknown files"}.`,
    );
  }
  return {
    ...integrated,
    landing: { outcome: "merged", commit: landed.commit },
  } satisfies RecursiveResult;
});

/**
 * 跑一个递归 run：评估 → 人工确认分解 → 子任务（issue、worktree、验证）→ 根集成与人工合入。
 * 执行者注入，测试可以在不启动真实代理的情况下驱动每一步。
 */
export const runRecursiveDev = Effect.fn("recursiveDev.run")(function* <R>(
  payload: RecursivePayload,
  executor: RecursiveExecutor<R>,
): Effect.fn.Return<RecursiveResult, WorkflowStop, R> {
  const limits = limitsOf(payload);
  const evaluation = yield* executor.evaluate({
    task: payload.task,
    depth: limits.depth,
    maxDepth: limits.maxDepth,
    budget: limits.budget,
  });
  const plan = planDecision(evaluation, limits);
  if (plan.kind === "rejected") {
    return yield* stop(`recursive-dev refused the architecture evaluation: ${plan.reason}`);
  }

  if (plan.kind === "leaf") {
    const leaf = yield* runLeafTask(
      payload,
      { id: "root", title: payload.task, brief: payload.task },
      executor,
    );
    const result: RecursiveResult = {
      task: payload.task,
      decision: "leaf",
      depth: limits.depth,
      tasks: [leaf],
      issues: [],
      verdict: leaf.status === "verified" ? "VERIFIED" : "NOT VERIFIED",
    };
    return limits.depth === 0 && result.verdict === "VERIFIED"
      ? yield* integrateAndLand(payload, result, executor)
      : result;
  }

  if (payload.confirmDecomposition !== false) {
    const detail = [
      ...plan.subtasks.map((task) => `- ${task.id}: ${task.title}`),
      ...(plan.truncated === 0
        ? []
        : [`(${plan.truncated} more dropped by the remaining task budget.)`]),
    ].join("\n");
    const answer = yield* executor.confirm({
      name: "confirm/decompose",
      dialog: "decompose",
      title: `Split "${payload.task}" into ${plan.subtasks.length} subtask${plan.subtasks.length === 1 ? "" : "s"}?`,
      detail,
      choices: ["approve", "reject"],
    });
    if (answer !== "approve") {
      return yield* stop("The person rejected the decomposition.");
    }
  }

  const budgets = allocateBudget(limits.budget, plan.subtasks.length);
  const slots: Array<ReadonlyArray<TaskSummary>> = plan.subtasks.map(() => []);
  const issues: Array<IssueSummary> = [];
  const statuses = new Map<string, "verified" | "failed" | "skipped">();
  let pending = plan.subtasks.map((task, index) => ({ task, index, budget: budgets[index]! }));

  while (pending.length > 0) {
    const ready: Array<(typeof pending)[number]> = [];
    const waiting: Array<(typeof pending)[number]> = [];
    for (const item of pending) {
      const dependencies = item.task.dependsOn ?? [];
      if (dependencies.some((id) => !statuses.has(id))) {
        waiting.push(item);
        continue;
      }
      if (dependencies.some((id) => statuses.get(id) !== "verified")) {
        statuses.set(item.task.id, "skipped");
        slots[item.index] = [skippedSummary(item.task, "A dependency did not verify.")];
        continue;
      }
      ready.push(item);
    }
    if (ready.length === 0) {
      for (const item of waiting) {
        statuses.set(item.task.id, "skipped");
        slots[item.index] = [skippedSummary(item.task, "A dependency could not be resolved.")];
      }
      break;
    }
    const results = yield* Effect.forEach(
      ready,
      (item) => runSubtask(payload, limits, item.task, item.budget, executor),
      { concurrency: TASK_CONCURRENCY },
    );
    for (const [position, outcome] of results.entries()) {
      const item = ready[position]!;
      statuses.set(item.task.id, outcome.status);
      slots[item.index] = outcome.tasks;
      issues.push(...outcome.issues);
    }
    pending = waiting;
  }

  const tasks = slots.flat();
  const verdict: Verdict =
    tasks.length > 0 &&
    tasks.every((task) => task.status === "verified") &&
    [...statuses.values()].every((status) => status === "verified")
      ? "VERIFIED"
      : "NOT VERIFIED";
  const result: RecursiveResult = {
    task: payload.task,
    decision: "decompose",
    depth: limits.depth,
    tasks,
    issues,
    ...(plan.truncated === 0 ? {} : { truncated: plan.truncated }),
    verdict,
  };
  return limits.depth === 0 && verdict === "VERIFIED"
    ? yield* integrateAndLand(payload, result, executor)
    : result;
});

/** 可替换执行者的定义工厂：引擎集成测试注入假执行者，产品用真实执行者。 */
export const makeRecursiveDev = (
  executorFor: (payload: RecursivePayload, runId: string) => RecursiveExecutor<InRun>,
) =>
  workflow(
    "recursive-dev",
    {
      version: 1,
      payload: RecursivePayload,
      returns: RecursiveResult,
      asks: { "recursive-dev": "Recursive dev gate" },
      // 人工确认与失败后的处置都等人，不让时钟自动续跑。
      resumeAfter: [],
    },
    (payload, run) => runRecursiveDev(payload, executorFor(payload, run.id)),
  );

export const recursiveDev = makeRecursiveDev(realRecursiveExecutor);
