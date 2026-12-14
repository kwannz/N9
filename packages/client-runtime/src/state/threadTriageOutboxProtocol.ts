/**
 * 职责：threadTriageOutbox 的纯存储协议：条目 seen 认领标记、认领/移除/恢复的原子变换。
 * 边界：只操作 PendingThreadTriage 数组，不读写 storage、不调度 RPC；供 outbox 与属性测试共用。
 * 不变量：发送前必须先原子认领条目；离线取消仅在移除了未认领条目时才可报告已在本地取消。
 */
import type {
  PendingThreadTriage,
  PendingThreadTriages,
} from "../platform/threadTriageOutboxStore.ts";

const CLAIMED_SEEN_PREFIX = "claimed:";

export const isClaimedSeen = (seen: string): boolean => seen.startsWith(CLAIMED_SEEN_PREFIX);

export const decodePendingSeen = (seen: string): string =>
  isClaimedSeen(seen) ? seen.slice(CLAIMED_SEEN_PREFIX.length) : seen;

const markPendingSeenClaimed = (seen: string): string =>
  isClaimedSeen(seen) ? seen : `${CLAIMED_SEEN_PREFIX}${seen}`;

export const isClaimedEntry = (entry: PendingThreadTriage): boolean => isClaimedSeen(entry.seen);

/** Atomically claims `commandId` in place (seen marker) before a sender may dispatch it. */
export function claimPendingEntry(
  stored: PendingThreadTriages,
  commandId: PendingThreadTriage["commandId"],
): { readonly entries: PendingThreadTriages; readonly entry: PendingThreadTriage | undefined } {
  const current = stored.find((entry) => entry.commandId === commandId);
  if (current === undefined) return { entries: stored, entry: undefined };
  if (isClaimedEntry(current)) {
    return { entries: stored, entry: { ...current, seen: decodePendingSeen(current.seen) } };
  }
  return {
    entries: stored.map((entry) =>
      entry === current ? { ...entry, seen: markPendingSeenClaimed(entry.seen) } : entry,
    ),
    entry: { ...current, seen: decodePendingSeen(current.seen) },
  };
}

export function removePendingEntries(
  stored: PendingThreadTriages,
  predicate: (entry: PendingThreadTriage) => boolean,
): { readonly entries: PendingThreadTriages; readonly removed: PendingThreadTriages } {
  const removed = stored.filter(predicate);
  if (removed.length === 0) return { entries: stored, removed };
  return { entries: stored.filter((entry) => !removed.includes(entry)), removed };
}

/** Restores entries that are still absent and whose thread has no newer queued entry. */
export function restorePendingEntries(
  stored: PendingThreadTriages,
  entries: PendingThreadTriages,
): PendingThreadTriages {
  const missing = entries.filter(
    (entry) =>
      !stored.some((candidate) => candidate.commandId === entry.commandId) &&
      !stored.some(
        (candidate) =>
          candidate.environmentId === entry.environmentId && candidate.threadId === entry.threadId,
      ),
  );
  return missing.length === 0 ? stored : [...stored, ...missing];
}

export function shouldCancelOnDevice(input: {
  readonly removed: boolean;
  readonly mayHaveBeenSent: boolean;
  readonly live: boolean;
}): boolean {
  return input.removed && !input.mayHaveBeenSent && !input.live;
}
