/**
 * 职责：把动态 workflow 的 agent() 接到 N9 子线程：启动、停滞重来、用量上限、结构化结果。
 * 边界：只经 WorkflowAgents 进出线程域；不执行脚本，也不让脚本影响审批。
 * 不变量：子线程模式封顶于发起线程（I32）；停滞最多重来 5 次；结构化校验最多 maxSchemaAttempts 次；
 *          effort 仅在模型声明该档位时下发，agentType 未解析时绝不启动子线程。
 */
import { RuntimeMode, isRuntimeModeAbove } from "@n9tools/contracts";
import type {
  OrchestrationV2ProviderFailureClass,
  ProviderOptionDescriptor,
} from "@n9tools/contracts";
import type {
  AgentOptions,
  AgentOutcome,
  AgentPort,
  AgentRequest,
  AgentUsage,
  JsonValue,
} from "@n9tools/dynamic-workflow/hooks";
import { validateJsonSchema } from "@n9tools/dynamic-workflow/schemaCheck";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import type {
  AgentLink,
  AgentModel,
  AgentReport,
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

const MAX_SCHEMA_ATTEMPTS = 5;

/**
 * 3.7 `agent()` 行：被跳过或遇到终端性 API 错误返回 null。`unknown` 可能是宿主故障，
 * 保持 error；`usage_limit` 由用量上限闸门处理（等两次后仍是 error）。
 */
const TERMINAL_PROVIDER_FAILURES: ReadonlySet<OrchestrationV2ProviderFailureClass> = new Set([
  "provider_error",
  "permission_error",
  "validation_error",
  "transport_error",
]);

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

/** 用户按下的原位暂停：在飞代理的纠正/停滞/用量上限重试不得在暂停期间再建子线程。 */
export interface AgentPortPauseOptions {
  readonly isPaused: () => boolean;
  /** 等到用户继续（或运行停止）为止；停止由请求 signal 打断。 */
  readonly waitForResume: () => Effect.Effect<void>;
}

/** 目标模型声明的选项描述符；用于判断 `opts.effort` 是否被该模型支持（3.7 对齐表）。 */
export interface AgentModelCatalog {
  readonly optionDescriptors: (
    model: AgentModel,
  ) => Effect.Effect<ReadonlyArray<ProviderOptionDescriptor> | undefined>;
}

/** `.claude/agents/<name>.md` 的定义：正文作为子线程提示词前缀，model 按 opts.model 规则解析。 */
export interface AgentTypeDefinition {
  readonly name: string;
  readonly body: string;
  readonly model?: string | undefined;
  /** 文件里的工具限制；N9 目前没有能强制执行它的 provider，因此这类类型直接失败。 */
  readonly toolRestrictions?: ReadonlyArray<string> | undefined;
}

/** 从项目/工作树读取代理类型；服务边界负责文件系统，端口只按名称解析。 */
export interface AgentTypeRegistry {
  readonly resolve: (name: string) => Effect.Effect<AgentTypeDefinition | undefined>;
}

export interface AgentPortHooks {
  /** 子线程启动后登记，供停止时逐个中断；请求让投影把子线程接到对应的代理行。 */
  readonly childStarted?: (threadId: string, turnId: string, request: AgentRequest) => void;
  /** 只在回合确认到终态后触发；中断后超时未确认的子线程不会触发。 */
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
  /** 发起线程所属的机器关联；它的代理随该关联一起失效。 */
  readonly link?: AgentLink | undefined;
  /**
   * Per-port key namespace. A restart gets its own port whose sequence restarts at 1, so without
   * this the derived key would collide with the first run's and reuse its thread/turn.
   */
  readonly keyNamespace?: string;
  /** 发起线程的运行模式；每个子线程至多用它，不会更高（I32）。 */
  readonly runtimeMode: RuntimeMode;
  readonly model: AgentModel;
  /** 目标模型的选项描述符；缺省视为「未声明」，`opts.effort` 会被忽略并说明。 */
  readonly modelCatalog?: AgentModelCatalog;
  /** 代理类型解析；缺省时只有缺省与 `general-purpose` 可用。 */
  readonly agentTypes?: AgentTypeRegistry;
  readonly hooks?: AgentPortHooks;
  readonly maxSchemaAttempts?: number;
  /** 发起线程的分支，作为 `isolation: "worktree"` 的 baseRef；没有分支时用 HEAD。 */
  readonly branch?: string | null | undefined;
  readonly stall?: AgentPortStallOptions;
  readonly usageLimit?: AgentPortUsageLimitOptions;
  readonly stagger?: StaggerGate;
  readonly pause?: AgentPortPauseOptions;
  /** 发送中断后等子回合终态的上限；缺省 10 s（测试可缩短，不改变生产语义）。 */
  readonly interruptSettleMs?: number;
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
  // `{ turns: n }` means provider turns existed but none reported token counts. Absent is not
  // zero (AgentReport): treating it as a reported 0 would mark the budget as ever reported and
  // silently disable the run's +N cap instead of letting the runtime's fallback kick in.
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
  };
};

