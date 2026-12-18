// 职责：把 harness-core 的四阶段压缩管线绑定到 Pi 的 `session_before_compact` 事件。
// 边界：本文件只做形状转换与结果映射；阈值、裁剪、审计与超限分类都在 harness-core。
// 核心不变量：底座超限或管线失败时取消 Pi 的原生压缩（不空转）；成功时交出带审计记录的摘要。

import {
  type AgentMessageLike,
  type BranchEntryLike,
  type CompactionSummarize,
  type OverflowErrorClass,
  runCompactionPipeline,
} from "@n9tools/harness-core/compaction";

import { N9_PREPARED_COMPACTION_USED_GLOBAL } from "@n9tools/provider-pi/extension/constants";

/** Pi 扩展上下文里本绑定用到的模型查询能力；不引入 Pi 包类型，便于打包与纯逻辑测试。 */
export interface N9HarnessCompactionModelRegistry {
  complete(
    model: unknown,
    context: {
      readonly systemPrompt: string;
      readonly messages: ReadonlyArray<{
        readonly role: "user";
        readonly content: string;
        readonly timestamp: number;
      }>;
    },
    options: { readonly maxTokens: number; readonly signal?: AbortSignal | undefined },
  ): Promise<{
    readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
    readonly stopReason?: string;
    readonly errorMessage?: string;
    readonly usage?: unknown;
  }>;
}

export interface N9HarnessCompactionModel {
  readonly provider?: string;
  readonly id?: string;
  readonly contextWindow?: number;
}

/** Pi `session_before_compact` 事件里本绑定用到的字段。 */
export interface N9HarnessCompactionEvent {
  readonly preparation: {
    readonly tokensBefore: number;
    readonly firstKeptEntryId: string;
    readonly messagesToSummarize: ReadonlyArray<AgentMessageLike>;
    readonly turnPrefixMessages: ReadonlyArray<AgentMessageLike>;
    readonly previousSummary?: string | undefined;
    readonly settings?: { readonly reserveTokens?: number } | undefined;
  };
  readonly branchEntries: ReadonlyArray<BranchEntryLike>;
  readonly customInstructions?: string | undefined;
  readonly reason: "manual" | "threshold" | "overflow";
  readonly willRetry: boolean;
  readonly signal?: AbortSignal | undefined;
}

export interface N9HarnessCompactionContext {
  readonly model?: N9HarnessCompactionModel | undefined;
  /** Pi 扩展上下文自带的宿主模型调用入口；缺失时管线只能走确定性摘要。 */
  readonly modelRegistry?: N9HarnessCompactionModelRegistry | undefined;
  readonly ui?:
    | {
        readonly notify?: (message: string, level?: "info" | "warning" | "error") => void;
      }
    | undefined;
}

export interface N9HarnessCompactionResult {
  readonly compaction?: {
    readonly summary: string;
    readonly firstKeptEntryId: string;
    readonly tokensBefore: number;
    /** 已移到 `details.n9Compaction` 做诊断；Pi 不读该字段。 */
    readonly estimatedTokensAfter?: number;
    readonly usage?: unknown;
    readonly details?: unknown;
  };
  readonly cancel?: boolean;
}

/** Pi 扩展 API 的最小子集；不引入 Pi 包类型，便于打包与纯逻辑测试。 */
export interface N9HarnessCompactionPi {
  on(
    event: "session_before_compact",
    handler: (
      event: N9HarnessCompactionEvent,
      ctx: N9HarnessCompactionContext,
    ) => Promise<N9HarnessCompactionResult | undefined> | N9HarnessCompactionResult | undefined,
  ): void;
}

export interface N9HarnessCompactionOptions {
  /** 覆盖摘要函数；缺省时用宿主模型钩子，都不可用时管线退回确定性摘要。 */
  readonly summarize?: CompactionSummarize | undefined;
  /** Pi 模型未声明上下文窗口时的兜底窗口。 */
  readonly defaultContextWindow?: number | undefined;
  /** 覆盖通知通道；缺省用 Pi 的 `ctx.ui.notify`。 */
  readonly notify?: ((message: string, level: "info" | "warning" | "error") => void) | undefined;
  /**
   * 适配层已向 Pi 递交了预制压缩时返回 true。预制压缩由 N9 在会话副本上生成，
   * 这里必须让路，否则本绑定会覆盖它。
   */
  readonly shouldDeferToPrepared?: (() => boolean) | undefined;
}

function notifyUser(
  options: N9HarnessCompactionOptions,
  ctx: N9HarnessCompactionContext,
  message: string,
  level: "info" | "warning" | "error",
): void {
  const notify = options.notify ?? ctx.ui?.notify;
  notify?.(message, level);
}

function failureMessage(reason: string, detail: string | undefined): string {
  return `N9 compaction did not run (${reason})${detail === undefined ? "" : `: ${detail}`}.`;
}

/** 基础扩展在本轮 emit 里接受了 prepared 压缩时为真；它先于本绑定执行。 */
function preparedCompactionAccepted(): boolean {
  return (globalThis as Record<string, unknown>)[N9_PREPARED_COMPACTION_USED_GLOBAL] === true;
}

