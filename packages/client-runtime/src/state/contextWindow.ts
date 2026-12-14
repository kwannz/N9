// 职责：推导线程上下文窗口快照，合并自定义模型窗口、provider 用量与压缩记录。
// 边界：只处理契约值、设置与投影项；不读时钟、不发请求、不依赖 React。
// 不变量：自定义窗口优先于 provider 报告；缺少 afterTokenCount 仍保留可见估算态；不硬编码自动压缩能力。
import {
  resolveIdleCompaction,
  type ModelSelection,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ProviderThread,
  type ServerProvider,
  type ServerSettings,
  type ThreadTokenUsageSnapshot,
} from "@t4tools/contracts";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  COMPACTION_SUGGESTION_MIN_TOKENS,
  isClaudeResumeCompactionQuestion,
} from "@t4tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";

import { resolvePendingHandoff } from "../handoff.ts";
import type { ThreadStructure, ThreadStructureTurnItem } from "./models.ts";

// Fallback TTL: Claude's 1h cache plus slack.
const CLAUDE_RESUME_COMPACTION_FALLBACK_MS = 70 * 60_000;

// A typed `/compact`, with or without instructions, is already the compaction. Queueing a
// bare one ahead of it would run an uninstructed compaction first and charge for two.
export const COMPACT_COMMAND_PATTERN = /^\/compact(?:\s|$)/i;

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

type NullableContextWindowUsage = {
  readonly [Key in keyof ThreadTokenUsageSnapshot]: undefined extends ThreadTokenUsageSnapshot[Key]
    ? Exclude<ThreadTokenUsageSnapshot[Key], undefined> | null
    : ThreadTokenUsageSnapshot[Key];
};

export type ContextWindowSnapshot = NullableContextWindowUsage & {
  readonly remainingTokens: number | null;
  readonly usedPercentage: number | null;
  readonly remainingPercentage: number | null;
  readonly updatedAt: string;
  /** Which measurement produced usedTokens; estimates keep the bar visible without a provider count. */
  readonly usageSource: ContextWindowUsageSource;
};

/** Provider turns outside rewound runs, whose usage describes context the conversation dropped. */
export function keptProviderTurns(
  projection: Pick<ThreadStructure, "providerTurns" | "runs" | "attempts">,
): ThreadStructure["providerTurns"] {
  const rolledBackRuns = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  if (rolledBackRuns.size === 0) return projection.providerTurns;
  const discardedAttempts = new Set(
    projection.attempts
      .filter((attempt) => rolledBackRuns.has(attempt.runId))
      .map((attempt) => attempt.id),
  );
  return projection.providerTurns.filter(
    (turn) => turn.runAttemptId === null || !discardedAttempts.has(turn.runAttemptId),
  );
}

/**
 * Newest report by timestamp among the active provider thread's turns, since a provider switch leaves
 * the previous provider's report behind. Without an active provider thread, every turn is a candidate.
 */
export function latestProviderTurnTokenUsage(
  turns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "tokenUsage">>,
  projection?: Pick<ThreadStructure, "thread" | "contextTransfers"> | null,
  providerThread?: Pick<OrchestrationV2ProviderThread, "id" | "contextUsage"> | null,
): OrchestrationV2ProviderTurnTokenUsage | null {
  let latest: OrchestrationV2ProviderTurnTokenUsage | null = null;
  for (const { providerThreadId, tokenUsage } of turns) {
    if (tokenUsage === undefined) continue;
    if (providerThread != null && providerThreadId !== providerThread.id) continue;
    // Ties go to the later entry, since live upserts append.
    if (latest === null || Date.parse(tokenUsage.updatedAt) >= Date.parse(latest.updatedAt)) {
      latest = tokenUsage;
    }
  }
  if (latest !== null || projection == null || providerThread?.contextUsage != null) return latest;
  const forkedFrom = projection.thread.forkedFrom;
  if (forkedFrom?.type !== "run") return null;
  return (
    projection.contextTransfers.find(
      (transfer) =>
        transfer.type === "fork" &&
        transfer.targetThreadId === projection.thread.id &&
        transfer.sourceThreadId === forkedFrom.threadId &&
        transfer.sourcePoint.runId === forkedFrom.runId &&
        transfer.sourceProviderInstanceId === projection.thread.modelSelection.instanceId &&
        (transfer.status === "pending" || transfer.resolution?.strategy === "native_fork"),
    )?.sourceTokenUsage ?? null
  );
}

