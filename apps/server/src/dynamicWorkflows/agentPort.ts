/**
 * 职责：把动态 workflow 运行时的 agent() 接到 T4 子线程：启动、等待结构化结果、按信号停止。
 * 边界：只通过 WorkflowAgents 服务进出线程域；不执行脚本，也不让脚本影响审批。
 * 不变量：子线程运行模式恒等于发起线程的模式（I32）；结构化校验最多尝试 maxSchemaAttempts 次；
 *          停止信号到达后先中断子线程再把这次调用按 null 返回。
 */
import { isRuntimeModeAbove, type RuntimeMode } from "@t4tools/contracts";
import type {
  AgentOptions,
  AgentOutcome,
  AgentPort,
  AgentRequest,
  AgentUsage,
  JsonValue,
} from "@t4tools/dynamic-workflow/hooks";
import { validateJsonSchema } from "@t4tools/dynamic-workflow/schemaCheck";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import type {
  AgentLaunch,
  AgentModel,
  AgentResult,
  WorkflowAgents as WorkflowAgentsService,
} from "../workflows/WorkflowAgents.ts";
import * as Result from "effect/Result";

export const MAX_SCHEMA_ATTEMPTS = 5;

type Agents = WorkflowAgentsService["Service"];

export interface AgentPortHooks {
  /** 子线程启动后登记，供停止时逐个中断。 */
  readonly childStarted?: (threadId: string, turnId: string) => void;
  readonly childEnded?: (threadId: string) => void;
  /** 模型解析不到时的旁白行，例如 `opts.model` 在该 provider 实例里没有对应。 */
  readonly note?: (message: string) => void;
}

export interface AgentPortOptions {
  readonly agents: Agents;
  readonly runId: string;
  readonly runName: string;
  readonly projectId: string;
  readonly parentThreadId: string;
  /** 发起线程的运行模式；每个子线程至多用它，不会更高（I32）。 */
  readonly runtimeMode: RuntimeMode;
  readonly model: AgentModel;
  readonly hooks?: AgentPortHooks;
  readonly maxSchemaAttempts?: number;
  /** 发起线程的分支，作为 `isolation: "worktree"` 的 baseRef；没有分支时用 HEAD。 */
  readonly branch?: string | null | undefined;
}

/** 运行模式封顶；导出给属性测试断言，也提醒调用方这里没有“更高”的入口。 */
export const cappedRuntimeMode = (parent: RuntimeMode, requested?: RuntimeMode): RuntimeMode => {
  if (requested === undefined) return parent;
  return isRuntimeModeAbove(requested, parent) ? parent : requested;
};

const usageOf = (result: AgentResult): AgentUsage | undefined => {
  const usage = result.usage;
  if (usage === undefined) return undefined;
  const inputTokens = usage.inputTokens;
  const outputTokens = usage.outputTokens;
  const totalTokens =
    inputTokens === undefined && outputTokens === undefined
      ? undefined
      : (inputTokens ?? 0) + (outputTokens ?? 0);
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
  };
};

