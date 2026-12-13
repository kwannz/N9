// 职责：用假代理守住 arena：评分标准不进候选指令，候选掉线按 N-1 继续。
// 边界：不启动 workflow 引擎、不建 worktree、不发模型请求；只调用 runArena 与纯函数。
// 核心不变量：候选指令只含任务；掉线候选不阻止其余候选评分；无结果时 INCONCLUSIVE。

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  type ArenaExecutor,
  type ArenaJudgeInput,
  type ArenaPayload,
  type CandidateReport,
  candidateBrief,
  judgeBrief,
  runArena,
} from "./arena.ts";

const MODELS = [
  { vendor: "anthropic", instanceId: "claude", model: "sonnet" },
  { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
  { vendor: "openai", instanceId: "codex", model: "gpt" },
];

const JUDGE = { vendor: "anthropic", instanceId: "claude", model: "opus" };

const payload = (overrides: Partial<ArenaPayload> = {}): ArenaPayload => ({
  task: "Make the thread list render 1,000 threads without dropping frames.",
  rubric: ["keeps scrolling at 60fps", "adds no new dependency"],
  project: "project-1",
  baseRef: "origin/main",
  runtimeMode: "approval-required",
  candidates: MODELS,
  judge: JUDGE,
  ...overrides,
});

const fake = (
  reports: ReadonlyArray<CandidateReport | undefined>,
  scores: ReadonlyArray<{
    readonly candidate: string;
    readonly score: number;
    readonly reason: string;
  }>,
) => {
  const calls: {
    readonly briefs: Array<string>;
    readonly judged: Array<ArenaJudgeInput>;
  } = { briefs: [], judged: [] };
  const executor: ArenaExecutor = {
    candidate: (input) => {
      calls.briefs.push(input.brief);
      return Effect.succeed(reports[input.index]);
    },
    judge: (input) => {
      calls.judged.push(input);
      return Effect.succeed({ scores: [...scores] });
    },
  };
  return { executor, calls };
};

it.effect("the rubric never appears in a candidate's brief", () =>
  Effect.gen(function* () {
    const input = payload();
    const { executor, calls } = fake(
      [{ summary: "virtualized", commit: "aaa" }],
      [{ candidate: "candidate-0", score: 8, reason: "fast" }],
    );
    yield* runArena(input, executor);

    assert.strictEqual(calls.briefs.length, input.candidates.length);
    for (const brief of calls.briefs) {
      for (const criterion of input.rubric) {
        assert.notInclude(brief, criterion);
      }
    }
    assert.deepStrictEqual(calls.judged[0]?.rubric, input.rubric);
    assert.include(
      judgeBrief(input.task, input.rubric, [{ id: "candidate-0", summary: "virtualized" }]),
      input.rubric[0]!,
    );
    assert.notInclude(candidateBrief(input.task), input.rubric[0]!);
  }),
);

it.effect("continues with N-1 when a candidate drops out", () =>
  Effect.gen(function* () {
    const { executor, calls } = fake(
      [
        { summary: "virtualized list", commit: "aaa" },
        undefined,
        { summary: "windowed list", commit: "ccc" },
      ],
      [
        { candidate: "candidate-2", score: 9, reason: "simpler" },
        { candidate: "candidate-0", score: 7, reason: "faster" },
      ],
    );
    const result = yield* runArena(payload(), executor);

    assert.deepStrictEqual(
      result.candidates.map((candidate) => [candidate.index, candidate.outcome]),
      [
        [0, "completed"],
        [1, "dropped"],
        [2, "completed"],
      ],
    );
    assert.deepStrictEqual(
      calls.judged[0]?.candidates.map((candidate) => candidate.id),
      ["candidate-0", "candidate-2"],
    );
    assert.deepStrictEqual(result.winner, {
      index: 2,
      vendor: "openai",
      commit: "ccc",
    });
    assert.strictEqual(result.verdict, "VERIFIED");
  }),
);

it.effect("is INCONCLUSIVE when every candidate drops out", () =>
  Effect.gen(function* () {
    const { executor, calls } = fake([undefined, undefined, undefined], []);
    const result = yield* runArena(payload(), executor);

    assert.strictEqual(result.verdict, "INCONCLUSIVE");
    assert.strictEqual(result.winner, undefined);
    assert.strictEqual(calls.judged.length, 0);
    assert.strictEqual(result.note, "Every candidate dropped out.");
  }),
);

it.effect("does not declare a winner when the judge leaves completed candidates unscored", () =>
  Effect.gen(function* () {
    const { executor } = fake(
      [
        { summary: "virtualized list", commit: "aaa" },
        { summary: "windowed list", commit: "bbb" },
        { summary: "paged list", commit: "ccc" },
      ],
      [{ candidate: "candidate-0", score: 5, reason: "only one scored" }],
    );
    const result = yield* runArena(payload(), executor);

    // 残缺的排名是缺口：即使有一条分数，也不能据此交接获胜提交。
    assert.strictEqual(result.verdict, "INCONCLUSIVE");
    assert.strictEqual(result.winner, undefined);
    assert.include(result.note ?? "", "2 of the 3");
    assert.deepStrictEqual(
      result.candidates.map((candidate) => [candidate.index, candidate.outcome, candidate.score]),
      [
        [0, "completed", 5],
        [1, "completed", undefined],
        [2, "completed", undefined],
      ],
    );
  }),
);