type CompactionItem = Extract<ThreadStructureTurnItem, { readonly type: "compaction" }>;

// A retired provider thread's items say nothing about the active conversation.
function isRetiredProviderThreadItem(
  item: CompactionItem,
  providerThread: Pick<OrchestrationV2ProviderThread, "id"> | null | undefined,
): boolean {
  return (
    providerThread != null &&
    item.providerThreadId != null &&
    item.providerThreadId !== providerThread.id
  );
}

export interface ContextWindowModelConfig {
  readonly providerInstanceId?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly settings?: Pick<ServerSettings, "providerInstances"> | null | undefined;
}

export interface ContextWindowResolutionOptions extends ContextWindowModelConfig {
  readonly configuredContextWindow?: number | null | undefined;
}

const positiveFinite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

/** Reads a custom model's configured context window from provider instance settings. */
export function customModelContextWindow(
  settings: Pick<ServerSettings, "providerInstances"> | null | undefined,
  instanceId: string | null | undefined,
  model: string | null | undefined,
): number | null {
  if (settings == null || instanceId == null || model == null) return null;
  const instance = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId as keyof typeof settings.providerInstances]
    : undefined;
  const config = instance?.config;
  if (typeof config !== "object" || config === null) return null;
  const customModels = (config as { readonly customModels?: unknown }).customModels;
  if (!Array.isArray(customModels)) return null;
  const target = model.trim();
  if (target === "") return null;
  const t4Harness = instance?.driver === "t4";
  for (const entry of customModels) {
    if (typeof entry === "string") continue;
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as { readonly slug?: unknown; readonly contextWindow?: unknown };
    if (typeof record.slug !== "string") continue;
    const entrySlug = record.slug.trim();
    const matches =
      entrySlug === target ||
      (t4Harness &&
        ((target.startsWith("t4-harness/") && entrySlug === target.slice("t4-harness/".length)) ||
          `t4-harness/${entrySlug}` === target ||
          (entrySlug.startsWith("t4-harness/") &&
            entrySlug.slice("t4-harness/".length) === target)));
    if (!matches) continue;
    const configured = positiveFinite(record.contextWindow);
    if (configured !== null) return configured;
  }
  return null;
}

/** Priority: explicit/custom config > provider-reported live usage > provider thread usage. */
export function resolveContextWindowMaxTokens(input: {
  readonly configuredContextWindow?: number | null | undefined;
  readonly liveMaxTokens?: number | null | undefined;
  readonly providerMaxTokens?: number | null | undefined;
}): number | null {
  return (
    positiveFinite(input.configuredContextWindow) ??
    positiveFinite(input.liveMaxTokens) ??
    positiveFinite(input.providerMaxTokens) ??
    null
  );
}

function configuredWindowFromOptions(
  options: ContextWindowResolutionOptions | undefined,
): number | null {
  if (options === undefined) return null;
  return (
    positiveFinite(options.configuredContextWindow) ??
    customModelContextWindow(options.settings, options.providerInstanceId, options.model)
  );
}

