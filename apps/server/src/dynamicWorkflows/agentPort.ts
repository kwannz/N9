/**
 * 职责：把动态 workflow 运行时的 agent() 接到 T4 子线程：启动、停滞重来、用量上限等待、结构化结果。
 * 边界：只通过 WorkflowAgents 服务进出线程域；不执行脚本，也不让脚本影响审批。
 * 不变量：子线程运行模式恒等于发起线程的模式（I32）；停滞最多重来 5 次；用量上限最多等两次；
 *          结构化校验最多尝试 maxSchemaAttempts 次；停止信号到达后先中断子线程再按 null 返回。
 */
import { RuntimeMode, isRuntimeModeAbove } from "@t4tools/contracts";
import type {
  AgentOptions,
  AgentOutcome,
  AgentPort,
  AgentRequest,
  AgentUsage,
  JsonValue,
} from "@t4tools/dynamic-workflow/hooks";
import { validateJsonSchema } from "@t4tools/dynamic-workflow/schemaCheck";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import type {
  AgentModel,
  AgentResult,
  WorkflowAgents as WorkflowAgentsService,
} from "../workflows/WorkflowAgents.ts";
import {
  resolveStallWindow,
  stallExhaustedDetail,
  stallFailureMessage,
  superviseStall,
  type StallAttempt,
  type StallProbe,
} from "./stall.ts";
import type { StaggerGate } from "./stagger.ts";
import type { UsageLimitFailure, UsageLimitGate } from "./usageLimit.ts";

export const MAX_SCHEMA_ATTEMPTS = 5;

type Agents = WorkflowAgentsService["Service"];

/** 一次已经启动的子线程回合；停滞探针与用量上限探测都以它为坐标。 */
export interface StartedTurn {
  readonly threadId: string;
  readonly turnId: string;
}

export interface AgentPortStallOptions {
  /** 覆盖 3.7 登记的默认窗口；`agent()` 的 `opts.stallMs` 优先。 */
  readonly windowMs?: number;
  readonly maxRestarts?: number;
  readonly intervalMs?: number;
  readonly probe: (turn: StartedTurn) => Effect.Effect<StallProbe>;
}

export interface AgentPortUsageLimitOptions {
  readonly gate: UsageLimitGate;
  /** 只把 provider 明确归类的 usage_limit 当成上限；读不到线程状态时返回 undefined。 */
  readonly detect: (turn: StartedTurn) => Effect.Effect<UsageLimitFailure | undefined>;
}

export interface AgentPortHooks {
  /** 子线程启动后登记，供停止时逐个中断；请求让投影把子线程接到对应的代理行。 */
  readonly childStarted?: (threadId: string, turnId: string, request: AgentRequest) => void;
  readonly childEnded?: (threadId: string) => void;
  /** 模型解析不到或代理重来时的旁白行。 */
  readonly note?: (message: string) => void;
  readonly onAgentRetry?: (event: {
    readonly attempt: number;
    readonly reason: "stalled" | "usage_limit";
  }) => void;
}

export interface AgentPortOptions {
  readonly agents: Agents;
  readonly runId: string;
  readonly runName: string;
  readonly projectId: string;
  readonly parentThreadId: string;
  /**
   * Per-port key namespace. A restart gets its own port whose sequence restarts at 1, so without
   * this the derived key would collide with the first run's and reuse its thread/turn.
   */
  readonly keyNamespace?: string;
  /** 发起线程的运行模式；每个子线程至多用它，不会更高（I32）。 */
  readonly runtimeMode: RuntimeMode;
  readonly model: AgentModel;
  readonly hooks?: AgentPortHooks;
  readonly maxSchemaAttempts?: number;
  /** 发起线程的分支，作为 `isolation: "worktree"` 的 baseRef；没有分支时用 HEAD。 */
  readonly branch?: string | null | undefined;
  readonly stall?: AgentPortStallOptions;
  readonly usageLimit?: AgentPortUsageLimitOptions;
  readonly stagger?: StaggerGate;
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

export const correctionPrompt = (misfit: string): string =>
  misfit.length === 0
    ? "Your turn ended without an accepted result. Do not redo the work: call `t4_submit_output` now with the result of what you did."
    : `The result you submitted does not fit: ${misfit}\nDo not redo the work: call \`t4_submit_output\` again with a corrected result.`;

const safeHook = (operation: () => void): void => {
  try {
    operation();
  } catch {
    // 观察者不得破坏代理调用。
  }
};

type UsageSettlement = { readonly usage?: AgentUsage };

type TurnSettlement =
  | ({
      readonly kind: "ok";
      readonly threadId: string;
      readonly value: JsonValue;
      readonly output: JsonValue | undefined;
    } & UsageSettlement)
  | ({
      readonly kind: "null";
      readonly threadId: string;
      readonly reason?: string;
    } & UsageSettlement)
  | ({
      readonly kind: "error";
      readonly threadId: string;
      readonly message: string;
    } & UsageSettlement)
  | ({
      readonly kind: "usage-limit";
      readonly threadId: string;
      readonly failure: UsageLimitFailure;
    } & UsageSettlement)
  | { readonly kind: "aborted" };

type FinalSettlement =
  | Exclude<TurnSettlement, { readonly kind: "usage-limit" }>
  | { readonly kind: "stall-exhausted"; readonly attempts: number; readonly windowMs: number };

/** 监督循环返回的结算：正常终态、停滞耗尽，或交给用量上限闸门的 usage-limit。 */
type SupervisedSettlement =
  | FinalSettlement
  | Extract<TurnSettlement, { readonly kind: "usage-limit" }>;

type StartOutcome =
  | { readonly kind: "started"; readonly turn: StartedTurn }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "aborted" };

