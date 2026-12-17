// 职责：把 n9_dynamic_workflow 的调用转成 DynamicWorkflowService 的启动/续跑，并返回作者指南。
// 边界：不执行脚本、不读取脚本路径；路径与预检规则全部由服务负责（scriptPath 优先于 script）。
// 不变量：非线程、子代理或准入未通过的调用一律拒绝；guide 调用不产生运行。

import { OrchestratorMcpFailure, type ThreadId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";

import * as DynamicWorkflowService from "../../../dynamicWorkflows/DynamicWorkflowService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DYNAMIC_WORKFLOW_GUIDE } from "./guide.ts";
import { DynamicWorkflowToolkit } from "./tools.ts";

/**
 * P75-8: the model-visible error text this handler writes itself, registered by
 * modelVisibleSurface.ts. The handler reads these constants so the snapshot cannot drift.
 */
export const DYNAMIC_WORKFLOW_HANDLER_ERROR_MESSAGES = {
  unavailable:
    "Dynamic workflows are unavailable in this thread. They need Settings → Labs → Workflows, and an N9 Harness model that passed the C11 admission test.",
  resumeFromAnotherThread:
    "A resume can only continue a run started from the same thread; pass `thread` for that thread.",
  resultFromAnotherThread: "A result can only be read from the thread that started the run.",
  missingArguments:
    "Give `script`, `scriptPath`, a saved `name`, or `resumeFromRunId`; call with `guide: true` to read the authoring guide.",
} as const;

const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: DYNAMIC_WORKFLOW_HANDLER_ERROR_MESSAGES.unavailable,
  });

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const toFailure = (
  error: DynamicWorkflowService.DynamicWorkflowFailure,
): OrchestratorMcpFailure => {
  const code: OrchestratorMcpFailure["code"] =
    error.reason === "disabled"
      ? "capability_denied"
      : error.reason === "thread-not-found"
        ? "thread_not_found"
        : error.reason === "not-found"
          ? "run_not_found"
          : error.reason === "nothing-to-resume" ||
              error.reason === "already-running" ||
              error.reason === "approval-not-pending"
            ? "invalid_request"
            : error.reason === "unsupported"
              ? "orchestration_error"
              : "invalid_request";
  return new OrchestratorMcpFailure({ code, message: error.message });
};

/** 调用前置检查：线程、非子代理、准入通过。可见性注解只是发现，调用仍在这里拦住。 */
const requireAdmission = Effect.fn("dynamicWorkflow.requireAdmission")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const thread = yield* McpInvocationContext.requireThreadScope(scope, "n9_dynamic_workflow");
  if (scope.thread?.subagent === true || scope.dynamicWorkflows !== true) {
    return yield* unavailable();
  }
  return thread;
});

/** 目标线程：参数显式给出的线程，否则调用线程。 */
const targetThread = (input: { readonly thread?: ThreadId | undefined }, calling: ThreadId) =>
  input.thread ?? calling;

const handlers = {
  n9_dynamic_workflow: McpToolAccess.either(
    // The guide and result reads keep read-only clients and plan mode working.
    (input) => input.guide === true || input.getRunId !== undefined,
    McpToolAccess.readsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* requireAdmission();
        if (input.guide === true) return { guide: DYNAMIC_WORKFLOW_GUIDE };
        const service = yield* DynamicWorkflowService.DynamicWorkflowService;
        const calling = scope.thread.threadId;
        if (input.thread !== undefined && input.thread !== calling) {
          return yield* invalid(DYNAMIC_WORKFLOW_HANDLER_ERROR_MESSAGES.resultFromAnotherThread);
        }
        const detail = yield* service
          .get({ runId: input.getRunId as string })
          .pipe(Effect.mapError(toFailure));
        if (detail.run.parentThreadId !== calling) {
          return yield* invalid(DYNAMIC_WORKFLOW_HANDLER_ERROR_MESSAGES.resultFromAnotherThread);
        }
        return {
          runId: detail.run.runId,
          status: detail.run.status,
          ...(detail.run.result === undefined ? {} : { result: detail.run.result }),
          ...(detail.run.error === undefined ? {} : { error: detail.run.error }),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.thread],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* requireAdmission();
          const service = yield* DynamicWorkflowService.DynamicWorkflowService;
          const calling = scope.thread.threadId;
          const target = targetThread(input, calling);

          if (input.resumeFromRunId !== undefined) {
            const detail = yield* service
              .get({ runId: input.resumeFromRunId })
              .pipe(Effect.mapError(toFailure));
            if (detail.run.parentThreadId !== target) {
              return yield* invalid(
                DYNAMIC_WORKFLOW_HANDLER_ERROR_MESSAGES.resumeFromAnotherThread,
              );
            }
            const resumed = yield* service
              .resume({
                runId: input.resumeFromRunId,
                ...(input.script === undefined ? {} : { script: input.script }),
                ...(input.scriptPath === undefined ? {} : { scriptPath: input.scriptPath }),
              })
              .pipe(Effect.mapError(toFailure));
            return resumed;
          }

          if (
            input.script === undefined &&
            input.scriptPath === undefined &&
            input.name === undefined
          ) {
            return yield* invalid(DYNAMIC_WORKFLOW_HANDLER_ERROR_MESSAGES.missingArguments);
          }
          const started = yield* service
            .start({
              parentThreadId: target,
              // scriptPath wins over script; the service re-checks this ordering.
              ...(input.scriptPath === undefined ? {} : { scriptPath: input.scriptPath }),
              ...(input.scriptPath === undefined && input.script !== undefined
                ? { script: input.script }
                : {}),
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.args === undefined ? {} : { args: input.args }),
            })
            .pipe(Effect.mapError(toFailure));
          return started;
        }),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof DynamicWorkflowToolkit.tools>;

export const layer = McpToolAccess.toLayer(DynamicWorkflowToolkit, handlers);