function snapshotFromUsage(input: {
  readonly usedTokens: number;
  readonly totalProcessedTokens: number | null;
  readonly maxTokens: number | null;
  readonly autoCompactThreshold: number | null;
  readonly compactsAutomatically: boolean | null;
  readonly updatedAt: string;
  readonly usageSource: ContextWindowUsageSource;
  readonly inputTokens?: number | null | undefined;
  readonly cachedInputTokens?: number | null | undefined;
  readonly outputTokens?: number | null | undefined;
  readonly reasoningOutputTokens?: number | null | undefined;
  readonly lastUsedTokens?: number | null | undefined;
  readonly lastInputTokens?: number | null | undefined;
  readonly lastCachedInputTokens?: number | null | undefined;
  readonly lastOutputTokens?: number | null | undefined;
  readonly lastReasoningOutputTokens?: number | null | undefined;
  readonly toolUses?: number | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly cost?: ThreadTokenUsageSnapshot["cost"] | null | undefined;
}): ContextWindowSnapshot {
  const usedTokens = Math.max(0, input.usedTokens);
  const maxTokens = input.maxTokens;
  const usedPercentage =
    maxTokens !== null && maxTokens > 0 ? Math.min(100, (usedTokens / maxTokens) * 100) : null;
  return {
    usedTokens,
    totalProcessedTokens: input.totalProcessedTokens,
    maxTokens,
    remainingTokens: maxTokens !== null ? Math.max(0, Math.round(maxTokens - usedTokens)) : null,
    usedPercentage,
    remainingPercentage: usedPercentage !== null ? Math.max(0, 100 - usedPercentage) : null,
    inputTokens: input.inputTokens ?? null,
    cachedInputTokens: input.cachedInputTokens ?? null,
    outputTokens: input.outputTokens ?? null,
    reasoningOutputTokens: input.reasoningOutputTokens ?? null,
    lastUsedTokens: input.lastUsedTokens ?? null,
    lastInputTokens: input.lastInputTokens ?? null,
    lastCachedInputTokens: input.lastCachedInputTokens ?? null,
    lastOutputTokens: input.lastOutputTokens ?? null,
    lastReasoningOutputTokens: input.lastReasoningOutputTokens ?? null,
    toolUses: input.toolUses ?? null,
    durationMs: input.durationMs ?? null,
    compactsAutomatically: input.compactsAutomatically,
    autoCompactThreshold: input.autoCompactThreshold,
    cost: input.cost ?? null,
    updatedAt: input.updatedAt,
    usageSource: input.usageSource,
  };
}

export type ContextWindowUsageSource = "live" | "provider" | "compaction" | "compaction_estimate";

function compactionSnapshot(
  item: CompactionItem,
  maxTokens: number | null,
  updatedAt: string,
  compactsAutomatically: boolean | null,
): ContextWindowSnapshot {
  const measured = asFiniteNumber(item.afterTokenCount);
  const hasMeasurement = measured !== null && measured >= 0;
  const usedTokens = hasMeasurement ? measured : 0;
  return snapshotFromUsage({
    usedTokens,
    totalProcessedTokens: asFiniteNumber(item.beforeTokenCount),
    maxTokens,
    autoCompactThreshold: null,
    compactsAutomatically,
    updatedAt,
    usageSource: hasMeasurement ? "compaction" : "compaction_estimate",
  });
}

