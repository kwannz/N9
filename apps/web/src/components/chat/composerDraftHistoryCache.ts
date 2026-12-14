// 职责：保存 composer 草稿的编辑器历史与 chip 载荷缓存，供轻量模块共享而不加载 TipTap 编辑器。
// 边界：只管理按 draftKey 索引的缓存、LRU 淘汰与挂载计数；不创建编辑器或执行历史重放。
// 不变量：挂载中的草稿载荷不可被淘汰；缓存超过上限时按插入顺序清理最早条目并释放载荷。
import type { EditorState } from "@tiptap/pm/state";

export type ComposerEditorMode = "rich" | "plain" | "literal";

const MAX_CACHED_COMPOSER_DRAFTS = 20;

interface CachedDraftPayloads {
  readonly value: unknown;
  readonly clear: () => void;
}

export interface CachedComposerDraftEntry {
  editorState: EditorState | null;
  mode: ComposerEditorMode | null;
  retained: CachedDraftPayloads | null;
}

export const draftHistoryByKey = new Map<string, CachedComposerDraftEntry>();

export function touchEntry(key: string, entry: CachedComposerDraftEntry): void {
  draftHistoryByKey.delete(key);
  draftHistoryByKey.set(key, entry);
}

const mountedDraftCounts = new Map<string, number>();

/** Keeps a shown draft's chip payloads out of eviction, since its live undo can still need them. */
export function markComposerDraftMounted(draftKey: string): () => void {
  mountedDraftCounts.set(draftKey, (mountedDraftCounts.get(draftKey) ?? 0) + 1);
  return () => {
    const count = (mountedDraftCounts.get(draftKey) ?? 1) - 1;
    if (count > 0) mountedDraftCounts.set(draftKey, count);
    else mountedDraftCounts.delete(draftKey);
  };
}

export function evictOverflowEntries(): void {
  for (const [key, entry] of draftHistoryByKey) {
    if (draftHistoryByKey.size <= MAX_CACHED_COMPOSER_DRAFTS) return;
    if (mountedDraftCounts.has(key)) continue;
    entry.retained?.clear();
    draftHistoryByKey.delete(key);
  }
}

export function getOrCreateComposerDraftPayloads<T>(
  draftKey: string,
  create: () => T,
  clear: (payloads: T) => void,
): T {
  const existing = draftHistoryByKey.get(draftKey);
  if (existing?.retained) {
    touchEntry(draftKey, existing);
    return existing.retained.value as T;
  }
  const payloads = create();
  const entry: CachedComposerDraftEntry = existing ?? {
    editorState: null,
    mode: null,
    retained: null,
  };
  entry.retained = { value: payloads, clear: () => clear(payloads) };
  touchEntry(draftKey, entry);
  evictOverflowEntries();
  return payloads;
}

export function deleteEntry(key: string): void {
  const entry = draftHistoryByKey.get(key);
  if (!entry) return;
  entry.retained?.clear();
  draftHistoryByKey.delete(key);
}

export function clearComposerDraftHistory(draftKey: string): void {
  deleteEntry(draftKey);
}

/**
 * Drops the saved history of a draft whose content was cleared. Its chip payloads stay, since a
 * mounted editor keeps its live history and can still undo the clear.
 */
export function forgetComposerDraftEditorState(draftKey: string): void {
  const entry = draftHistoryByKey.get(draftKey);
  if (!entry) return;
  entry.editorState = null;
  entry.mode = null;
}

export function clearComposerDraftHistoryWhere(matches: (draftKey: string) => boolean): void {
  for (const key of draftHistoryByKey.keys()) {
    if (matches(key)) deleteEntry(key);
  }
}

export function clearAllComposerDraftHistory(): void {
  for (const entry of draftHistoryByKey.values()) {
    entry.retained?.clear();
  }
  draftHistoryByKey.clear();
}
