// 职责：内置 arena workflow：并行候选实现同一任务，再由评审者按隐藏评分标准打分选优。
// 边界：只依赖 workflow/agent 原语；评分标准只进评审者指令，绝不进候选指令。
// 核心不变量：候选掉线按 N-1 继续；没有候选返回结果或评审漏评任一完成候选时 INCONCLUSIVE，
// 绝不凭缺省或残缺排名选优。

import { ProviderOptionSelection, RuntimeMode } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { agent } from "../api.ts";
import { Verdict } from "../process/phase.ts";
import { type InRun, workflow } from "../workflow.ts";

/** 模型自身的选项（如 Ultracode 开关）；子线程沿用父线程的画像时随模型启动参数带上。 */
const ModelRef = Schema.Struct({
  vendor: Schema.NonEmptyString,
  instanceId: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  options: Schema.optional(Schema.Array(ProviderOptionSelection)),
});
export type ModelRef = typeof ModelRef.Type;

export const CandidateReport = Schema.Struct({
  summary: Schema.NonEmptyString,
  commit: Schema.optional(Schema.String),
});
export type CandidateReport = typeof CandidateReport.Type;

export const JudgeReport = Schema.Struct({
  scores: Schema.Array(
    Schema.Struct({
      /** 评审者看到的候选编号，如 candidate-0。 */
      candidate: Schema.String,
      score: Schema.Number,
      reason: Schema.String,
    }),
  ),
});
export type JudgeReport = typeof JudgeReport.Type;

const ArenaPayload = Schema.Struct({
  task: Schema.NonEmptyString,
  /** 只交给评审者的评分标准。 */
  rubric: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  project: Schema.NonEmptyString,
  baseRef: Schema.NonEmptyString,
  runtimeMode: RuntimeMode,
  candidates: Schema.Array(ModelRef).check(Schema.isMinLength(1)),
  judge: ModelRef,
});
export type ArenaPayload = typeof ArenaPayload.Type;

export const ArenaResult = Schema.Struct({
  task: Schema.String,
  candidates: Schema.Array(
    Schema.Struct({
      index: Schema.Number,
      vendor: Schema.String,
      outcome: Schema.Literals(["completed", "dropped"]),
      summary: Schema.optional(Schema.String),
      commit: Schema.optional(Schema.String),
      score: Schema.optional(Schema.Number),
      reason: Schema.optional(Schema.String),
    }),
  ),
  winner: Schema.optional(
    Schema.Struct({
      index: Schema.Number,
      vendor: Schema.String,
      commit: Schema.optional(Schema.String),
    }),
  ),
  verdict: Verdict,
  note: Schema.optional(Schema.String),
});
export type ArenaResult = typeof ArenaResult.Type;

/** 候选只拿到任务；评分标准刻意不在此函数的入参里。 */
export const candidateBrief = (task: string): string =>
  [
    "Implement this task in your worktree. Commit your work.",
    'Return JSON: { "summary": "<what you changed and why>", "commit": "<sha>" }.',
    "",
    task,
  ].join("\n");

/** 评审者拿到匿名候选与完整评分标准；拿不到候选的原始指令。 */
export const judgeBrief = (
  task: string,
  rubric: ReadonlyArray<string>,
  candidates: ReadonlyArray<{
    readonly id: string;
    readonly summary: string;
    readonly commit?: string;
  }>,
): string =>
  [
    "You are the judge of an arena. Score each candidate against the rubric below.",
    `Task: ${task}`,
    "Inspect a candidate's commit with `git show <sha>`; the worktrees share this repository.",
    "Rubric:",
    ...rubric.map((criterion, index) => `${index + 1}. ${criterion}`),
    "Candidates:",
    ...candidates.map(
      (candidate) =>
        `${candidate.id}: ${candidate.summary}${candidate.commit === undefined ? "" : ` (commit ${candidate.commit})`}`,
    ),
    'Return JSON: { "scores": [{ "candidate", "score", "reason" }] }. Score every candidate.',
  ].join("\n\n");

export interface ArenaCandidateInput {
  readonly index: number;
  readonly candidate: ModelRef;
  readonly brief: string;
}

export interface ArenaJudgeInput {
  readonly task: string;
  readonly rubric: ReadonlyArray<string>;
  readonly candidates: ReadonlyArray<{
    readonly id: string;
    readonly summary: string;
    readonly commit?: string;
  }>;
}

/** 假的代理实现可以替换这两个函数；workflow 主体只依赖它。 */
export interface ArenaExecutor<R = never> {
  readonly candidate: (
    input: ArenaCandidateInput,
  ) => Effect.Effect<CandidateReport | undefined, never, R>;
  readonly judge: (input: ArenaJudgeInput) => Effect.Effect<JudgeReport | undefined, never, R>;
}

const candidateId = (index: number): string => `candidate-${index}`;

interface ArenaCandidateOut {
  readonly index: number;
  readonly vendor: string;
  readonly outcome: "completed" | "dropped";
  readonly summary?: string;
  readonly commit?: string;
  readonly score?: number;
  readonly reason?: string;
}

