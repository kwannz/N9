// 职责：四阶段混合压缩管线：结果预算守卫 → 微压缩 → 窗口裁剪加配对修复 → 摘要加确定性审计。
// 边界：纯编排，模型调用由绑定层注入；不读写文件、不启动进程、不依赖 Pi 类型。
// 不变量：I17 每次重试的估算令牌严格下降且至多 3 次；底座超过阈值立即失败；两类超限错误走同一条泄洪路径。

import { estimateTokens } from "./estimate.ts";
import {
  type AgentMessageLike,
  applyResultBudget,
  estimateMessagesStructureTokens,
  estimateMessagesTokens,
  microcompactMessages,
} from "./messages.ts";
import { type OverflowErrorClass, classifyOverflowError } from "./overflow.ts";
import {
  type BranchEntryLike,
  entryMessage,
  entryTokens,
  estimateEntriesStructureTokens,
  estimateEntriesTokens,
  selectPrunedCut,
} from "./prune.ts";
import {
  type SummaryAudit,
  auditSummary,
  buildSummaryRequest,
  deterministicSummary,
  extractKeyIdentifiers,
  extractUserConstraints,
  inheritedEntryQuota,
} from "./summary.ts";
import { type CompactionThresholds, thresholdsForWindow } from "./thresholds.ts";

/** 至多重试次数；超过即失败，绝不无限压缩。 */
export const MAX_COMPACTION_ATTEMPTS = 3;

export interface CompactionSummarizeRequest {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxTokens: number;
}

export interface CompactionSummarizeResult {
  readonly text: string;
  readonly usage?: unknown;
}

export type CompactionSummarize = (
  request: CompactionSummarizeRequest,
  signal?: AbortSignal,
) => Promise<CompactionSummarizeResult>;

export interface CompactionPipelineInput {
  readonly contextWindow: number;
  readonly reserveTokens: number;
  readonly tokensBefore: number;
  readonly firstKeptEntryId: string;
  readonly branchEntries: ReadonlyArray<BranchEntryLike>;
  readonly messagesToSummarize: ReadonlyArray<AgentMessageLike>;
  readonly turnPrefixMessages: ReadonlyArray<AgentMessageLike>;
  readonly previousSummary?: string | undefined;
  readonly customInstructions?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  /** 关闭确定性兜底后，审计失败的模型摘要直接计为一次失败重试（测试用）。 */
  readonly deterministicFallback?: boolean | undefined;
}

export interface CompactionAttempt {
  readonly attempt: number;
  readonly estimatedTokensAfter: number;
  readonly keptTokens: number;
  readonly summaryTokens: number;
  readonly summarySource: "model" | "deterministic";
  readonly audit: SummaryAudit;
  readonly overflow?: OverflowErrorClass | undefined;
  readonly failure?: "summary-error" | "audit" | "does-not-fit" | "does-not-shrink" | undefined;
}

export type CompactionFailureReason =
  | "invalid-window"
  | "cut-not-found"
  | "base-over-threshold"
  | "no-progress"
  | "summary-failed"
  | "attempts-exhausted";

export type CompactionOutcome =
  | {
      readonly ok: true;
      readonly summary: string;
      readonly firstKeptEntryId: string;
      readonly tokensBefore: number;
      readonly estimatedTokensAfter: number;
      readonly summarySource: "model" | "deterministic";
      readonly usage?: unknown;
      readonly attempts: ReadonlyArray<CompactionAttempt>;
      readonly thresholds: CompactionThresholds;
    }
  | {
      readonly ok: false;
      readonly reason: CompactionFailureReason;
      readonly detail?: string;
      readonly attempts: ReadonlyArray<CompactionAttempt>;
      readonly thresholds: CompactionThresholds;
    };

interface SummaryCandidate {
  readonly text: string;
  readonly usage?: unknown;
  readonly source: "model" | "deterministic";
  readonly audit: SummaryAudit;
  readonly estimatedTokensAfter: number;
  readonly overflow?: OverflowErrorClass | undefined;
}

