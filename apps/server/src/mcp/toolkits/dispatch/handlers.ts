// 职责：把 dispatch MCP 工具调用映射到 DispatchService，并从服务端调用线程解析 worker 身份。
// 边界：不接受参数伪造 threadId/lease；错误以 DispatchError/OrchestratorMcpFailure 返回。
import { type DispatchError } from "@n9tools/contracts";
import * as Effect from "effect/Effect";

import * as DispatchService from "../../../dispatch/DispatchService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DispatchToolkit } from "./tools.ts";

const withDispatch = Effect.fn("DispatchHandlers.withDispatch")(function* <A>(
  operation: string,
  run: (
    service: DispatchService.DispatchService["Service"],
    threadId: import("@n9tools/contracts").ThreadId,
  ) => Effect.Effect<A, DispatchError>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, operation);
  const service = yield* DispatchService.DispatchService;
  return yield* run(service, threadScope.thread.threadId);
});

const handlers = {
  ctx_read_input: McpToolAccess.readsAsCaller((input) =>
    withDispatch("ctx_read_input", (service, threadId) =>
      service.readInput({
        threadId,
        pointer: input.pointer,
        ...(input.offset === undefined ? {} : { offset: input.offset }),
      }),
    ),
  ),
  dispatch_report: McpToolAccess.readsAsCaller((input) =>
    withDispatch("dispatch_report", (service, threadId) =>
      service
        .workerReport({
          threadId,
          outcome: input.outcome,
          ...(input.artifact === undefined ? {} : { artifact: input.artifact }),
          ...(input.expectedDigest === undefined ? {} : { expectedDigest: input.expectedDigest }),
        })
        .pipe(Effect.as({ accepted: true as const })),
    ),
  ),
  dispatch_ask: McpToolAccess.readsAsCaller((input) =>
    withDispatch("dispatch_ask", (service, threadId) =>
      service
        .workerAsk({
          threadId,
          question: input.question,
          ...(input.decision === undefined ? {} : { decision: input.decision }),
          ...(input.user === undefined ? {} : { user: input.user }),
        })
        .pipe(Effect.as({ accepted: true as const })),
    ),
  ),
  dispatch_progress: McpToolAccess.readsAsCaller((input) =>
    withDispatch("dispatch_progress", (service, threadId) =>
      service
        .workerProgress({ threadId, body: input.body })
        .pipe(Effect.as({ accepted: true as const })),
    ),
  ),
  dispatch_wait: McpToolAccess.readsAsCaller((input) =>
    withDispatch("dispatch_wait", (service, threadId) =>
      service
        .workerWait({
          threadId,
          wait: input.wait,
          provider: input.provider,
          resource: input.resource,
          digest: input.digest,
          ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
        })
        .pipe(Effect.as({ accepted: true as const })),
    ),
  ),
  dispatch_signal: McpToolAccess.readsAsCaller((input) =>
    withDispatch("dispatch_signal", (service, threadId) =>
      service
        .workerSignal({
          threadId,
          wait: input.wait,
          provider: input.provider,
          resource: input.resource,
          digest: input.digest,
        })
        .pipe(Effect.as({ accepted: true as const })),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof DispatchToolkit.tools>;

export const layer = McpToolAccess.toLayer(DispatchToolkit, handlers);