/**
 * 宿主摘要钩子：用 Pi 已配置的模型与实例密钥同一个端点生成摘要。
 * `complete` 不 reject，错误落在 stopReason 上，必须显式抛出才能进入超限分类。
 */
export function hostSummarizer(ctx: N9HarnessCompactionContext): CompactionSummarize | undefined {
  const registry = ctx.modelRegistry;
  const model = ctx.model;
  if (registry === undefined || model === undefined) return undefined;
  return async (request, signal) => {
    const message = await registry.complete(
      model,
      {
        systemPrompt: request.systemPrompt,
        messages: [
          {
            role: "user",
            content: request.userPrompt,
            // oxlint-disable-next-line effecttsgo/global-date -- Pi's message type requires a timestamp; no Effect runtime here.
            timestamp: Date.now(),
          },
        ],
      },
      { maxTokens: request.maxTokens, ...(signal === undefined ? {} : { signal }) },
    );
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      throw new Error(message.errorMessage ?? `compaction summary ${message.stopReason}`);
    }
    const text = (message.content ?? [])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("\n")
      .trim();
    if (text === "") throw new Error("compaction summary was empty");
    return { text, ...(message.usage === undefined ? {} : { usage: message.usage }) };
  };
}

/** 可观测诊断：Pi 存在压缩条目 details 里，N9 据此核对摘要来源与前后 token。 */
function compactionDetails(
  outcome: {
    readonly summarySource: "model" | "deterministic";
    readonly tokensBefore: number;
    readonly estimatedTokensAfter: number;
    readonly attempts: ReadonlyArray<{
      readonly attempt: number;
      readonly summarySource: "model" | "deterministic";
      readonly estimatedTokensAfter: number;
      readonly audit: { readonly ok: boolean };
      readonly overflow?: OverflowErrorClass | undefined;
      readonly failure?: string | undefined;
    }>;
  },
  ctx: N9HarnessCompactionContext,
): unknown {
  const model = ctx.model;
  return {
    n9Compaction: {
      summarySource: outcome.summarySource,
      tokensBefore: outcome.tokensBefore,
      estimatedTokensAfter: outcome.estimatedTokensAfter,
      ...(model === undefined
        ? {}
        : { model: `${model.provider ?? "unknown"}/${model.id ?? "unknown"}` }),
      attempts: outcome.attempts.map((attempt) => ({
        attempt: attempt.attempt,
        source: attempt.summarySource,
        tokensAfter: attempt.estimatedTokensAfter,
        auditPassed: attempt.audit.ok,
        ...(attempt.overflow === undefined ? {} : { overflow: attempt.overflow }),
        ...(attempt.failure === undefined ? {} : { failure: attempt.failure }),
      })),
    },
  };
}

/**
 * 注册压缩绑定。Pi 在上下文越线、手动 `/compact` 或超限恢复时触发该事件；
 * 预制压缩已交付时让路；否则用注入或宿主摘要器过四阶段管线，失败则取消本次压缩。
 */
export function registerN9HarnessCompaction(
  pi: N9HarnessCompactionPi,
  options: N9HarnessCompactionOptions = {},
): void {
  pi.on("session_before_compact", async (event, ctx) => {
    // 预制压缩由 N9 的会话副本生成，优先级高于本绑定；让路时交给 Pi 原生流程。
    const defer = options.shouldDeferToPrepared ?? preparedCompactionAccepted;
    if (defer() === true) return undefined;
    const contextWindow = ctx.model?.contextWindow ?? options.defaultContextWindow;
    if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
      // 没有窗口就没有比例阈值；交给 Pi 的原生压缩。
      return undefined;
    }

    const outcome = await runCompactionPipeline(
      {
        contextWindow,
        reserveTokens: event.preparation.settings?.reserveTokens ?? 0,
        tokensBefore: event.preparation.tokensBefore,
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        branchEntries: event.branchEntries,
        messagesToSummarize: event.preparation.messagesToSummarize,
        turnPrefixMessages: event.preparation.turnPrefixMessages,
        previousSummary: event.preparation.previousSummary,
        customInstructions: event.customInstructions,
        signal: event.signal,
      },
      options.summarize ?? hostSummarizer(ctx),
    );

    if (!outcome.ok) {
      notifyUser(
        options,
        ctx,
        failureMessage(outcome.reason, outcome.detail),
        outcome.reason === "base-over-threshold" ? "error" : "warning",
      );
      return { cancel: true };
    }

    return {
      compaction: {
        summary: outcome.summary,
        firstKeptEntryId: outcome.firstKeptEntryId,
        tokensBefore: outcome.tokensBefore,
        ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
        details: compactionDetails(outcome, ctx),
      },
    };
  });
}

/**
 * Pi 扩展入口：默认用宿主模型钩子生成摘要、读取让路标志，并写可观测诊断。
 * 适配层仅在需要自定摘要时注入 `summarize`；都不用时退回确定性摘要。
 */
export default function n9HarnessCompactionExtension(pi: N9HarnessCompactionPi): void {
  registerN9HarnessCompaction(pi);
}
