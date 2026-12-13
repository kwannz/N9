// 职责：内置 swarm workflow：按切片并行实现，校验每个结果都带提交号与验证方法。
// 边界：只依赖 workflow/agent 原语；每个切片在自己的 worktree 工作，服务端不执行结果里的命令。
// 核心不变量：缺提交号或方法的结果丢弃并重派一次；再缺记缺口；缺口使整轮 INCONCLUSIVE。

import { RuntimeMode } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { agent } from "../api.ts";
import { Verdict } from "../process/phase.ts";
import { type InRun, workflow } from "../workflow.ts";
import type { AgentThread } from "../workflowAgent.ts";

const ModelRef = Schema.Struct({
  vendor: Schema.NonEmptyString,
  instanceId: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
});
export type ModelRef = typeof ModelRef.Type;

export const Slice = Schema.Struct({
  id: Schema.NonEmptyString,
  brief: Schema.NonEmptyString,
});
export type Slice = typeof Slice.Type;

/** 缺字段不拒收：先丢弃再判断，才能把两次都缺的切片记为缺口。 */
export const WorkerReport = Schema.Struct({
  commit: Schema.optional(Schema.String),
  method: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
});
export type WorkerReport = typeof WorkerReport.Type;

/** 切片 id 拼进步骤名；重复 id 会让 claim 在运行中 die 并把 run 永久卡住，必须在启动时拒绝。 */
const UniqueSliceIds = Schema.makeFilter((slices: ReadonlyArray<Slice>) =>
  new Set(slices.map((slice) => slice.id)).size === slices.length
    ? true
    : "Each slice needs an id of its own; two slices share an id.",
);

const SwarmPayload = Schema.Struct({
  task: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  baseRef: Schema.NonEmptyString,
  runtimeMode: RuntimeMode,
  worker: ModelRef,
  slices: Schema.Array(Slice).check(Schema.isMinLength(1), UniqueSliceIds),
});
export type SwarmPayload = typeof SwarmPayload.Type;

export const SwarmResult = Schema.Struct({
  task: Schema.String,
  slices: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.Literals(["done", "gap"]),
      attempts: Schema.Number,
      commit: Schema.optional(Schema.String),
      method: Schema.optional(Schema.String),
      reason: Schema.optional(Schema.String),
    }),
  ),
  gaps: Schema.Array(Schema.String),
  verdict: Verdict,
});
export type SwarmResult = typeof SwarmResult.Type;

export const workerBrief = (task: string, slice: Slice): string =>
  [
    "You own one slice of a larger task. Work only in your worktree.",
    `Task: ${task}`,
    `Slice: ${slice.brief}`,
    "Commit your work.",
    'Return JSON: { "commit": "<sha>", "method": "<command that checks your slice>", "summary"?: "<what changed>" }. ' +
      "A result without both commit and method is discarded and asked for once more.",
  ].join("\n\n");

export const retryBrief = (task: string, slice: Slice, missing: ReadonlyArray<string>): string =>
  [
    workerBrief(task, slice),
    `Your previous result was discarded because it had no ${missing.join(" or ")}.`,
    "Do not redo completed work: submit the result again with both fields.",
  ].join("\n\n");

export interface SwarmWorkerInput {
  readonly slice: Slice;
  /** 0 是首次派发，1 是同一结果缺字段后的唯一一次重派。 */
  readonly attempt: number;
  readonly brief: string;
  /** 有值时续接首次派发的线程，保住它的工作树与上下文。 */
  readonly thread?: AgentThread;
}

export interface WorkerOutcome {
  readonly report: WorkerReport | undefined;
  /** 首次派发所在的线程；重派时续接它。 */
  readonly thread?: AgentThread;
}

/** 假的代理实现可以替换这个函数；workflow 主体只依赖它。 */
export interface SwarmExecutor<R = never> {
  readonly worker: (input: SwarmWorkerInput) => Effect.Effect<WorkerOutcome, never, R>;
}

