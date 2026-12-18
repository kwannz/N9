// 职责：房间读模型的零轮询刷新：快照签名变化、窗口获得焦点或标签页重新可见时按需重新读取。
// 边界：只比签名、挂监听；不读数据也不发请求，刷新函数由调用方给出。
// 不变量：签名没变就不重复拉取；监听挂在 owner window 与其 document 上，卸载时全部移除。
import { useEffect, useEffectEvent, useRef } from "react";

import { shouldRefreshRoomTimeline } from "@n9tools/client-runtime/state/rooms";

import { useOwnerWindow } from "../lib/ownerWindow";

export function useRoomSnapshotRefresh(input: {
  /** The room's activity signature; equal work state means no read is owed. */
  readonly signature: string;
  readonly refresh: () => void;
  /** False until the room's members are known, so an empty signature is not a change. */
  readonly enabled?: boolean;
}): void {
  const view = useOwnerWindow();
  const refresh = useEffectEvent(input.refresh);
  const enabled = input.enabled ?? true;
  const lastSignature = useRef<string | null>(null);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- refreshes the open room when the shell's room signature moves
  useEffect(() => {
    if (!enabled) return;
    // Mounting already starts its own read; refreshing on top would pay for the same answer twice.
    if (lastSignature.current === null) {
      lastSignature.current = input.signature;
      return;
    }
    if (!shouldRefreshRoomTimeline(lastSignature.current, input.signature)) return;
    lastSignature.current = input.signature;
    refresh();
  }, [enabled, input.signature]);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- refreshes the open room when its window regains focus or becomes visible again
  useEffect(() => {
    if (!enabled) return;
    const onVisible = () => {
      if (view.document.visibilityState !== "visible") return;
      refresh();
    };
    view.addEventListener("focus", onVisible);
    view.document.addEventListener("visibilitychange", onVisible);
    return () => {
      view.removeEventListener("focus", onVisible);
      view.document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled, view]);
}