function attemptScale(attempt: number): number {
  return Math.max(0.5, 1 - 0.25 * (attempt - 1));
}

/**
 * 保留区尾部的超大工具输出是底座卡死的来源：先按结果预算裁剪，再对较旧结果做微压缩。
 * 只在副本上执行，条目 id 与顺序不变，供底座与裁剪估算使用。
 */
function compactKeptTailEntries(
  entries: ReadonlyArray<BranchEntryLike>,
  firstKeptIndex: number,
  thresholds: { readonly resultBudgetTokens: number; readonly microcompactKeepTokens: number },
): ReadonlyArray<BranchEntryLike> {
  const messages: Array<AgentMessageLike> = [];
  const positions: Array<number> = [];
  for (let index = firstKeptIndex; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const message = entryMessage(entry);
    if (message === undefined) continue;
    positions.push(index);
    messages.push(message);
  }
  if (messages.length === 0) return entries;
  const budgeted = applyResultBudget(messages, thresholds.resultBudgetTokens).messages;
  const compacted = microcompactMessages(budgeted, thresholds.microcompactKeepTokens).messages;
  let changed = false;
  const next = [...entries];
  for (let position = 0; position < positions.length; position += 1) {
    const index = positions[position]!;
    const entry = entries[index]!;
    const before = messages[position];
    const after = compacted[position];
    if (after === undefined || before === undefined || after === before) continue;
    next[index] = { ...entry, message: after };
    changed = true;
  }
  return changed ? next : entries;
}

/**
 * 依次执行四个阶段，必要时重试至多 3 次。
 * 模型摘要缺失、抛超限错误或审计不通过时，默认退到确定性摘要（泄洪路径）；
 * 任何一次重试的估算值没有严格下降，立即以 `no-progress` 失败。
 */
