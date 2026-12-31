import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { observeResize } from "../../lib/observeResize";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";

const SIDEBAR_BOTS_MIN_HEIGHT = 88;
const SIDEBAR_PROJECTS_MIN_LIST_HEIGHT = 120;
const BOTS_HEIGHT_STORAGE_KEY = "n9code:orca-sidebar-bots-height";
const KEYBOARD_STEP_PX = 8;
const DRAG_MOVE_THRESHOLD_PX = 2;
const NULLABLE_FINITE_SCHEMA = Schema.NullOr(Schema.Finite);

export function clampSidebarBotsHeight(candidate: number, maxAvailable: number): number {
  const ceiling = Math.max(SIDEBAR_BOTS_MIN_HEIGHT, Math.floor(maxAvailable));
  if (!Number.isFinite(candidate)) return SIDEBAR_BOTS_MIN_HEIGHT;
  return Math.max(SIDEBAR_BOTS_MIN_HEIGHT, Math.min(ceiling, Math.round(candidate)));
}

/**
 * Computes the maximum height the Bots split may take while reserving space for every fixed
 * sibling (chrome header, function card, Projects fixedHeader, footer) and at least 120px for
 * the scrollable Projects list.
 */
export function computeMaxSidebarBotsHeight(input: {
  readonly parentHeight: number;
  readonly fixedSiblingsHeight: number;
  readonly minProjectsListHeight?: number;
}): number {
  const reserve = input.minProjectsListHeight ?? SIDEBAR_PROJECTS_MIN_LIST_HEIGHT;
  return Math.max(
    SIDEBAR_BOTS_MIN_HEIGHT,
    Math.floor(input.parentHeight - input.fixedSiblingsHeight - reserve),
  );
}

function measureMaxSplitHeight(section: HTMLElement | null): number {
  const parent = section?.parentElement;
  if (parent === null || parent === undefined) return 420;
  const parentHeight = parent.clientHeight;
  if (parentHeight <= 0) return 420;
  let fixedSiblingsHeight = 0;
  for (const child of parent.children) {
    if (child === section || !(child instanceof HTMLElement)) continue;
    const isProjectsScrollArea =
      child.dataset.slot === "scroll-area" ||
      child.querySelector('[data-slot="scroll-area-viewport"]') !== null;
    if (isProjectsScrollArea) continue;
    fixedSiblingsHeight += child.offsetHeight;
  }
  return computeMaxSidebarBotsHeight({ parentHeight, fixedSiblingsHeight });
}

