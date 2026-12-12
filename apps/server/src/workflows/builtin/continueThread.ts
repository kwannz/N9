// 职责：内置「续接既有线程」workflow，按 { thread: { threadId } } 让该线程产出结构化结果。
// 边界：只依赖 workflow/agent 原语；由 WorkflowRuntime 作为只读内置定义加载，用户不能顶替同名同版本。
// 不变量：不新建线程、不改线程配置，只向既有 threadId 追加一个带 outputSchema 的回合。
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { workflow } from "../workflow.ts";
import { agent } from "../workflowAgent.ts";

/** What the continued thread must submit: a JSON object saying what it did. */
const ContinuedReport = Schema.Struct({ summary: Schema.String });

export const continueThread = workflow(
  "continue-thread",
  {
    version: 1,
    payload: Schema.Struct({ thread: Schema.Struct({ threadId: Schema.String }) }),
    returns: ContinuedReport,
  },
  (payload) =>
    Effect.gen(function* () {
      const continued = yield* agent("continue", {
        thread: { threadId: payload.thread.threadId },
        brief:
          "Continue the work in this thread. When you are done, call `t4_submit_output` with a JSON object whose `summary` says what you did.",
        returns: ContinuedReport,
      });
      return continued.value;
    }),
);
