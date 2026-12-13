// 职责：用假代理守住 swarm：缺提交号或方法的结果丢弃并重派一次，再缺记缺口。
// 边界：不启动 workflow 引擎、不建 worktree、不发模型请求；只调用 runSwarm 与纯函数。
// 核心不变量：每个切片至多两次派发；有缺口时整轮 INCONCLUSIVE，缺口绝不算通过。

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  type SwarmExecutor,
  type SwarmPayload,
  type SwarmWorkerInput,
  type WorkerOutcome,
  runSwarm,
  swarm,
  workerOptions,
} from "./swarm.ts";

const payload = (overrides: Partial<SwarmPayload> = {}): SwarmPayload => ({
  task: "Add dependency filtering to the issue list.",
  project: "project-1",
  baseRef: "origin/main",
  runtimeMode: "approval-required",
  worker: { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
  slices: [{ id: "filter", brief: "Only return issues whose blockers are closed." }],
  ...overrides,
});

const fake = (outcomes: ReadonlyArray<WorkerOutcome | undefined>) => {
  const calls: Array<SwarmWorkerInput> = [];
  const executor: SwarmExecutor = {
    worker: (input) => {
      calls.push(input);
      return Effect.succeed(outcomes[input.attempt] ?? { report: undefined });
    },
  };
  return { executor, calls };
};

it.effect("re-dispatches once when the first result has no commit", () =>
  Effect.gen(function* () {
    const { executor, calls } = fake([
      { report: { method: "pnpm test issues" }, thread: { threadId: "thread-1" } },
      { report: { commit: "abc", method: "pnpm test issues" } },
    ]);
    const result = yield* runSwarm(payload(), executor);

    assert.deepStrictEqual(
      calls.map((call) => call.attempt),
      [0, 1],
    );
    assert.strictEqual(calls[1]?.thread?.threadId, "thread-1");
    assert.include(calls[1]?.brief ?? "", "had no commit");
    assert.deepStrictEqual(result.slices, [
      {
        id: "filter",
        status: "done",
        attempts: 2,
        commit: "abc",
        method: "pnpm test issues",
      },
    ]);
    assert.deepStrictEqual(result.gaps, []);
    assert.strictEqual(result.verdict, "VERIFIED");
  }),
);

it.effect("records a gap when both attempts miss the method, and the gap is not a pass", () =>
  Effect.gen(function* () {
    const { executor, calls } = fake([
      { report: { commit: "abc" } },
      { report: { commit: "def" } },
    ]);
    const result = yield* runSwarm(payload(), executor);

    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(result.gaps, ["filter"]);
    assert.strictEqual(result.slices[0]?.status, "gap");
    assert.strictEqual(result.slices[0]?.attempts, 2);
    assert.include(result.slices[0]?.reason ?? "", "method");
    assert.strictEqual(result.verdict, "INCONCLUSIVE");
  }),
);

it.effect("does not re-dispatch a complete result", () =>
  Effect.gen(function* () {
    const { executor, calls } = fake([{ report: { commit: "abc", method: "pnpm test issues" } }]);
    const result = yield* runSwarm(payload(), executor);

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(result.slices[0]?.status, "done");
    assert.strictEqual(result.slices[0]?.attempts, 1);
    assert.strictEqual(result.verdict, "VERIFIED");
  }),
);

it.effect("re-dispatches after a failed attempt and accepts the second result", () =>
  Effect.gen(function* () {
    const { executor, calls } = fake([
      undefined,
      { report: { commit: "abc", method: "pnpm test issues" } },
    ]);
    const result = yield* runSwarm(payload(), executor);

    assert.deepStrictEqual(
      calls.map((call) => call.attempt),
      [0, 1],
    );
    assert.strictEqual(result.slices[0]?.status, "done");
    assert.strictEqual(result.slices[0]?.attempts, 2);
    assert.strictEqual(result.verdict, "VERIFIED");
  }),
);

it("keeps every worker at or below the caller's runtime mode", () => {
  const input = payload({ runtimeMode: "auto" });
  const options = workerOptions(input, "Do the slice.");
  assert.strictEqual(options.runtimeMode, "auto");
  assert.deepStrictEqual(options.workspace, { type: "worktree", baseRef: "origin/main" });
});

it("rejects duplicate slice ids instead of wedging the run on a duplicate step name", () => {
  const decode = Schema.decodeUnknownExit(swarm.payload);
  const duplicate = decode(
    payload({
      slices: [
        { id: "x", brief: "a" },
        { id: "x", brief: "b" },
      ],
    }),
  );
  assert.isTrue(Exit.isFailure(duplicate));
  // 唯一 id 的载荷仍然可启动。
  assert.isTrue(
    Exit.isSuccess(
      decode(
        payload({
          slices: [
            { id: "x", brief: "a" },
            { id: "y", brief: "b" },
          ],
        }),
      ),
    ),
  );
});