export function deriveLatestContextWindowSnapshot(
  entries: ReadonlyArray<{
    readonly item: ThreadStructureTurnItem;
  }>,
  liveUsage?: OrchestrationV2ProviderTurnTokenUsage | null,
  providerThread?: Pick<OrchestrationV2ProviderThread, "id" | "contextUsage" | "updatedAt"> | null,
  options?: ContextWindowResolutionOptions,
): ContextWindowSnapshot | null {
  const configuredMaxTokens = configuredWindowFromOptions(options);
  const providerUsage = providerThread?.contextUsage;
  const maxTokens = resolveContextWindowMaxTokens({
    configuredContextWindow: configuredMaxTokens,
    liveMaxTokens: liveUsage?.maxTokens,
    providerMaxTokens: asFiniteNumber(providerUsage?.maxTokens),
  });
  const compactsAutomatically = providerUsage?.compactsAutomatically ?? null;
  const providerUsageUpdatedAt = providerThread?.updatedAt;
  const latestCompletedCompaction = entries.findLast(
    (entry): entry is { readonly item: CompactionItem } =>
      entry.item.type === "compaction" &&
      entry.item.status === "completed" &&
      !isRetiredProviderThreadItem(entry.item, providerThread),
  )?.item;
  const usageUpdatedAt =
    liveUsage?.updatedAt ??
    (providerUsage != null && providerUsageUpdatedAt !== undefined
      ? DateTime.formatIso(providerUsageUpdatedAt)
      : null);
  if (latestCompletedCompaction !== undefined) {
    const compactedAt = DateTime.formatIso(
      latestCompletedCompaction.completedAt ?? latestCompletedCompaction.updatedAt,
    );
    // Usage reported before the compaction describes the context it just discarded; usage at
    // the same instant is the provider's own post-compaction report.
    if (usageUpdatedAt === null || Date.parse(compactedAt) > Date.parse(usageUpdatedAt)) {
      return compactionSnapshot(
        latestCompletedCompaction,
        maxTokens,
        compactedAt,
        compactsAutomatically,
      );
    }
  }

  if (liveUsage != null) {
    return snapshotFromUsage({
      usedTokens: Math.max(0, liveUsage.usedTokens),
      totalProcessedTokens: null,
      maxTokens,
      autoCompactThreshold: liveUsage.autoCompactThreshold ?? null,
      compactsAutomatically,
      updatedAt: liveUsage.updatedAt,
      usageSource: "live",
      inputTokens: liveUsage.inputTokens ?? null,
      cachedInputTokens: liveUsage.cachedInputTokens ?? null,
      outputTokens: liveUsage.outputTokens ?? null,
      reasoningOutputTokens: liveUsage.reasoningOutputTokens ?? null,
    });
  }
  if (providerUsage != null && providerUsageUpdatedAt !== undefined) {
    return snapshotFromUsage({
      usedTokens: providerUsage.usedTokens,
      totalProcessedTokens: asFiniteNumber(providerUsage.totalProcessedTokens),
      maxTokens,
      autoCompactThreshold: providerUsage.autoCompactThreshold ?? null,
      compactsAutomatically,
      updatedAt: DateTime.formatIso(providerUsageUpdatedAt),
      usageSource: "provider",
      inputTokens: asFiniteNumber(providerUsage.inputTokens),
      cachedInputTokens: asFiniteNumber(providerUsage.cachedInputTokens),
      outputTokens: asFiniteNumber(providerUsage.outputTokens),
      reasoningOutputTokens: asFiniteNumber(providerUsage.reasoningOutputTokens),
      lastUsedTokens: asFiniteNumber(providerUsage.lastUsedTokens),
      lastInputTokens: asFiniteNumber(providerUsage.lastInputTokens),
      lastCachedInputTokens: asFiniteNumber(providerUsage.lastCachedInputTokens),
      lastOutputTokens: asFiniteNumber(providerUsage.lastOutputTokens),
      lastReasoningOutputTokens: asFiniteNumber(providerUsage.lastReasoningOutputTokens),
      toolUses: asFiniteNumber(providerUsage.toolUses),
      durationMs: asFiniteNumber(providerUsage.durationMs),
      cost: providerUsage.cost ?? null,
    });
  }
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]?.item;
    if (item?.type !== "compaction" || isRetiredProviderThreadItem(item, providerThread)) {
      continue;
    }
    return compactionSnapshot(
      item,
      maxTokens,
      DateTime.formatIso(item.startedAt ?? item.updatedAt),
      compactsAutomatically,
    );
  }

  return null;
}

export function hasDismissedResumeCompaction(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
): boolean {
  return activities.some((activity) => {
    if (activity.kind !== "user-input.resolved") return false;
    const payload = activity.payload;
    if (!payload || typeof payload !== "object") return false;
    const answers = (payload as { readonly answers?: unknown }).answers;
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) return false;

    return Object.entries(answers).some(
      ([question, answer]) =>
        isClaudeResumeCompactionQuestion(question) &&
        answer === CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
    );
  });
}

