// 职责：把 harness-core 的四阶段压缩管线绑定到 Pi 的 `session_before_compact` 事件。
// 边界：本文件只做形状转换与结果映射；阈值、裁剪、审计与超限分类都在 harness-core。
// 核心不变量：底座超限或管线失败时取消 Pi 的原生压缩（不空转）；成功时交出带审计记录的摘要。

import {
  type AgentMessageLike,
  type BranchEntryLike,
  type CompactionSummarize,
  type OverflowErrorClass,
  runCompactionPipeline,
} from "@t4tools/harness-core/compaction";

export interface T4HarnessCompactionModel {
  readonly provider?: string;
  readonly id?: string;
  readonly contextWindow?: number;
}

/** Pi `session_before_compact` 事件里本绑定用到的字段。 */
export interface T4HarnessCompactionEvent {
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

export interface T4HarnessCompactionContext {
  readonly model?: T4HarnessCompactionModel | undefined;
  readonly ui?:
    | {
        readonly notify?: (message: string, level?: "info" | "warning" | "error") => void;
      }
    | undefined;
}

export interface T4HarnessCompactionResult {
  readonly compaction?: {
    readonly summary: string;
    readonly firstKeptEntryId: string;
    readonly tokensBefore: number;
    readonly estimatedTokensAfter: number;
    readonly usage?: unknown;
    readonly details?: unknown;
  };
  readonly cancel?: boolean;
}

/** Pi 扩展 API 的最小子集；不引入 Pi 包类型，便于打包与纯逻辑测试。 */
export interface T4HarnessCompactionPi {
  on(
    event: "session_before_compact",
    handler: (
      event: T4HarnessCompactionEvent,
      ctx: T4HarnessCompactionContext,
    ) => Promise<T4HarnessCompactionResult | undefined> | T4HarnessCompactionResult | undefined,
  ): void;
}

export interface T4HarnessCompactionOptions {
  /** 由适配层注入的模型摘要函数；缺省时管线使用确定性摘要。 */
  readonly summarize?: CompactionSummarize | undefined;
  /** Pi 模型未声明上下文窗口时的兜底窗口。 */
  readonly defaultContextWindow?: number | undefined;
  /** 覆盖通知通道；缺省用 Pi 的 `ctx.ui.notify`。 */
  readonly notify?: ((message: string, level: "info" | "warning" | "error") => void) | undefined;
  /**
   * 适配层已向 Pi 递交了预制压缩时返回 true。预制压缩由 T4 在会话副本上生成，
   * 这里必须让路，否则本绑定会覆盖它。
   */
  readonly shouldDeferToPrepared?: (() => boolean) | undefined;
}

function notifyUser(
  options: T4HarnessCompactionOptions,
  ctx: T4HarnessCompactionContext,
  message: string,
  level: "info" | "warning" | "error",
): void {
  const notify = options.notify ?? ctx.ui?.notify;
  notify?.(message, level);
}

function failureMessage(reason: string, detail: string | undefined): string {
  return `T4 compaction did not run (${reason})${detail === undefined ? "" : `: ${detail}`}.`;
}

function attemptDetails(
  attempts: ReadonlyArray<{
    readonly attempt: number;
    readonly summarySource: "model" | "deterministic";
    readonly estimatedTokensAfter: number;
    readonly audit: { readonly ok: boolean };
    readonly overflow?: OverflowErrorClass | undefined;
    readonly failure?: string | undefined;
  }>,
): unknown {
  return {
    t4Compaction: attempts.map((attempt) => ({
      attempt: attempt.attempt,
      source: attempt.summarySource,
      tokensAfter: attempt.estimatedTokensAfter,
      auditPassed: attempt.audit.ok,
      ...(attempt.overflow === undefined ? {} : { overflow: attempt.overflow }),
      ...(attempt.failure === undefined ? {} : { failure: attempt.failure }),
    })),
  };
}

/**
 * 注册压缩绑定。Pi 在上下文越线、手动 `/compact` 或超限恢复时触发该事件；
 * 管线成功则返回摘要，失败则取消本次压缩，避免 Pi 在无法压缩时反复重试。
 */
export function registerT4HarnessCompaction(
  pi: T4HarnessCompactionPi,
  options: T4HarnessCompactionOptions = {},
): void {
  pi.on("session_before_compact", async (event, ctx) => {
    // 预制压缩由 T4 的会话副本生成，优先级高于本绑定；让路时交给 Pi 原生流程。
    if (options.shouldDeferToPrepared?.() === true) return undefined;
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
      options.summarize,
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
        estimatedTokensAfter: outcome.estimatedTokensAfter,
        ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
        details: attemptDetails(outcome.attempts),
      },
    };
  });
}

/**
 * Pi 扩展入口。适配层若要使用压缩提示词生成模型摘要，应调用 `registerT4HarnessCompaction`
 * 并注入 `summarize`；缺省的默认导出只使用确定性摘要，仍然经过同一审计。
 */
export default function t4HarnessCompactionExtension(pi: T4HarnessCompactionPi): void {
  registerT4HarnessCompaction(pi);
}