const usageFields = (usage: AgentUsage | undefined): UsageSettlement =>
  usage === undefined ? {} : { usage };

export const makeAgentPort = (options: AgentPortOptions): AgentPort => {
  const attempts = Math.max(1, options.maxSchemaAttempts ?? MAX_SCHEMA_ATTEMPTS);
  const endedChildren = new Set<string>();
  let sequence = 0;

  const endChild = (turn: StartedTurn): void => {
    if (endedChildren.has(turn.threadId)) return;
    endedChildren.add(turn.threadId);
    safeHook(() => options.hooks?.childEnded?.(turn.threadId));
  };

  const interruptTurn = Effect.fn("agentPort.interruptTurn")(function* (
    turn: StartedTurn,
  ): Effect.fn.Return<void> {
    yield* options.agents
      .interrupt({ threadId: turn.threadId, turnId: turn.turnId })
      .pipe(Effect.retry({ times: 2 }), Effect.ignore);
    yield* Effect.sync(() => endChild(turn));
  });

  const classifyTurn = Effect.fn("agentPort.classifyTurn")(function* (
    request: AgentRequest,
    turn: StartedTurn,
    result: AgentResult,
  ): Effect.fn.Return<TurnSettlement> {
    const usage = usageOf(result);
    if (result.ending === "stopped") {
      return {
        kind: "null" as const,
        threadId: turn.threadId,
        reason: `its turn was stopped: ${result.detail}`,
        ...usageFields(usage),
      };
    }
    if (result.ending === "failed") {
      const limit =
        options.usageLimit === undefined
          ? undefined
          : yield* options.usageLimit.detect(turn).pipe(Effect.orElseSucceed(() => undefined));
      if (limit !== undefined) {
        return {
          kind: "usage-limit" as const,
          threadId: turn.threadId,
          failure: limit,
          ...usageFields(usage),
        };
      }
      return {
        kind: "error" as const,
        threadId: turn.threadId,
        message:
          stallFailureMessage("error", `its turn failed: ${result.detail}`) +
          lineSuffix(request.line),
        ...usageFields(usage),
      };
    }
    if (schemaOf(request.options) === undefined) {
      return {
        kind: "ok" as const,
        threadId: turn.threadId,
        value: result.reply,
        output: undefined,
        ...usageFields(usage),
      };
    }
    const output = result.output as JsonValue | undefined;
    return {
      kind: "ok" as const,
      threadId: turn.threadId,
      value: output ?? result.reply,
      output,
      ...usageFields(usage),
    };
  });

  const waitForTurn = (request: AgentRequest, turn: StartedTurn): Effect.Effect<TurnSettlement> =>
    Effect.raceFirst(
      options.agents.result(turn).pipe(
        Effect.flatMap((result) => classifyTurn(request, turn, result)),
        Effect.catch((error) =>
          Effect.succeed({
            kind: "error" as const,
            threadId: turn.threadId,
            message: stallFailureMessage("error", error.message) + lineSuffix(request.line),
          }),
        ),
        Effect.ensuring(Effect.sync(() => endChild(turn))),
        Effect.onInterrupt(() => interruptTurn(turn)),
      ),
      waitForAbort(request.signal).pipe(Effect.map(() => ({ kind: "aborted" as const }))),
    );

  const startTurn = Effect.fn("agentPort.startTurn")(function* (input: {
    readonly request: AgentRequest;
    readonly prompt: string;
    readonly sequenceId: number;
    readonly correction: number;
    readonly retry: number;
    readonly threadId: string | undefined;
  }): Effect.fn.Return<StartOutcome> {
    let agentModel: AgentModel | undefined =
      input.request.options.model === undefined
        ? options.model
        : { instanceId: options.model.instanceId, model: input.request.options.model };
    // 脚本可以请求更宽的模式，但永远被发起线程的上限截住（I32）；非法值按未请求处理。
    const requestedMode = input.request.options.runtimeMode;
    const scriptMode =
      typeof requestedMode === "string" &&
      (RuntimeMode.literals as ReadonlyArray<string>).includes(requestedMode)
        ? (requestedMode as RuntimeMode)
        : undefined;
    const runtimeMode = cappedRuntimeMode(options.runtimeMode, scriptMode);
    let modelFallback = false;
    while (true) {
      if (input.request.signal.aborted) return { kind: "aborted" as const };
      const launch =
        input.threadId !== undefined
          ? undefined
          : input.request.options.isolation === "worktree"
            ? {
                workspace: { type: "worktree" as const, baseRef: options.branch ?? "HEAD" },
                runtimeMode,
              }
            : { workspace: { type: "root" as const }, runtimeMode };
      const portPrefix =
        options.keyNamespace === undefined
          ? `${options.runId}/agent`
          : `${options.runId}/${options.keyNamespace}/agent`;
      const started = yield* Effect.result(
        options.agents.start({
          // A correction or restart is a new turn, so each needs its own key.
          key: `${portPrefix}/${input.sequenceId}${
            input.correction === 0 ? "" : `/correct/${input.correction}`
          }${input.retry === 0 ? "" : `/retry/${input.retry}`}`,
          origin: {
            runId: options.runId,
            workflow: `dynamic:${options.runName}`,
            step: `agent:${input.sequenceId}`,
          },
          title: `${options.runName}: ${input.request.options.label ?? input.request.options.phase ?? "agent"}${
            input.retry === 0 ? "" : ` (retry ${input.retry})`
          }`,
          prompt: input.prompt,
          outputSchema: schemaOf(input.request.options),
          model: agentModel,
          project: options.projectId,
          environment: undefined,
          thread: input.threadId,
          launch,
        }),
      );
      if (Result.isSuccess(started)) return { kind: "started" as const, turn: started.success };
      if (!modelFallback && input.request.options.model !== undefined) {
        // 3.7 对齐表：解析不到时回退到线程模型并在旁白行说明。
        modelFallback = true;
        agentModel = options.model;
        safeHook(() =>
          options.hooks?.note?.(
            `Model ${input.request.options.model} could not be resolved on this thread's provider; using the thread's model.`,
          ),
        );
        continue;
      }
      return { kind: "error" as const, message: started.failure.message };
    }
  });

  const runWithResilience = (input: {
    readonly request: AgentRequest;
    readonly prompt: string;
    readonly sequenceId: number;
    readonly correction: number;
    readonly continuation: string | undefined;
  }): Effect.Effect<FinalSettlement> => {
    let restarts = 0;
    let continuation = input.continuation;

    const startAttempt = Effect.fn("agentPort.startAttempt")(function* (
      attemptRestarts: number,
    ): Effect.fn.Return<StallAttempt<TurnSettlement>> {
      const started = yield* startTurn({
        request: input.request,
        prompt: input.prompt,
        sequenceId: input.sequenceId,
        correction: input.correction,
        retry: restarts,
        threadId: attemptRestarts === 0 ? continuation : undefined,
      });
      if (started.kind === "aborted") {
        return {
          run: Effect.succeed<TurnSettlement>({ kind: "aborted" as const }),
          probe: Effect.succeed({ activity: true, waitingOnTool: false }),
        };
      }
      if (started.kind === "error") {
        return {
          run: Effect.succeed<TurnSettlement>({
            kind: "error" as const,
            threadId: "",
            message: stallFailureMessage("error", started.message) + lineSuffix(input.request.line),
          }),
          probe: Effect.succeed({ activity: true, waitingOnTool: false }),
        };
      }
      safeHook(() =>
        options.hooks?.childStarted?.(started.turn.threadId, started.turn.turnId, input.request),
      );
      return {
        run: waitForTurn(input.request, started.turn),
        probe:
          options.stall?.probe(started.turn) ??
          Effect.succeed({ activity: true, waitingOnTool: false }),
      };
    });

    const handleUsageLimit = (
      outcome: Extract<TurnSettlement, { readonly kind: "usage-limit" }>,
    ): Effect.Effect<FinalSettlement | undefined> => {
      if (options.usageLimit === undefined) {
        return Effect.succeed({
          kind: "error" as const,
          threadId: outcome.threadId,
          message: stallFailureMessage(
            "usage_limit",
            "this run cannot wait for a usage limit reset",
          ),
          ...usageFields(outcome.usage),
        });
      }
      const gate = options.usageLimit.gate;
      return Effect.gen(function* () {
        const waited = yield* Effect.raceFirst(
          gate
            .enter(outcome.failure)
            .pipe(Effect.map((decision) => ({ kind: "decision" as const, decision }))),
          waitForAbort(input.request.signal).pipe(Effect.map(() => ({ kind: "aborted" as const }))),
        );
        if (waited.kind === "aborted") return { kind: "aborted" as const };
        if (waited.decision.kind === "fail") {
          return {
            kind: "error" as const,
            threadId: outcome.threadId,
            message: stallFailureMessage("usage_limit", waited.decision.reason),
            ...usageFields(outcome.usage),
          };
        }
        restarts += 1;
        continuation = undefined;
        safeHook(() => options.hooks?.onAgentRetry?.({ attempt: restarts, reason: "usage_limit" }));
        return undefined;
      });
    };

    const windowMs = resolveStallWindow(input.request.options.stallMs ?? options.stall?.windowMs);
    const supervise = Effect.fn("agentPort.supervise")(
      function* (): Effect.fn.Return<SupervisedSettlement> {
        if (options.stall === undefined || windowMs === 0) {
          const started = yield* startAttempt(0);
          return yield* started.run;
        }
        const supervised = yield* superviseStall({
          windowMs,
          ...(options.stall.maxRestarts === undefined
            ? {}
            : { maxRestarts: options.stall.maxRestarts }),
          ...(options.stall.intervalMs === undefined
            ? {}
            : { intervalMs: options.stall.intervalMs }),
          startAttempt: (attemptRestarts) => startAttempt(attemptRestarts),
          onStall: ({ attempt }) =>
            Effect.sync(() => {
              restarts += 1;
              safeHook(() => options.hooks?.onAgentRetry?.({ attempt, reason: "stalled" }));
              safeHook(() =>
                options.hooks?.note?.(
                  `An agent produced nothing for ${windowMs} ms; restarting it (attempt ${attempt}).`,
                ),
              );
            }),
        });
        if (supervised.kind === "exhausted") {
          return {
            kind: "stall-exhausted" as const,
            attempts: supervised.attempts,
            windowMs,
          };
        }
        return supervised.value;
      },
    );

    return Effect.gen(function* () {
      while (true) {
        const settled = yield* supervise();
        if (settled.kind !== "usage-limit") return settled;
        const limited = yield* handleUsageLimit(settled);
        if (limited !== undefined) return limited;
      }
    });
  };

  const runAgent = Effect.fn("agentPort.runAgent")(function* (
    request: AgentRequest,
  ): Effect.fn.Return<AgentOutcome> {
    sequence += 1;
    const sequenceId = sequence;
    const schema = schemaOf(request.options);
    let prompt = request.prompt;
    let correction = 0;
    let continuation: string | undefined;
    let lastMisfit = "";
    while (correction < attempts) {
      if (options.stagger !== undefined) {
        const delay = options.stagger.schedule(prompt, yield* Clock.currentTimeMillis);
        if (delay > 0) {
          const aborted = yield* Effect.raceFirst(
            Effect.sleep(Duration.millis(delay)).pipe(Effect.as(false)),
            waitForAbort(request.signal).pipe(Effect.as(true)),
          );
          if (aborted) return { status: "null", reason: "workflow run stopped" };
        }
      }
      const settled = yield* runWithResilience({
        request,
        prompt,
        sequenceId,
        correction,
        continuation,
      });
      if (settled.kind === "aborted") return { status: "null", reason: "workflow run stopped" };
      if (settled.kind === "stall-exhausted") {
        return {
          status: "error",
          message: stallFailureMessage(
            "stalled",
            stallExhaustedDetail(settled.attempts, settled.windowMs),
          ),
        };
      }
      if (settled.kind === "error") {
        return {
          status: "error",
          message: settled.message,
          ...usageFields(settled.usage),
        };
      }
      if (settled.kind === "null") {
        return {
          status: "null",
          ...(settled.reason === undefined ? {} : { reason: settled.reason }),
          ...usageFields(settled.usage),
        };
      }
      if (schema === undefined) {
        return { status: "ok", value: settled.value, ...usageFields(settled.usage) };
      }
      const validation =
        settled.output === undefined
          ? { valid: false as const, reason: "the agent did not return a result" }
          : validateJsonSchema(request.options.schema as JsonValue, settled.output);
      if (validation.valid) {
        return {
          status: "ok",
          value: settled.output as JsonValue,
          ...usageFields(settled.usage),
        };
      }
      lastMisfit = validation.reason ?? "result does not match the schema";
      prompt = correctionPrompt(lastMisfit);
      correction += 1;
      continuation = settled.threadId === "" ? undefined : settled.threadId;
    }
    return {
      status: "error",
      message: `agent output did not fit its schema after ${attempts} attempts: ${lastMisfit}`,
    };
  });

  return {
    agent: (request) => Effect.runPromise(runAgent(request)),
  };
};

const lineSuffix = (line: number): string => (line > 0 ? ` (script line ${line})` : "");