const trimmed = (value: string | undefined): string | undefined => {
  const text = value?.trim();
  return text === undefined || text === "" ? undefined : text;
};

const missingFields = (report: WorkerReport | undefined): ReadonlyArray<string> => {
  if (report === undefined) return ["commit", "method"];
  return [
    ...(trimmed(report.commit) === undefined ? ["commit"] : []),
    ...(trimmed(report.method) === undefined ? ["method"] : []),
  ];
};

const isComplete = (
  report: WorkerReport | undefined,
): report is WorkerReport & { readonly commit: string; readonly method: string } =>
  missingFields(report).length === 0;

/** 工作者的启动参数；首次派发拿到自己的 worktree，重派续接同一线程。 */
export const workerOptions = (payload: SwarmPayload, brief: string, thread?: AgentThread) =>
  thread === undefined
    ? {
        project: payload.project,
        workspace: { type: "worktree" as const, baseRef: payload.baseRef },
        runtimeMode: payload.runtimeMode,
        model: { instanceId: payload.worker.instanceId, model: payload.worker.model },
        brief,
        returns: WorkerReport,
      }
    : { thread, brief, returns: WorkerReport };

const realExecutor = (payload: SwarmPayload): SwarmExecutor<InRun> => ({
  worker: (input) =>
    agent
      .try(
        `slice/${input.slice.id}/${input.attempt}`,
        workerOptions(payload, input.brief, input.thread),
      )
      .pipe(
        Effect.map((result) => ({
          ...(result.outcome === "done" ? { report: result.value } : { report: undefined }),
          ...(result.thread === undefined ? {} : { thread: result.thread }),
        })),
      ),
});

interface SliceOutcome {
  readonly id: string;
  readonly status: "done" | "gap";
  readonly attempts: number;
  readonly commit?: string;
  readonly method?: string;
  readonly reason?: string;
}

const runSlice = Effect.fn("swarm.slice")(function* <R>(
  payload: SwarmPayload,
  slice: Slice,
  executor: SwarmExecutor<R>,
) {
  const first = yield* executor.worker({
    slice,
    attempt: 0,
    brief: workerBrief(payload.task, slice),
  });
  if (isComplete(first.report)) {
    return {
      id: slice.id,
      status: "done",
      attempts: 1,
      commit: first.report.commit.trim(),
      method: first.report.method.trim(),
    } satisfies SliceOutcome;
  }
  const second = yield* executor.worker({
    slice,
    attempt: 1,
    brief: retryBrief(payload.task, slice, missingFields(first.report)),
    ...(first.thread === undefined ? {} : { thread: first.thread }),
  });
  if (isComplete(second.report)) {
    return {
      id: slice.id,
      status: "done",
      attempts: 2,
      commit: second.report.commit.trim(),
      method: second.report.method.trim(),
    } satisfies SliceOutcome;
  }
  return {
    id: slice.id,
    status: "gap",
    attempts: 2,
    reason: `The worker returned no ${missingFields(second.report).join(" or ")} twice.`,
  } satisfies SliceOutcome;
});

/** 跑一轮 swarm；缺口让整轮 INCONCLUSIVE，缺省的切片绝不算通过。 */
export const runSwarm = Effect.fn("swarm.run")(function* <R>(
  payload: SwarmPayload,
  executor: SwarmExecutor<R>,
) {
  const slices = yield* Effect.forEach(
    payload.slices,
    (slice) => runSlice(payload, slice, executor),
    { concurrency: 4 },
  );
  const gaps = slices.filter((slice) => slice.status === "gap").map((slice) => slice.id);
  return {
    task: payload.task,
    slices,
    gaps,
    verdict: gaps.length === 0 ? "VERIFIED" : "INCONCLUSIVE",
  } satisfies SwarmResult;
});

export const swarm = workflow(
  "swarm",
  {
    version: 1,
    payload: SwarmPayload,
    returns: SwarmResult,
  },
  (payload) => runSwarm(payload, realExecutor(payload)),
);