/** 候选的启动参数；每个候选拿到自己的 worktree，且不高于调用方模式。 */
const candidateOptions = (payload: ArenaPayload, candidate: ModelRef, brief: string) => ({
  project: payload.project,
  workspace: { type: "worktree" as const, baseRef: payload.baseRef },
  runtimeMode: payload.runtimeMode,
  model: {
    instanceId: candidate.instanceId,
    model: candidate.model,
    ...(candidate.options === undefined ? {} : { options: candidate.options }),
  },
  brief,
  returns: CandidateReport,
});

const judgeOptions = (payload: ArenaPayload, brief: string) => ({
  project: payload.project,
  runtimeMode: payload.runtimeMode,
  model: {
    instanceId: payload.judge.instanceId,
    model: payload.judge.model,
    ...(payload.judge.options === undefined ? {} : { options: payload.judge.options }),
  },
  brief,
  returns: JudgeReport,
});

const realExecutor = (payload: ArenaPayload): ArenaExecutor<InRun> => ({
  candidate: (input) =>
    agent
      .try(`candidate/${input.index}`, candidateOptions(payload, input.candidate, input.brief))
      .pipe(Effect.map((result) => (result.outcome === "done" ? result.value : undefined))),
  judge: (input) =>
    agent
      .try("judge", judgeOptions(payload, judgeBrief(input.task, input.rubric, input.candidates)))
      .pipe(Effect.map((result) => (result.outcome === "done" ? result.value : undefined))),
});

/** 跑一场 arena；掉线的候选按 N-1 交给评审，缺失的结果绝不被当成通过。 */
export const runArena = Effect.fn("arena.run")(function* <R>(
  payload: ArenaPayload,
  executor: ArenaExecutor<R>,
) {
  const produced = yield* Effect.forEach(
    payload.candidates,
    (candidate, index) =>
      executor.candidate({ index, candidate, brief: candidateBrief(payload.task) }),
    { concurrency: 4 },
  );
  interface Entry {
    readonly index: number;
    readonly vendor: string;
    readonly report: CandidateReport | undefined;
  }
  const entries: ReadonlyArray<Entry> = payload.candidates.map((candidate, index) => ({
    index,
    vendor: candidate.vendor,
    report: produced[index],
  }));
  const completed = entries.filter(
    (entry): entry is Entry & { readonly report: CandidateReport } => entry.report !== undefined,
  );
  const judged =
    completed.length === 0
      ? undefined
      : yield* executor.judge({
          task: payload.task,
          rubric: payload.rubric,
          candidates: completed.map((entry) => ({
            id: candidateId(entry.index),
            summary: entry.report.summary,
            ...(entry.report.commit === undefined ? {} : { commit: entry.report.commit }),
          })),
        });
  const scoreOf = (
    index: number,
  ): { readonly score: number; readonly reason: string } | undefined => {
    const id = candidateId(index);
    return judged?.scores.find((score) => score.candidate === id);
  };
  const candidates: ReadonlyArray<ArenaCandidateOut> = entries.map((entry) => {
    const score = entry.report === undefined ? undefined : scoreOf(entry.index);
    return {
      index: entry.index,
      vendor: entry.vendor,
      outcome: entry.report === undefined ? ("dropped" as const) : ("completed" as const),
      ...(entry.report === undefined ? { reason: "The candidate did not return a result." } : {}),
      ...(entry.report === undefined ? {} : { summary: entry.report.summary }),
      ...(entry.report?.commit === undefined ? {} : { commit: entry.report.commit }),
      ...(score === undefined ? {} : { score: score.score, reason: score.reason }),
    };
  });
  type ScoredCandidate = ArenaCandidateOut & { readonly score: number };
  const scored: ReadonlyArray<ScoredCandidate> = candidates.filter(
    (candidate): candidate is ScoredCandidate =>
      candidate.outcome === "completed" && candidate.score !== undefined,
  );
  const top = scored.reduce<ScoredCandidate | undefined>(
    (best, candidate) =>
      best === undefined || candidate.score > best.score
        ? candidate
        : candidate.score === best.score && candidate.index < best.index
          ? candidate
          : best,
    undefined,
  );
  // 评审漏掉任一完成的候选都是缺口：残缺排名不能当作结论，也不能据此交接获胜提交。
  const unscored = completed.length - scored.length;
  const note =
    completed.length === 0
      ? "Every candidate dropped out."
      : scored.length === 0
        ? "The judge did not score any candidate."
        : unscored > 0
          ? `The judge did not score ${unscored} of the ${completed.length} completed candidates.`
          : undefined;
  const gap = completed.length > 0 && unscored > 0;
  return {
    task: payload.task,
    candidates,
    ...(top === undefined || gap
      ? {}
      : {
          winner: {
            index: top.index,
            vendor: top.vendor,
            ...(top.commit === undefined ? {} : { commit: top.commit }),
          },
        }),
    verdict: top === undefined || gap ? "INCONCLUSIVE" : "VERIFIED",
    ...(note === undefined ? {} : { note }),
  } satisfies ArenaResult;
});

export const arena = workflow(
  "arena",
  {
    version: 1,
    payload: ArenaPayload,
    returns: ArenaResult,
  },
  (payload) => runArena(payload, realExecutor(payload)),
);
