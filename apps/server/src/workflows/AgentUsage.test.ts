// 职责：验证 agent 步骤的用量聚合只汇总 provider 回合记录里真实上报的数字。
// 边界：纯函数测试，不触碰数据库或线程投影。
// 不变量：缺失的字段必须省略而不是写成 0；本地命令的计数不算模型用量。
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { agentUsageOf } from "./WorkflowAgents.ts";

const complete = {
  usageStatus: "complete" as const,
  usageScope: "main_agent" as const,
  hasSubagents: false,
  inputTokens: 100,
  outputTokens: 20,
  cachedInputTokens: 40,
  cacheCreationTokens: 7,
  reasoningTokens: 5,
};

const partial = {
  usageStatus: "partial" as const,
  usageScope: "main_agent" as const,
  hasSubagents: false,
  inputTokens: 30,
};

it.effect("reports no usage when provider turns recorded none", () =>
  Effect.sync(() => {
    assert.isUndefined(agentUsageOf([]));
    assert.isUndefined(agentUsageOf([{}]));
  }),
);

it.effect("sums what provider turns reported and omits what they did not", () =>
  Effect.sync(() => {
    const usage = agentUsageOf([{ turnTokenUsage: complete }, { turnTokenUsage: partial }, {}]);
    assert.deepEqual(usage, {
      turns: 2,
      inputTokens: 130,
      outputTokens: 20,
      cachedInputTokens: 40,
      cacheCreationTokens: 7,
      reasoningTokens: 5,
    });
  }),
);

it.effect("never turns an unreported count into zero", () =>
  Effect.sync(() => {
    const usage = agentUsageOf([{ turnTokenUsage: partial }]);
    assert.deepEqual(usage, { turns: 1, inputTokens: 30 });
  }),
);

it.effect("falls back to the older token usage a provider turn carries", () =>
  Effect.sync(() => {
    const usage = agentUsageOf([
      {
        tokenUsage: {
          usedTokens: 100,
          inputTokens: 80,
          cachedInputTokens: 10,
          outputTokens: 9,
          reasoningOutputTokens: 3,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    ]);
    assert.deepEqual(usage, {
      turns: 1,
      inputTokens: 80,
      cachedInputTokens: 10,
      outputTokens: 9,
      reasoningTokens: 3,
    });
  }),
);

it.effect("leaves out a local command's counters, which are not model work", () =>
  Effect.sync(() => {
    assert.isUndefined(agentUsageOf([{ turnTokenUsage: { ...complete, localCommand: true } }]));
  }),
);
