// 职责：把 canvas_read / canvas_edit 转给 CanvasBridge，并把每种结果说成 Agent 能照做的话。
// 边界：只作用于调用者自己的线程；画板规则由页面判断，这里不重复。
// 不变量：规划模式的线程不能修改；结果未知时如实说明并要求先重新读取，不当作失败或成功。
import {
  type CanvasAgentAction,
  CanvasSnapshot,
  OrchestratorMcpFailure,
  type RunId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as CanvasBridge from "../../CanvasBridge.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { CanvasToolkit } from "./tools.ts";

const encodeSnapshot = Schema.encodeSync(Schema.fromJsonString(CanvasSnapshot));

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const runOnCanvas = Effect.fn("CanvasToolkit.runOnCanvas")(function* (
  action: CanvasAgentAction,
  runId?: RunId,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const { thread } = yield* McpInvocationContext.requireThreadScope(scope, `canvas_${action.type}`);
  const canvas = yield* CanvasBridge.CanvasBridge;
  const outcome = yield* canvas.request(thread.threadId, action, runId).pipe(
    Effect.catchTags({
      CanvasNotOpenError: () =>
        Effect.fail(
          failure(
            "The canvas is not open, so nothing was read or changed. Only the user can open it, and no other tool, file or thread reaches it. Ask them to switch this thread to Canvas, then end your turn.",
          ),
        ),
      CanvasAnswerLostError: () =>
        Effect.fail(
          failure(
            action.type === "read"
              ? "The window showing the canvas did not answer. Try again, or ask the user whether the canvas is still open."
              : "The window showing the canvas did not answer, so the change may or may not have been made. Call canvas_read and check before you change anything again.",
          ),
        ),
    }),
  );
  switch (outcome.status) {
    case "done":
      return outcome.snapshot;
    case "changed":
      return yield* failure(
        `The canvas has changed since that revision, so nothing was changed. This is it now; redo the edit against its revision: ${encodeSnapshot(outcome.snapshot)}`,
      );
    case "refused":
      return yield* failure(
        `Operation ${outcome.operation} cannot be done, so nothing was changed. ${outcome.reason}`,
      );
  }
});

export const layer = McpToolAccess.toLayer(CanvasToolkit, {
  canvas_read: McpToolAccess.readsAsCaller(() => runOnCanvas({ type: "read" })),
  canvas_edit: McpToolAccess.actsAsCaller(({ revision, operations }) =>
    Effect.gen(function* () {
      const { caller, limits } = yield* loadCaller();
      if (limits.interactionMode === "plan") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "This thread is in plan mode, which changes nothing. Describe the canvas changes in the plan instead.",
        });
      }
      return yield* runOnCanvas(
        { type: "edit", revision, operations },
        caller?.activeRunId ?? undefined,
      );
    }),
  ),
});