/**
 * 合并同一次 agent() 内各回合（schema 纠正、用量上限重试）的用量。只保留最后一次结算会让
 * 预算账本低于实际花费，从而在到顶后仍派得出代理；某字段从未出现时保持缺失，不当作 0。
 */
const sumUsage = (
  total: AgentUsage | undefined,
  usage: AgentUsage | undefined,
): AgentUsage | undefined => {
  if (usage === undefined) return total;
  if (
    usage.inputTokens === undefined &&
    usage.outputTokens === undefined &&
    usage.totalTokens === undefined
  ) {
    return total;
  }
  const tokens = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  const inputTokens =
    total?.inputTokens === undefined && usage.inputTokens === undefined
      ? undefined
      : (total?.inputTokens ?? 0) + (usage.inputTokens ?? 0);
  const outputTokens =
    total?.outputTokens === undefined && usage.outputTokens === undefined
      ? undefined
      : (total?.outputTokens ?? 0) + (usage.outputTokens ?? 0);
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    totalTokens: (total?.totalTokens ?? 0) + tokens,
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
    ? "Your turn ended without an accepted result. Do not redo the work: call `n9_submit_output` now with the result of what you did."
    : `The result you submitted does not fit: ${misfit}\nDo not redo the work: call \`n9_submit_output\` again with a corrected result.`;

/**
 * 解析 `.claude/agents/<name>.md`：去掉可选的 YAML frontmatter，正文作为提示词前缀。
 * frontmatter 只读 `model` 与 `tools`；空正文视为不可用。
 */
export const parseAgentDefinition = (
  name: string,
  source: string,
): AgentTypeDefinition | undefined => {
  const normalized = source.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  let frontmatter = "";
  let body = normalized;
  if (normalized.startsWith("---\n")) {
    const close = normalized.indexOf("\n---", 4);
    if (close !== -1) {
      frontmatter = normalized.slice(4, close);
      const closeLine = normalized.indexOf("\n", close + 4);
      body = closeLine === -1 ? "" : normalized.slice(closeLine + 1);
    }
  }
  const trimmed = body.trim();
  if (trimmed.length === 0) return undefined;
  let model: string | undefined;
  let tools: string[] | undefined;
  for (const line of frontmatter.split("\n")) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim());
    if (match === null) continue;
    const key = match[1]?.toLowerCase();
    const value = (match[2] ?? "").trim().replace(/^["']|["']$/g, "");
    if (value.length === 0) continue;
    if (key === "model") model = value;
    if (key === "tools") {
      tools = value
        .split(",")
        .map((tool) => tool.trim())
        .filter((tool) => tool.length > 0);
    }
  }
  return {
    name,
    body: trimmed,
    ...(model === undefined ? {} : { model }),
    ...(tools === undefined || tools.length === 0 ? {} : { toolRestrictions: tools }),
  };
};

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
  | ({
      readonly kind: "stall-exhausted";
      readonly attempts: number;
      readonly windowMs: number;
    } & UsageSettlement);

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
    // Dedupe per turn, not per thread: a correction continues the same thread with a new turn,
    // and each turn gets its own childStarted. Keying by thread would swallow its end event.
    const key = `${turn.threadId}\u0000${turn.turnId}`;
    if (endedChildren.has(key)) return;
    endedChildren.add(key);
    safeHook(() => options.hooks?.childEnded?.(turn.threadId));
  };

  const INTERRUPT_SETTLE_MS = options.interruptSettleMs ?? 10_000;

  /** `agents.report` 的 usage 是线程形态；换成脚本侧的三字段，缺失的字段不当作 0。 */
  const usageOfReport = (report: AgentReport | undefined): AgentUsage | undefined => {
    const usage = report?.usage;
    if (usage === undefined) return undefined;
    const inputTokens = usage.inputTokens;
    const outputTokens = usage.outputTokens;
    if (inputTokens === undefined && outputTokens === undefined) return undefined;
    return {
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
    };
  };

  /**
   * 被看门狗/停止中断的回合也要记账：中断派发后先有界等 `result` 到终态，再从 `report` 读
   * 该回合自开始以来的用量；读不到就当作没有上报，不虚构 0。
   */
  const readInterruptedUsage = (
    turn: StartedTurn,
    since: string,
  ): Effect.Effect<AgentUsage | undefined> => {
    const report = options.agents.report;
    if (report === undefined) return Effect.undefined;
    return report({ threadId: turn.threadId, since }).pipe(
      Effect.map(usageOfReport),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const interruptTurn = Effect.fn("agentPort.interruptTurn")(function* (
    turn: StartedTurn,
  ): Effect.fn.Return<void> {
    yield* options.agents
      .interrupt({ threadId: turn.threadId, turnId: turn.turnId })
      .pipe(Effect.retry({ times: 2 }), Effect.ignore);
    // 派发中断不等于回合结束：生产实现的 interrupt 立即返回，回合由 EffectWorker 异步收尾。
    // 端口 Promise 必须等到终态，否则 Stop/resume 会在旧回合仍在跑时启动新一代（I31）。
    // 没等到终态就不报 childEnded：运行行要继续记着这个子线程，之后的 stop/resume 才能再收。
    const ended = yield* options.agents.result(turn).pipe(
      Effect.timeoutOption(Duration.millis(INTERRUPT_SETTLE_MS)),
      Effect.map(Option.isSome),
      Effect.orElseSucceed(() => false),
    );
    if (ended) endChild(turn);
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
      // 3.7：被跳过或遇到终端性 API 错误返回 null；宿主故障（停滞、用量上限等）仍是 error。
      const failureClass = result.failureClass;
      if (
        failureClass !== null &&
        failureClass !== undefined &&
        TERMINAL_PROVIDER_FAILURES.has(failureClass)
      ) {
        return {
          kind: "null" as const,
          threadId: turn.threadId,
          reason: `the provider reported a terminal ${failureClass} error: ${result.detail}`,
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

  const waitForTurn = (
    request: AgentRequest,
    turn: StartedTurn,
    onInterrupted: (turn: StartedTurn) => Effect.Effect<void>,
  ): Effect.Effect<TurnSettlement> =>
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
        Effect.tap(() => Effect.sync(() => endChild(turn))),
        Effect.onInterrupt(() => onInterrupted(turn)),
      ),
      waitForAbort(request.signal).pipe(Effect.map(() => ({ kind: "aborted" as const }))),
    );

  /**
   * 3.7 `opts.effort`：目标模型声明了该档位才随模型选项下发；否则忽略并在旁白行说明。
   * `default` 表示不覆盖（Claude 的档位表里它不是一个档位）。
   */
  const applyEffort = Effect.fn("agentPort.applyEffort")(function* (
    model: AgentModel,
    effort: string | undefined,
  ): Effect.fn.Return<AgentModel> {
    if (effort === undefined || effort === "default") return model;
    const descriptors =
      options.modelCatalog === undefined
        ? undefined
        : yield* options.modelCatalog
            .optionDescriptors(model)
            .pipe(Effect.orElseSucceed(() => undefined));
    const descriptor = descriptors?.find((candidate) => candidate.id === "effort");
    const supported =
      descriptor?.type === "select" && descriptor.options.some((option) => option.id === effort);
    if (!supported) {
      safeHook(() =>
        options.hooks?.note?.(
          `Effort ${effort} is not offered by model ${model.model}; ignoring it for this agent.`,
        ),
      );
      return model;
    }
    const selections = Array.isArray(model.options) ? model.options : [];
    return {
      ...model,
      options: [
        ...selections.filter((selection) => selection.id !== "effort"),
        { id: "effort", value: effort },
      ],
    };
  });

  const startTurn = Effect.fn("agentPort.startTurn")(function* (input: {
    readonly request: AgentRequest;
    readonly prompt: string;
    readonly sequenceId: number;
    readonly correction: number;
    readonly retry: number;
    readonly threadId: string | undefined;
    /** 已经处理好脚本 effort 与代理类型 model 的初始模型。 */
    readonly model: AgentModel;
    /** 脚本或代理类型点名的模型；缺省表示直接使用线程模型。 */
    readonly requestedModelName: string | undefined;
  }): Effect.fn.Return<StartOutcome> {
    let agentModel: AgentModel = input.model;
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
          link: options.link,
        }),
      );
      if (Result.isSuccess(started)) return { kind: "started" as const, turn: started.success };
      if (!modelFallback && input.requestedModelName !== undefined) {
        // 3.7 对齐表：解析不到时回退到线程模型并在旁白行说明。
        modelFallback = true;
        agentModel = options.model;
        safeHook(() =>
          options.hooks?.note?.(
            `Model ${input.requestedModelName} could not be resolved on this thread's provider; using the thread's model.`,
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
    readonly model: AgentModel;
    readonly requestedModelName: string | undefined;
  }): Effect.Effect<FinalSettlement> => {
    let restarts = 0;
    let continuation = input.continuation;
    // 被看门狗/停止中断的尝试已经花掉的 token；每次结算与最终值合并后清空，避免重复记账。
    let interruptedUsage: AgentUsage | undefined;
    const takeInterruptedUsage = (): AgentUsage | undefined => {
      const usage = interruptedUsage;
      interruptedUsage = undefined;
      return usage;
    };

    /**
     * 暂停期间不启动任何新回合：首次尝试、纠正、停滞重来与用量上限重试都要经过这里。
     * 用户继续后重新检查（暂停可能立刻再次按下）；停止由请求 signal 打断，返回 aborted。
     */
    const waitWhilePaused = (signal: AbortSignal): Effect.Effect<"running" | "aborted"> => {
      const pause = options.pause;
      if (pause === undefined || !pause.isPaused()) return Effect.succeed("running" as const);
      return Effect.raceFirst(
        pause.waitForResume().pipe(Effect.map(() => "resumed" as const)),
        waitForAbort(signal).pipe(Effect.map(() => "aborted" as const)),
      ).pipe(
        Effect.flatMap((outcome) =>
          outcome === "aborted"
            ? Effect.succeed("aborted" as const)
            : Effect.suspend(() => waitWhilePaused(signal)),
        ),
      );
    };

    const startAttempt = Effect.fn("agentPort.startAttempt")(function* (
      attemptRestarts: number,
    ): Effect.fn.Return<StallAttempt<TurnSettlement>> {
      const pauseGate = yield* waitWhilePaused(input.request.signal);
      if (pauseGate === "aborted") {
        return {
          run: Effect.succeed<TurnSettlement>({ kind: "aborted" as const }),
          probe: Effect.succeed({ activity: true, waitingOnTool: false }),
        };
      }
      const started = yield* startTurn({
        request: input.request,
        prompt: input.prompt,
        sequenceId: input.sequenceId,
        correction: input.correction,
        retry: restarts,
        threadId: attemptRestarts === 0 ? continuation : undefined,
        model: input.model,
        requestedModelName: input.requestedModelName,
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
      const attemptStartedAt = DateTime.formatIso(
        DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
      );
      return {
        run: waitForTurn(input.request, started.turn, (turn) =>
          Effect.gen(function* () {
            yield* interruptTurn(turn);
            const usage = yield* readInterruptedUsage(turn, attemptStartedAt);
            interruptedUsage = sumUsage(interruptedUsage, usage);
          }).pipe(Effect.ignore),
        ),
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
          const settled = yield* started.run;
          return { ...settled, ...usageFields(takeInterruptedUsage()) };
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
            ...usageFields(takeInterruptedUsage()),
          };
        }
        const interrupted = takeInterruptedUsage();
        if (supervised.value.kind === "aborted") return supervised.value;
        return {
          ...supervised.value,
          ...usageFields(sumUsage(interrupted, supervised.value.usage)),
        };
      },
    );

    return Effect.gen(function* () {
      let usageTotal: AgentUsage | undefined;
      while (true) {
        const settled = yield* supervise();
        if (settled.kind === "aborted") return settled;
        usageTotal = sumUsage(usageTotal, settled.usage);
        if (settled.kind !== "usage-limit") return { ...settled, ...usageFields(usageTotal) };
        const limited = yield* handleUsageLimit(settled);
        // A retry is still part of this agent() call: its spend must reach the run's budget.
        if (limited !== undefined) return { ...limited, ...usageFields(usageTotal) };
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
    // 3.7「代理类型」：缺省与 general-purpose 用默认子线程；项目里的定义把正文放在提示词前；
    // 其他名称或无法强制的工具限制显式失败，绝不静默按默认类型运行。
    let agentTypeModel: string | undefined;
    const agentType = request.options.agentType;
    if (agentType !== undefined && agentType !== "general-purpose") {
      const resolved =
        options.agentTypes === undefined
          ? undefined
          : yield* options.agentTypes
              .resolve(agentType)
              .pipe(Effect.orElseSucceed(() => undefined));
      if (resolved === undefined) {
        return {
          status: "error",
          message: `Unknown agent type "${agentType}": no .claude/agents/${agentType}.md was found for this project.`,
        };
      }
      if (resolved.toolRestrictions !== undefined && resolved.toolRestrictions.length > 0) {
        return {
          status: "error",
          message: `Agent type "${agentType}" restricts its tools, which this provider cannot enforce.`,
        };
      }
      prompt = `${resolved.body}\n\n${prompt}`;
      agentTypeModel = resolved.model;
    }
    const requestedModelName = request.options.model ?? agentTypeModel;
    const baseModel: AgentModel =
      requestedModelName === undefined
        ? options.model
        : { instanceId: options.model.instanceId, model: requestedModelName };
    const agentModel = yield* applyEffort(baseModel, request.options.effort);
    let correction = 0;
    let continuation: string | undefined;
    let lastMisfit = "";
    // Every correction and retry is billed to the same agent() call; keep the sum so the run's
    // budget reflects what the provider actually spent.
    let usageTotal: AgentUsage | undefined;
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
        model: agentModel,
        requestedModelName,
      });
      if (settled.kind === "aborted") return { status: "null", reason: "workflow run stopped" };
      // 停滞耗尽同样带回已上报的用量：被中断的尝试也是这次 agent() 的花费。
      usageTotal = sumUsage(usageTotal, settled.usage);
      if (settled.kind === "stall-exhausted") {
        return {
          status: "error",
          message: stallFailureMessage(
            "stalled",
            stallExhaustedDetail(settled.attempts, settled.windowMs),
          ),
          ...usageFields(usageTotal),
        };
      }
      if (settled.kind === "error") {
        return {
          status: "error",
          message: settled.message,
          ...usageFields(usageTotal),
        };
      }
      if (settled.kind === "null") {
        return {
          status: "null",
          ...(settled.reason === undefined ? {} : { reason: settled.reason }),
          ...usageFields(usageTotal),
        };
      }
      if (schema === undefined) {
        return { status: "ok", value: settled.value, ...usageFields(usageTotal) };
      }
      const validation =
        settled.output === undefined
          ? { valid: false as const, reason: "the agent did not return a result" }
          : validateJsonSchema(request.options.schema as JsonValue, settled.output);
      if (validation.valid) {
        return {
          status: "ok",
          value: settled.output as JsonValue,
          ...usageFields(usageTotal),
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
      ...usageFields(usageTotal),
    };
  });

  return {
    agent: (request) => Effect.runPromise(runAgent(request)),
  };
};

const lineSuffix = (line: number): string => (line > 0 ? ` (script line ${line})` : "");
