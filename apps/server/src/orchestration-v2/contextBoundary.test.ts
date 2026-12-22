// 职责：验证线程上下文边界（最近一次有效的 /clear 运行）的判定。
// 边界：只测 contextBoundary.ts 的纯函数，不访问数据库；SQL 版判定由 McpAppModelContext.test.ts 覆盖。
// 不变量：已回滚的运行无论位置如何，都不改变上下文边界。

import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as fc from "fast-check";

import { contextBoundaryOrdinal, turnItemsSinceContextBoundary } from "./contextBoundary.ts";

const now = DateTime.makeUnsafe("2026-12-16T00:00:00.000Z");
const instanceId = ProviderInstanceId.make("claude");

function run(
  ordinal: number,
  status: OrchestrationV2Run["status"],
  freshContext?: boolean,
): OrchestrationV2Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    threadId: ThreadId.make("thread-1"),
    ordinal,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "claude-haiku-5-5" },
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
    ...(freshContext === undefined ? {} : { freshContext }),
  };
}

describe("contextBoundaryOrdinal", () => {
  it("ignores a /clear run that Edit from here rolled back", () => {
    const projection = {
      runs: [run(1, "rolled_back"), run(2, "rolled_back", true), run(3, "running")],
      turnItems: [],
    };

    assert.strictEqual(contextBoundaryOrdinal(projection), 0);
    assert.strictEqual(turnItemsSinceContextBoundary(projection).boundary, 0);
  });

  it("property: rolled-back runs never change the boundary", () => {
    let rolledBackLatestClear = 0;
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            status: fc.constantFrom("completed", "rolled_back", "queued", "running"),
            clear: fc.boolean(),
          }),
          { maxLength: 8 },
        ),
        (specs) => {
          const runs = specs.map(({ status, clear }, index) => run(index + 1, status, clear));
          const remaining = runs.filter(({ status }) => status !== "rolled_back");
          if (runs.findLast(({ freshContext }) => freshContext)?.status === "rolled_back") {
            rolledBackLatestClear += 1;
          }
          assert.strictEqual(
            contextBoundaryOrdinal({ runs, turnItems: [] }),
            contextBoundaryOrdinal({ runs: remaining, turnItems: [] }),
          );
        },
      ),
      { seed: 57_398 },
    );
    assert.isAbove(rolledBackLatestClear, 0);
  });
});
