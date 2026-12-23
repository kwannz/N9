import { useLayoutEffect, useRef, useState, type RefObject } from "react";

import { observeResize } from "../lib/observeResize";

/** Below this room content width the context panel overlays instead of squeezing the timeline. */
export const ROOM_COMPACT_MAX_WIDTH = 860;
/** Below this rooms-page width the room list sidebar narrows to keep the room column usable. */
export const ROOMS_SIDEBAR_COMPACT_MAX_WIDTH = 820;

/** Tracks an element's width through ResizeObserver so layout responds to its container, not the viewport. */
export function useObservedWidth<T extends Element>(): [RefObject<T | null>, number | null] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- ResizeObserver reports container width for responsive layout
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    return observeResize(element, (entries) => {
      const entry = entries[entries.length - 1];
      if (entry !== undefined) setWidth(entry.contentRect.width);
    });
  }, []);
  return [ref, width];
}
