// 职责：守护画布工具的权限与说法：规划模式不能改，结果未知时不说成没改，画布没开时说清怎么办。
// 边界：桥用替身，窗口与回执由 CanvasBridge.test.ts 覆盖。
// 不变量：被拒绝的修改从未到达画布。
import { expect, it } from "@effect/vitest";
import {
  type CanvasAgentAction,
  type CanvasAgentOutcome,
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  type ProviderInteractionMode,
  ThreadId,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/ai";

import * as CanvasBridge from "../../CanvasBridge.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as CanvasHandlers from "./handlers.ts";
import { CanvasToolkit } from "./tools.ts";

const threadId = ThreadId.make("canvas-thread");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("canvas-environment"),
  requestNamespace: "canvas-session",
  thread: {
    threadId,
    providerSessionId: "canvas-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};
const runId = RunId.make("canvas-run");
const snapshot = { revision: "rev-2", totalDurationMs: 0, cards: [], otherAssets: [] };
const edit = {
  revision: "rev-1",
  operations: [{ op: "remove_card", cardId: "card-1" }],
} as const;

const call = Effect.fnUntraced(function* (
  tool: "canvas_read" | "canvas_edit",
  answer: Effect.Effect<
    CanvasAgentOutcome,
    CanvasBridge.CanvasNotOpenError | CanvasBridge.CanvasAnswerLostError
  >,
  interactionMode: ProviderInteractionMode = "default",
) {
  const asked: Array<CanvasAgentAction> = [];
  const runs: Array<RunId | undefined> = [];
  const layer = McpToolAccess.HandlersLayer.layer(CanvasHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        McpToolAccessTestkit.makeLiveThreadsLayer((id) =>
          McpToolAccessTestkit.liveThreadShell(id, { interactionMode, activeRunId: runId }),
        ),
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        Layer.succeed(CanvasBridge.CanvasBridge, {
          subscribe: () => Stream.empty,
          report: () => Effect.void,
          isOpen: () => true,
          offersTools: () => true,
          request: (_threadId, action, run) =>
            Effect.suspend(() => {
              asked.push(action);
              runs.push(run);
              return answer;
            }),
        }),
      ),
    ),
  );
  const result = yield* Effect.gen(function* () {
    const toolkit = yield* CanvasToolkit;
    const parts = yield* toolkit
      .handle(tool, (tool === "canvas_edit" ? edit : {}) as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return parts.at(-1)?.result as { readonly code?: string; readonly message?: string };
  }).pipe(Effect.provide(layer));
  return { asked, runs, result };
});

it.effect("lets a planning thread read the canvas and never edit it", () =>
  Effect.gen(function* () {
    const done = Effect.succeed({ status: "done", snapshot } as const);
    const refused = yield* call("canvas_edit", done, "plan");
    expect(refused.result.code).toBe("capability_denied");
    expect(refused.asked).toEqual([]);
    expect((yield* call("canvas_read", done, "plan")).result).toEqual(snapshot);
    const allowed = yield* call("canvas_edit", done);
    expect(allowed.asked).toEqual([{ type: "edit", ...edit }]);
    expect(allowed.runs).toEqual([runId]);
    expect(allowed.result).toEqual(snapshot);
  }),
);

it.effect("offers reading before the canvas was ever opened, and editing only after", () =>
  Effect.gen(function* () {
    const listed = (caller: McpInvocationContext.McpInvocationScope) =>
      Effect.sync(() =>
        Object.values(CanvasToolkit.tools)
          .filter((tool) =>
            Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen)?.({} as never),
          )
          .map((tool) => tool.name),
      ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, caller));
    expect(yield* listed(scope)).toEqual(["canvas_read"]);
    expect(yield* listed({ ...scope, canvasOffered: true })).toEqual([
      "canvas_read",
      "canvas_edit",
    ]);
    expect(yield* listed({ ...scope, thread: undefined, canvasOffered: true })).toEqual([]);
  }),
);

it.effect("tells a change that did not happen from one that may have", () =>
  Effect.gen(function* () {
    const message = (outcome: Parameters<typeof call>[1]) =>
      call("canvas_edit", outcome).pipe(Effect.map(({ result }) => result.message));
    expect(yield* message(Effect.fail(new CanvasBridge.CanvasNotOpenError({ threadId })))).toMatch(
      /nothing was read or changed.*switch this thread to Canvas.*end your turn/,
    );
    expect(
      yield* message(Effect.fail(new CanvasBridge.CanvasAnswerLostError({ threadId }))),
    ).toMatch(/may or may not have been made.*canvas_read/);
    expect(yield* message(Effect.succeed({ status: "changed", snapshot }))).toMatch(
      /nothing was changed.*"revision":"rev-2"/,
    );
    expect(
      yield* message(Effect.succeed({ status: "refused", operation: 2, reason: "Too long." })),
    ).toBe("Operation 2 cannot be done, so nothing was changed. Too long.");
  }),
);