export function OrcaBotsSidebarSplit(props: {
  readonly collapsed: boolean;
  readonly searchActive?: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const [savedHeight, setSavedHeight] = useLocalStorage(
    BOTS_HEIGHT_STORAGE_KEY,
    null,
    NULLABLE_FINITE_SCHEMA,
  );
  const [draggingHeight, setDraggingHeight] = useState<number | null>(null);
  const [maxAvailableHeight, setMaxAvailableHeight] = useState<number | null>(null);
  const [searchHoldHeight, setSearchHoldHeight] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragSessionRef = useRef<{
    readonly startY: number;
    readonly startHeight: number;
    latestHeight: number;
    moved: boolean;
  } | null>(null);

  const isResizing = draggingHeight !== null;

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- observes parent sidebar resize so persisted height is always clamped to preserve >=120px for Projects
  useLayoutEffect(() => {
    const section = containerRef.current;
    const parent = section?.parentElement;
    if (section === null || parent === null || parent === undefined) return;
    const update = () => {
      const next = measureMaxSplitHeight(section);
      setMaxAvailableHeight((current) => (current === next ? current : next));
    };
    update();
    return observeResize(parent, update);
  }, []);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- holds the current height while inline search is open so filtering rows does not shift Projects below
  useLayoutEffect(() => {
    if (props.searchActive !== true || props.collapsed) {
      // oxlint-disable-next-line react/set-state-in-effect -- releases the search height hold when search closes or section collapses
      setSearchHoldHeight(null);
      return;
    }
    const section = containerRef.current;
    if (section === null) return;
    const measured = section.offsetHeight;
    if (measured > 0) {
      setSearchHoldHeight(measured);
    }
  }, [props.searchActive, props.collapsed]);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- tracks pointer drag across the owner window and commits the final split height only when dragged
  useEffect(() => {
    if (!isResizing) return;
    const onMouseMove = (event: globalThis.MouseEvent) => {
      const session = dragSessionRef.current;
      if (session === null) return;
      const deltaY = event.clientY - session.startY;
      if (Math.abs(deltaY) >= DRAG_MOVE_THRESHOLD_PX) {
        session.moved = true;
      }
      const maxHeight = measureMaxSplitHeight(containerRef.current);
      const next = clampSidebarBotsHeight(session.startHeight + deltaY, maxHeight);
      session.latestHeight = next;
      setMaxAvailableHeight(maxHeight);
      setDraggingHeight(next);
      if (props.searchActive === true) {
        setSearchHoldHeight(next);
      }
    };
    const onMouseUp = () => {
      const session = dragSessionRef.current;
      dragSessionRef.current = null;
      setDraggingHeight(null);
      if (session !== null && session.moved) {
        setSavedHeight(session.latestHeight);
      }
    };
    ownerWindow.addEventListener("mousemove", onMouseMove);
    ownerWindow.addEventListener("mouseup", onMouseUp);
    return () => {
      ownerWindow.removeEventListener("mousemove", onMouseMove);
      ownerWindow.removeEventListener("mouseup", onMouseUp);
    };
  }, [isResizing, ownerWindow, props.searchActive, setSavedHeight]);

  const rawHeight = draggingHeight ?? savedHeight;
  const clampedHeight =
    rawHeight === null
      ? null
      : clampSidebarBotsHeight(
          rawHeight,
          maxAvailableHeight ?? Math.max(SIDEBAR_BOTS_MIN_HEIGHT, rawHeight),
        );
  const clampedHoldHeight =
    searchHoldHeight === null
      ? null
      : clampSidebarBotsHeight(
          searchHoldHeight,
          maxAvailableHeight ?? Math.max(SIDEBAR_BOTS_MIN_HEIGHT, searchHoldHeight),
        );

  const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.detail >= 2) {
      event.preventDefault();
      dragSessionRef.current = null;
      setDraggingHeight(null);
      setSavedHeight(null);
      return;
    }
    const section = containerRef.current;
    if (section === null) return;
    event.preventDefault();
    const startHeight = section.offsetHeight;
    dragSessionRef.current = {
      startY: event.clientY,
      startHeight,
      latestHeight: startHeight,
      moved: false,
    };
    setDraggingHeight(startHeight);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const section = containerRef.current;
    if (section === null) return;
    const current = clampedHeight ?? section.offsetHeight;
    const delta = event.key === "ArrowDown" ? KEYBOARD_STEP_PX : -KEYBOARD_STEP_PX;
    const maxHeight = measureMaxSplitHeight(section);
    const next = clampSidebarBotsHeight(current + delta, maxHeight);
    setMaxAvailableHeight(maxHeight);
    setSavedHeight(next);
  };

  const splitStyle = props.collapsed
    ? undefined
    : {
        ...(clampedHeight !== null
          ? { maxHeight: `${clampedHeight}px` }
          : maxAvailableHeight !== null
            ? { maxHeight: `min(40%, ${maxAvailableHeight}px)` }
            : {}),
        ...(clampedHoldHeight !== null ? { height: `${clampedHoldHeight}px` } : {}),
      };

  return (
    <div
      ref={containerRef}
      data-sidebar-bots-split=""
      className={cn(
        "relative z-10 flex shrink-0 flex-col border-b border-sidebar-border/75 group-data-[collapsible=icon]:border-b-0 group-data-[collapsible=icon]:pb-0",
        props.collapsed ? "min-h-0 pb-1" : "min-h-12 pb-1.5",
        clampedHeight === null && maxAvailableHeight === null && !props.collapsed && "max-h-[40%]",
      )}
      style={splitStyle}
    >
      {props.children}
      {props.collapsed ? null : (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-valuenow={clampedHeight ?? SIDEBAR_BOTS_MIN_HEIGHT}
          aria-label={gt`Resize bots and projects`}
          data-sidebar-bots-resize-handle=""
          className="group absolute inset-x-0 -bottom-1.5 z-10 flex h-3 cursor-row-resize items-center justify-center outline-none group-data-[collapsible=icon]:hidden"
          onMouseDown={handleMouseDown}
          onKeyDown={handleKeyDown}
        >
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-x-2 top-1/2 h-px -translate-y-1/2 transition-colors duration-150",
              isResizing
                ? "bg-ring/55"
                : "bg-transparent group-hover:bg-ring/35 group-focus-visible:bg-ring/55",
            )}
          />
          <span
            aria-hidden="true"
            data-sidebar-bots-resize-pill=""
            className={cn(
              "pointer-events-none relative h-1 rounded-full transition-[opacity,width,background-color] duration-150",
              isResizing
                ? "w-10 bg-ring opacity-100"
                : "w-8 bg-sidebar-muted-foreground/45 opacity-0 group-hover:opacity-100 group-focus-visible:bg-ring group-focus-visible:opacity-100",
            )}
          />
        </div>
      )}
    </div>
  );
}