export function shouldOfferResumeCompaction(input: {
  readonly provider: string | null | undefined;
  readonly usedTokens: number | null | undefined;
  readonly updatedAt: string | null | undefined;
  readonly promptCacheTtlMs?: number | undefined;
  readonly now: string;
}): boolean {
  if (
    input.provider !== "claudeAgent" ||
    (input.usedTokens ?? 0) < COMPACTION_SUGGESTION_MIN_TOKENS
  ) {
    return false;
  }

  const updatedAt = Date.parse(input.updatedAt ?? "");
  const now = Date.parse(input.now);
  return (
    Number.isFinite(updatedAt) &&
    Number.isFinite(now) &&
    now - updatedAt >= (input.promptCacheTtlMs ?? CLAUDE_RESUME_COMPACTION_FALLBACK_MS)
  );
}

/**
 * The tokens a plain send into an idle thread compacts first, as web's composer does under
 * "When you return", or null when it sends as is. Web reads the same state for its "Compact and
 * send" button. A send that hands off to another conversation starts that one fresh, so only the
 * resumed one counts.
 */
export function compactBeforeSendTokens(input: {
  readonly projection: Pick<
    ThreadStructure,
    | "thread"
    | "contextTransfers"
    | "providerThreads"
    | "providerTurns"
    | "runtimeRequests"
    | "runs"
    | "attempts"
    | "visibleTurnItems"
  >;
  readonly visibleTurnItems: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }>;
  readonly selection: ModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<
    ServerSettings,
    "providerInstances" | "compactIdleThreads" | "idleCompaction"
  >;
  readonly text: string;
  readonly threadIdle: boolean;
  readonly now: string;
}): number | null {
  const { projection } = input;
  const provider = input.providers.find((entry) => entry.instanceId === input.selection.instanceId);
  if (
    provider === undefined ||
    !input.threadIdle ||
    COMPACT_COMMAND_PATTERN.test(input.text) ||
    resolveIdleCompaction(input.settings, provider.instanceId) === "off" ||
    !provider.slashCommands.some((command) => command.name === "compact") ||
    resolvePendingHandoff(projection, input.selection, input.providers) !== null ||
    projection.runtimeRequests.some((request) => request.status === "pending") ||
    projection.runs.some((run) => run.status === "queued" && run.queueHeld === true) ||
    (!input.visibleTurnItems.some(
      ({ item }) =>
        item.type === "user_message" &&
        (item.text.trim().toLowerCase() !== "/compact" || item.attachments.length > 0),
    ) &&
      !projection.runs.some(
        (run) =>
          run.status !== "rolled_back" &&
          run.startedAt !== null &&
          !input.visibleTurnItems.some(
            ({ item }) => item.type === "user_message" && item.runId === run.id,
          ),
      )) ||
    hasDismissedResumeCompaction(
      projection.runtimeRequests
        .filter((request) => request.kind === "user_input" && request.status === "resolved")
        .map((request) => ({ kind: "user-input.resolved", payload: { answers: request.answers } })),
    )
  ) {
    return null;
  }
  const activeProviderThreadId = projection.thread.activeProviderThreadId;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === activeProviderThreadId,
  );
  const liveUsage = latestProviderTurnTokenUsage(
    keptProviderTurns(projection).filter(
      (turn) => turn.providerThreadId === activeProviderThreadId,
    ),
    input.selection.instanceId === projection.thread.modelSelection.instanceId ? projection : null,
    providerThread,
  );
  const contextWindow = deriveLatestContextWindowSnapshot(
    input.visibleTurnItems,
    liveUsage,
    providerThread,
    {
      providerInstanceId: input.selection.instanceId,
      model: input.selection.model,
      settings: input.settings,
    },
  );
  return contextWindow !== null &&
    shouldOfferResumeCompaction({
      provider: provider.driver,
      usedTokens: contextWindow.usedTokens,
      updatedAt: contextWindow.updatedAt,
      promptCacheTtlMs: liveUsage?.promptCacheTtlMs,
      now: input.now,
    })
    ? contextWindow.usedTokens
    : null;
}
