// 职责：把一次子树读取的元素序号对齐到该窗口已缓存快照的序号，并合并出新的缓存。
// 边界：纯函数；请求与缓存读写由 DesktopScriptProvider 完成。
// 不变量：已展示过的元素保持原序号，新元素只用从未用过的序号；缓存元素数有上限。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type { BridgeElement, BridgeSnapshot } from "./bridgeProtocol.ts";
import type { CachedSnapshot } from "./snapshotStore.ts";

// Two maximal walks: both runtimes stop at 1200 elements.
const MAX_CACHED_ELEMENTS = 2400;
const ELEMENT_LINE = /^(\t*)(\d+)(?= |$)/u;

/**
 * Returns what to show and what to cache. The cache keeps earlier elements so their indexes still
 * resolve, except those an earlier read of this root returned and this one did not, and the least
 * recently returned beyond the cap.
 */
export function indexSubtreeSnapshot(
  base: CachedSnapshot,
  subtree: BridgeSnapshot,
  requestedRoot: BridgeElement,
): { readonly shown: BridgeSnapshot; readonly cached: CachedSnapshot } {
  const rootIndex = requestedRoot.index;
  const baseElements = base.elements ?? [];
  let nextIndex = base.nextElementIndex ?? 0;
  const candidatesByIdentity = new Map<string, BridgeElement[]>();
  for (const element of baseElements.toReversed()) {
    nextIndex = Math.max(nextIndex, element.index + 1);
    const key = identityKey(element);
    if (key === null) continue;
    const candidates = candidatesByIdentity.get(key);
    // Reversed, so duplicates pop in their original order.
    if (candidates) candidates.push(element);
    else candidatesByIdentity.set(key, [element]);
  }

  const requestedRootKey = runtimeIdKey(requestedRoot);
  const indexes = new Map<number, number>();
  const claimed = new Set<number>();
  const readRoots = new Map<number, number>();
  const walked = (subtree.elements ?? []).map((element, position) => {
    // The runtime resolved this root from the requested handle, so it is that element even if its
    // name changed; Windows resolves index 0 only as the window, never by runtime id.
    let index =
      position === 0 && requestedRootKey !== null && runtimeIdKey(element) === requestedRootKey
        ? rootIndex
        : undefined;
    if (index === undefined) {
      const candidates = candidatesByIdentity.get(identityKey(element) ?? "");
      index = candidates?.pop()?.index;
      while (index !== undefined && claimed.has(index)) index = candidates?.pop()?.index;
    }
    index ??= nextIndex++;
    claimed.add(index);
    indexes.set(element.index, index);
    if (index !== rootIndex) readRoots.set(index, rootIndex);
    return { ...element, index };
  });

  const shown: BridgeSnapshot = {
    ...subtree,
    treeLines: (subtree.treeLines ?? []).map((line) => renumberLine(line, indexes)),
    focusedElementId:
      subtree.focusedElementId == null ? null : (indexes.get(subtree.focusedElementId) ?? null),
    elements: walked,
  };

  const elidedRoot = claimed.has(rootIndex) ? [] : [requestedRoot];
  const budget = Math.max(0, MAX_CACHED_ELEMENTS - walked.length - elidedRoot.length);
  const retained = baseElements.filter(
    (element) =>
      element.index !== rootIndex &&
      !claimed.has(element.index) &&
      base.subtreeReadRoots?.get(element.index) !== rootIndex,
  );
  const kept = budget === 0 ? [] : retained.slice(-budget);
  for (const element of [...kept, requestedRoot]) {
    const readRoot = base.subtreeReadRoots?.get(element.index);
    if (readRoot !== undefined) readRoots.set(element.index, readRoot);
  }
  return {
    shown,
    cached: {
      ...shown,
      elements: [...kept, ...walked, ...elidedRoot],
      subtreeReadRoots: readRoots,
      nextElementIndex: nextIndex,
    },
  };
}

function renumberLine(line: string, indexes: ReadonlyMap<number, number>): string {
  const match = ELEMENT_LINE.exec(line);
  const index = match ? indexes.get(Number(match[2])) : undefined;
  return match && index !== undefined ? `${match[1]}${index}${line.slice(match[0].length)}` : line;
}

function runtimeIdKey(element: BridgeElement): string | null {
  return Array.isArray(element.runtimeId) && element.runtimeId.length > 0
    ? element.runtimeId.join(".")
    : null;
}

// Runtime ids can be reused (Linux ids are tree paths), so the signature must match too.
function identityKey(element: BridgeElement): string | null {
  const runtimeId = runtimeIdKey(element);
  return runtimeId === null
    ? null
    : [
        runtimeId,
        element.controlType ?? "",
        element.name ?? "",
        element.automationId ?? "",
        ...(element.actions ?? []),
      ].join("\u0000");
}
