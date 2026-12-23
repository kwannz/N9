import { useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "../lib/observeResize";

/** Below this room content width the context panel overlays instead of squeezing the timeline. */
export const ROOM_COMPACT_MAX_WIDTH = 860;
/** Below this rooms-page width the room list sidebar narrows to keep the room column usable. */
export const ROOMS_SIDEBAR_COMPACT_MAX_WIDTH = 820;

/**
 * Tracks an element's width through ResizeObserver so layout responds to its container, not the viewport.
 * Returns whether the measured width is below `threshold`; a late-mounted element is measured
 * synchronously and re-measured on remount.
 */
export function useObservedWidth<T extends Element>(
  threshold: number,
): [(element: T | null) => void, boolean] {
  const [element, setElement] = useState<T | null>(null);
  const [compact, setCompact] = useState(false);
  const compactRef = useRef(false);
  const [ref] = useState(() => (next: T | null) => setElement(next));
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- measures container width before paint and only stores threshold crossings
  useLayoutEffect(() => {
    if (element === null) return;
    const apply = (width: number) => {
      const next = width < threshold;
      if (compactRef.current === next) return;
      compactRef.current = next;
      setCompact(next);
    };
    apply(element.getBoundingClientRect().width);
    const stopObserving = observeResize(element, (entries) => {
      const entry = entries[entries.length - 1];
      if (entry !== undefined) apply(entry.contentRect.width);
    });
    let stopFallback: (() => void) | undefined;
    if (typeof ResizeObserver === "undefined") {
      const view = element.ownerDocument.defaultView ?? window;
      const onResize = () => apply(element.getBoundingClientRect().width);
      view.addEventListener("resize", onResize);
      stopFallback = () => view.removeEventListener("resize", onResize);
    }
    return () => {
      stopObserving();
      stopFallback?.();
    };
  }, [element, threshold]);
  return [ref, compact];
}
