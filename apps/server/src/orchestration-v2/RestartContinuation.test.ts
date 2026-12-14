// 职责：RestartContinuation 熔断边界回归与模型属性测试。
// 边界：直接测试导出的纯边界判定，不启动服务或写数据库。
// 核心不变量：续跑链与进程丢失计数都在达到上限（>=）时熔断，模型与真实判定始终一致。
import { assert, it } from "@effect/vitest";
import * as fc from "fast-check";

import { MAX_CONTINUATION_CHAIN, restartContinuationChainExceeded } from "./RestartContinuation.ts";

it("blocks the restart continuation once the process-loss count reaches the boundary", () => {
  assert.isFalse(
    restartContinuationChainExceeded({
      chainLength: 0,
      processLossCount: MAX_CONTINUATION_CHAIN - 1,
    }),
  );
  assert.isTrue(
    restartContinuationChainExceeded({
      chainLength: 0,
      processLossCount: MAX_CONTINUATION_CHAIN,
    }),
  );
  assert.isTrue(
    restartContinuationChainExceeded({
      chainLength: 0,
      processLossCount: MAX_CONTINUATION_CHAIN + 1,
    }),
  );
  assert.isTrue(
    restartContinuationChainExceeded({
      chainLength: MAX_CONTINUATION_CHAIN,
    }),
  );
});

interface ChainModel {
  attempts: number;
  blocked: boolean;
}

interface ChainReal {
  chainLength: number;
  processLossCount?: number;
  blocked: boolean;
}

const restartCommand = (mode: "process-loss" | "chain"): fc.Command<ChainModel, ChainReal> => ({
  check: () => true,
  run: (model, real) => {
    model.attempts += 1;
    if (mode === "process-loss") real.processLossCount = model.attempts;
    else real.chainLength = model.attempts;
    const actual = restartContinuationChainExceeded({
      chainLength: real.chainLength,
      ...(real.processLossCount === undefined ? {} : { processLossCount: real.processLossCount }),
    });
    const expected = model.attempts >= MAX_CONTINUATION_CHAIN;
    assert.equal(actual, expected);
    model.blocked = expected;
    real.blocked = actual;
  },
  toString: () => `restart(${mode})`,
});

const commandsFor = (mode: "process-loss" | "chain") =>
  fc.commands([fc.constant(restartCommand(mode))], { maxCommands: 6 });

it("∀ restart sequences: the modelRun chain stops exactly at the shared threshold", () => {
  fc.assert(
    fc.property(commandsFor("process-loss"), (commands) => {
      fc.modelRun(
        () => ({
          model: { attempts: 0, blocked: false },
          real: { chainLength: 0, processLossCount: 0, blocked: false },
        }),
        commands,
      );
    }),
    { numRuns: 20, seed: 7 },
  );
  fc.assert(
    fc.property(commandsFor("chain"), (commands) => {
      fc.modelRun(
        () => ({
          model: { attempts: 0, blocked: false },
          real: { chainLength: 0, blocked: false },
        }),
        commands,
      );
    }),
    { numRuns: 20, seed: 11 },
  );
});
