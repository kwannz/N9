// 职责：线程上下文详情面板的纯派生逻辑：缓存用量、上下文构成拆解、省略指针与 compact/clear 控制载荷。
// 边界：只处理契约值、上下文窗口快照与当前时间；不发请求、不读全局时钟、不依赖 React。
// 不变量：缓存过期只取 live 用量或 TTL 推导；指令先 trim 且空值省略；拆解计数与字节保持原值不虚增。
import type {
  CommandId,
  OrchestrationV2ControlThreadContextInput,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2ThreadContextBreakdown,
  OrchestrationV2ThreadContextControlAction,
  OrchestrationV2ThreadContextOmissionPointer,
  ThreadId,
} from "@t4tools/contracts";
import type { ContextWindowSnapshot } from "@t4tools/client-runtime/state/context-window";

export type ContextBreakdownKey = "messages" | "turnItems" | "handoffs" | "compactions" | "runs";

export interface ContextBreakdownRow {
  readonly key: ContextBreakdownKey;
  readonly count: number;
  readonly bytes: number | null;
}

/** Honest composition rows from the server's on-demand thread context overview. */
export function contextBreakdownRows(
  breakdown: OrchestrationV2ThreadContextBreakdown,
): ReadonlyArray<ContextBreakdownRow> {
  return [
    { key: "messages", count: breakdown.messages, bytes: breakdown.messageBytes },
    { key: "turnItems", count: breakdown.turnItems, bytes: null },
    { key: "handoffs", count: breakdown.contextHandoffs, bytes: breakdown.handoffSummaryBytes },
    { key: "compactions", count: breakdown.compactions, bytes: breakdown.compactionSummaryBytes },
    { key: "runs", count: breakdown.runs, bytes: null },
  ];
}

export interface ContextCacheUsage {
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly expiresAt: string | null;
  readonly expired: boolean;
  readonly expiresInMs: number | null;
}

type LiveCacheUsage = Pick<
  OrchestrationV2ProviderTurnTokenUsage,
  "cachedInputTokens" | "inputTokens" | "promptCacheExpiresAt" | "promptCacheTtlMs" | "updatedAt"
>;

function parseExpiry(liveUsage: LiveCacheUsage | null): string | null {
  if (liveUsage === null) return null;
  if (liveUsage.promptCacheExpiresAt !== undefined) {
    const parsed = Date.parse(liveUsage.promptCacheExpiresAt);
    return Number.isFinite(parsed) ? liveUsage.promptCacheExpiresAt : null;
  }
  if (liveUsage.promptCacheTtlMs === undefined) return null;
  const updatedAt = Date.parse(liveUsage.updatedAt);
  if (!Number.isFinite(updatedAt)) return null;
  return new Date(updatedAt + liveUsage.promptCacheTtlMs).toISOString();
}

/** Cache hit, cache write/uncached input and prompt-cache expiry from the snapshot and live turn usage. */
export function resolveContextCacheUsage(input: {
  readonly usage: Pick<ContextWindowSnapshot, "inputTokens" | "cachedInputTokens">;
  readonly liveUsage: LiveCacheUsage | null;
  readonly nowMs: number;
}): ContextCacheUsage {
  const inputTokens = input.usage.inputTokens ?? input.liveUsage?.inputTokens ?? null;
  const cacheReadTokens =
    input.usage.cachedInputTokens ?? input.liveUsage?.cachedInputTokens ?? null;
  const cacheWriteTokens =
    inputTokens !== null && cacheReadTokens !== null
      ? Math.max(0, inputTokens - cacheReadTokens)
      : null;
  const expiresAt = parseExpiry(input.liveUsage);
  const expiresAtMs = expiresAt === null ? null : Date.parse(expiresAt);
  const expiresInMs =
    expiresAtMs === null || !Number.isFinite(expiresAtMs)
      ? null
      : Math.max(0, expiresAtMs - input.nowMs);
  return {
    cacheReadTokens,
    cacheWriteTokens,
    expiresAt,
    expired: expiresAtMs !== null && Number.isFinite(expiresAtMs) && expiresAtMs <= input.nowMs,
    expiresInMs,
  };
}

/** The server's command text for a manual compaction or fresh-context clear. */
export function threadContextCommandText(
  action: OrchestrationV2ThreadContextControlAction,
  instruction?: string | null,
): string {
  const trimmed = instruction?.trim();
  if (action === "compact") return trimmed ? `/compact ${trimmed}` : "/compact";
  return trimmed ? trimmed : "/clear";
}

/** Builds the control RPC input; an empty instruction is omitted so the server uses its default. */
export function controlThreadContextInput(input: {
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
  readonly action: OrchestrationV2ThreadContextControlAction;
  readonly instruction?: string | null;
}): OrchestrationV2ControlThreadContextInput {
  const trimmed = input.instruction?.trim();
  return {
    threadId: input.threadId,
    commandId: input.commandId,
    action: input.action,
    ...(trimmed ? { instruction: trimmed } : {}),
  };
}

export function omittedPointerKey(pointer: OrchestrationV2ThreadContextOmissionPointer): string {
  return `${pointer.kind}:${pointer.source}:${pointer.id}`;
}