const waitForAbort = (signal: AbortSignal): Effect.Effect<"aborted"> =>
  Effect.callback<"aborted">((resume) => {
    if (signal.aborted) {
      resume(Effect.succeed("aborted"));
      return;
    }
    const onAbort = () => resume(Effect.succeed("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

const schemaOf = (options: AgentOptions): Readonly<Record<string, Schema.Json>> | undefined =>
  options.schema === undefined
    ? undefined
    : (options.schema as unknown as Readonly<Record<string, Schema.Json>>);

const correctionPrompt = (misfit: string): string =>
  misfit.length === 0
    ? "Your turn ended without an accepted result. Do not redo the work: call `t4_submit_output` now with the result of what you did."
    : `The result you submitted does not fit: ${misfit}\nDo not redo the work: call \`t4_submit_output\` again with a corrected result.`;

export const makeAgentPort = (options: AgentPortOptions): AgentPort => {
  const attempts = Math.max(1, options.maxSchemaAttempts ?? MAX_SCHEMA_ATTEMPTS);
  let sequence = 0;

  const runAttempt = async (request: AgentRequest): Promise<AgentOutcome> => {
    sequence += 1;
    const { agents, hooks } = options;
    const schema = schemaOf(request.options);
    let prompt = request.prompt;
    let thread: { readonly threadId: string; readonly turnId: string } | undefined;
    let agentModel: AgentModel | undefined =
      request.options.model === undefined
        ? options.model
        : { instanceId: options.model.instanceId, model: request.options.model };
    let modelFallback = false;
    let lastMisfit = "";
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (request.signal.aborted) return { status: "null", reason: "workflow run stopped" };
      const launch: AgentLaunch | undefined =
        attempt > 0
          ? undefined
          : request.options.isolation === "worktree"
            ? {
                workspace: { type: "worktree", baseRef: options.branch ?? "HEAD" },
                runtimeMode: options.runtimeMode,
              }
            : { workspace: { type: "root" }, runtimeMode: options.runtimeMode };
      const started = await Effect.runPromise(
        Effect.result(
          agents.start({
            // A correction is a new message on the same thread, so it needs its own key.
            key: `${options.runId}/agent/${sequence}${attempt === 0 ? "" : `/correct/${attempt}`}`,
            origin: {
              runId: options.runId,
              workflow: `dynamic:${options.runName}`,
              step: `agent:${sequence}`,
            },
            title: `${options.runName}: ${request.options.label ?? request.options.phase ?? "agent"}`,
            prompt,
            outputSchema: schema,
            model: agentModel,
            project: options.projectId,
            environment: undefined,
            thread: thread?.threadId,
            launch,
          }),
        ),
      );
      if (Result.isFailure(started)) {
        if (!modelFallback && request.options.model !== undefined) {
          // 3.7 对齐表：解析不到时回退到线程模型并在旁白行说明。
          modelFallback = true;
          agentModel = options.model;
          hooks?.note?.(
            `Model ${request.options.model} could not be resolved on this thread's provider; using the thread's model.`,
          );
          attempt -= 1;
          continue;
        }
        return { status: "error", message: started.failure.message };
      }
      const turn = started.success;
      thread = { threadId: turn.threadId, turnId: turn.turnId };
      hooks?.childStarted?.(turn.threadId, turn.turnId);
      const settled = await Effect.runPromise(
        Effect.raceFirst(
          agents.result(turn).pipe(
            Effect.map((result) => ({ tag: "result" as const, result })),
            Effect.result,
          ),
          waitForAbort(request.signal),
        ),
      );
      if (settled === "aborted") {
        // Stop the child before reporting this call null: a stopped run leaves nothing running.
        await Effect.runPromise(
          agents
            .interrupt({ threadId: turn.threadId, turnId: turn.turnId })
            .pipe(Effect.retry({ times: 2 }), Effect.ignore),
        );
        hooks?.childEnded?.(turn.threadId);
        return { status: "null", reason: "workflow run stopped" };
      }
      if (Result.isFailure(settled)) {
        hooks?.childEnded?.(turn.threadId);
        return { status: "error", message: settled.failure.message };
      }
      const result = settled.success.result;
      const usage = usageOf(result);
      if (result.ending === "stopped") {
        hooks?.childEnded?.(turn.threadId);
        return {
          status: "null",
          reason: `its turn was stopped: ${result.detail}`,
          ...(usage === undefined ? {} : { usage }),
        };
      }
      if (result.ending === "failed") {
        hooks?.childEnded?.(turn.threadId);
        return {
          status: "error",
          message: `its turn failed: ${result.detail}`,
          ...(usage === undefined ? {} : { usage }),
        };
      }
      if (schema === undefined) {
        hooks?.childEnded?.(turn.threadId);
        return { status: "ok", value: result.reply, ...(usage === undefined ? {} : { usage }) };
      }
      if (result.output !== undefined) {
        const validation = validateJsonSchema(
          request.options.schema as JsonValue,
          result.output as JsonValue,
        );
        if (validation.valid) {
          hooks?.childEnded?.(turn.threadId);
          return {
            status: "ok",
            value: result.output as JsonValue,
            ...(usage === undefined ? {} : { usage }),
          };
        }
        lastMisfit = validation.reason ?? "result does not match the schema";
      } else {
        lastMisfit = "the agent did not return a result";
      }
      prompt = correctionPrompt(lastMisfit);
    }
    if (thread !== undefined) hooks?.childEnded?.(thread.threadId);
    return {
      status: "error",
      message: `agent output did not fit its schema after ${attempts} attempts: ${lastMisfit}`,
    };
  };

  return { agent: (request) => runAttempt(request) };
};