export async function runCompactionPipeline(
  input: CompactionPipelineInput,
  summarize?: CompactionSummarize,
): Promise<CompactionOutcome> {
  if (!Number.isFinite(input.contextWindow) || input.contextWindow <= 0) {
    return {
      ok: false,
      reason: "invalid-window",
      attempts: [],
      thresholds: thresholdsForWindow(1, 0),
    };
  }
  const thresholds = thresholdsForWindow(input.contextWindow, input.reserveTokens);
  const originalIndex = input.branchEntries.findIndex(
    (entry) => entry.id === input.firstKeptEntryId,
  );
  if (originalIndex === -1) {
    return { ok: false, reason: "cut-not-found", attempts: [], thresholds };
  }

  // 底座 = 系统/工具开销 + 最后一条消息；投影差值按原始保留区算，避免尾部裁剪反推成更大开销。
  // 保留区尾部超大工具输出先在估算副本上裁剪/微压缩，防止单条输出把底座卡死在 base-over-threshold。
  const estimationEntries = compactKeptTailEntries(input.branchEntries, originalIndex, thresholds);
  // 投影差值按原始保留区估算：尾部裁剪只是降低 base 与 after 估算，
  // 不能把被裁掉的原始令牌反推成更大的系统开销。
  const rawKeptEntryTokens = estimateEntriesTokens(input.branchEntries.slice(originalIndex));
  const previousSummaryTokens =
    input.previousSummary === undefined ? 0 : estimateTokens(input.previousSummary);
  const projectedMessageTokens =
    estimateMessagesTokens(input.messagesToSummarize) +
    estimateMessagesTokens(input.turnPrefixMessages) +
    rawKeptEntryTokens +
    previousSummaryTokens;
  const nonEntryOverhead = Math.max(
    // 估算本身偏保守时相减会钳到 0，连真实结构开销一起丢掉；用结构下限兜住它。
    estimateMessagesStructureTokens([...input.messagesToSummarize, ...input.turnPrefixMessages]) +
      estimateEntriesStructureTokens(estimationEntries.slice(originalIndex)),
    input.tokensBefore - projectedMessageTokens,
  );
  let lastMessageIndex = -1;
  for (let index = estimationEntries.length - 1; index >= 0; index -= 1) {
    if (entryMessage(estimationEntries[index] as BranchEntryLike) !== undefined) {
      lastMessageIndex = index;
      break;
    }
  }
  const lastMessageTokens =
    lastMessageIndex === -1
      ? 0
      : entryTokens(estimationEntries[lastMessageIndex] as BranchEntryLike);
  const baseTokens = nonEntryOverhead + lastMessageTokens;
  if (baseTokens > thresholds.baseLimitTokens) {
    return {
      ok: false,
      reason: "base-over-threshold",
      detail: `base ${baseTokens} exceeds ${thresholds.baseLimitTokens} tokens`,
      attempts: [],
      thresholds,
    };
  }

  const attempts: Array<CompactionAttempt> = [];
  let lastEstimate: number | undefined;
  let lastFailure: CompactionAttempt["failure"] | undefined;
  let lastOverflow: OverflowErrorClass | undefined;
  let lastErrorDetail: string | undefined;

  for (let attempt = 1; attempt <= MAX_COMPACTION_ATTEMPTS; attempt += 1) {
    const scale = attemptScale(attempt);
    const summaryMax = Math.max(1, Math.floor(thresholds.summaryMaxTokens * scale));
    const keptTarget = Math.max(0, Math.floor(thresholds.pruneTargetTokens * scale) - summaryMax);
    const cut = selectPrunedCut({
      entries: estimationEntries,
      firstKeptEntryId: input.firstKeptEntryId,
      targetTokens: keptTarget,
    });
    if (!cut.ok) {
      return {
        ok: false,
        reason: "cut-not-found",
        detail: cut.reason,
        attempts,
        thresholds,
      };
    }

    // 裁剪把切点前移时，原切点到新切点之间的条目也会被替换成摘要；
    // 它们必须进入摘要输入，否则会被静默丢弃。
    const extraMessages = input.branchEntries
      .slice(originalIndex, cut.cut.index)
      .flatMap((entry) => {
        const message = entryMessage(entry);
        return message === undefined ? [] : [message];
      });
    const summarizedMessages = [
      ...input.messagesToSummarize,
      ...input.turnPrefixMessages,
      ...extraMessages,
    ];
    // 上一次摘要里的标识符也是必须保留的事实，但只继承配额内的最近条目：
    // 每轮都读新文件时不封顶，摘要会随轮数线性膨胀，最后撑爆可用窗口。
    const previousIdentifiers =
      input.previousSummary === undefined || input.previousSummary.trim().length === 0
        ? []
        : extractKeyIdentifiers([
            { role: "user", content: [{ type: "text", text: input.previousSummary }] },
          ]);
    const currentIdentifiers = extractKeyIdentifiers(summarizedMessages);
    const currentSet = new Set(currentIdentifiers);
    const requiredIdentifiers = [
      ...currentIdentifiers,
      ...previousIdentifiers
        .filter((identifier) => !currentSet.has(identifier))
        .slice(0, inheritedEntryQuota(currentIdentifiers.length)),
    ];
    const budgeted = applyResultBudget(summarizedMessages, thresholds.resultBudgetTokens);
    const micro = microcompactMessages(
      budgeted.messages,
      Math.max(1, Math.floor(thresholds.microcompactKeepTokens * scale)),
    );
    const requiredConstraints = extractUserConstraints(micro.messages);
    const request = buildSummaryRequest({
      messages: micro.messages,
      requiredIdentifiers,
      previousSummary: input.previousSummary,
      customInstructions: input.customInstructions,
      maxTokens: summaryMax,
      maxInputTokens: Math.max(1, Math.floor(thresholds.summaryInputTokens * scale)),
    });

    let candidate: SummaryCandidate | undefined;
    let overflow: OverflowErrorClass | undefined;
    let modelCallFailed = false;
    if (summarize !== undefined) {
      try {
        const result = await summarize(request, input.signal);
        const audit = auditSummary({
          summary: result.text,
          requiredIdentifiers,
          requiredConstraints,
        });
        candidate = {
          text: result.text,
          usage: result.usage,
          source: "model",
          audit,
          estimatedTokensAfter: estimateTokens(result.text) + cut.cut.keptTokens + nonEntryOverhead,
        };
        if (input.deterministicFallback !== false && !audit.ok) candidate = undefined;
        if (candidate === undefined) lastFailure = "audit";
      } catch (error) {
        overflow = classifyOverflowError(error);
        lastOverflow = overflow ?? lastOverflow;
        lastErrorDetail = error instanceof Error ? error.message : String(error);
        modelCallFailed = true;
        if (overflow === undefined) lastFailure = "summary-error";
      }
    }

    // 模型调用本身失败（非超限）时不兜底，先重试；超限、审计失败或未注入摘要函数时用确定性摘要。
    const shouldFallback =
      input.deterministicFallback !== false &&
      (summarize === undefined ||
        overflow !== undefined ||
        (candidate === undefined && !modelCallFailed));
    if (candidate === undefined && shouldFallback) {
      const text = deterministicSummary({
        messages: micro.messages,
        requiredIdentifiers,
        ...(input.previousSummary === undefined ? {} : { previousSummary: input.previousSummary }),
        ...(input.customInstructions === undefined
          ? {}
          : { customInstructions: input.customInstructions }),
      });
      const audit = auditSummary({ summary: text, requiredIdentifiers, requiredConstraints });
      candidate = {
        text,
        source: "deterministic",
        audit,
        estimatedTokensAfter: estimateTokens(text) + cut.cut.keptTokens + nonEntryOverhead,
        ...(overflow === undefined ? {} : { overflow }),
      };
    }

    if (candidate === undefined) {
      continue;
    }

    const estimated = candidate.estimatedTokensAfter;
    // 压缩成功的上限是 Pi 的触发点（窗口减预留）；裁剪目标更激进，用于逐次重试。
    const fits = estimated <= thresholds.usableTokens;
    // 手工压缩可以在触发点以下运行；摘要比被替换的上下文还大时不能算成功，否则只会空转。
    const shrinks = estimated < input.tokensBefore;
    const failure = !candidate.audit.ok
      ? "audit"
      : !fits
        ? "does-not-fit"
        : !shrinks
          ? "does-not-shrink"
          : undefined;
    const record: CompactionAttempt = {
      attempt,
      estimatedTokensAfter: estimated,
      keptTokens: cut.cut.keptTokens,
      summaryTokens: estimateTokens(candidate.text),
      summarySource: candidate.source,
      audit: candidate.audit,
      ...(candidate.overflow === undefined ? {} : { overflow: candidate.overflow }),
      ...(failure === undefined ? {} : { failure }),
    };
    attempts.push(record);
    lastFailure = failure;

    if (lastEstimate !== undefined && estimated >= lastEstimate) {
      return {
        ok: false,
        reason: "no-progress",
        detail: `attempt ${attempt} estimated ${estimated} tokens, not below the previous ${lastEstimate}`,
        attempts,
        thresholds,
      };
    }
    lastEstimate = estimated;

    if (failure === undefined) {
      return {
        ok: true,
        summary: candidate.text,
        firstKeptEntryId: cut.cut.firstKeptEntryId,
        tokensBefore: input.tokensBefore,
        estimatedTokensAfter: estimated,
        summarySource: candidate.source,
        ...(candidate.usage === undefined ? {} : { usage: candidate.usage }),
        attempts,
        thresholds,
      };
    }
  }

  const reason: CompactionFailureReason =
    lastFailure === "summary-error" ? "summary-failed" : "attempts-exhausted";
  const detail =
    lastOverflow !== undefined
      ? `last overflow: ${lastOverflow}`
      : (lastErrorDetail ??
        (lastFailure === "audit"
          ? "summary audit did not pass"
          : lastFailure === "does-not-shrink" && lastEstimate !== undefined
            ? `estimated ${lastEstimate} tokens does not reduce the ${input.tokensBefore} tokens before compaction`
            : undefined));
  return {
    ok: false,
    reason,
    ...(detail === undefined ? {} : { detail }),
    attempts,
    thresholds,
  };
}
