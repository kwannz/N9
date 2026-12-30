import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";

const SIDEBAR_BOTS_MIN_HEIGHT = 88;
const SIDEBAR_PROJECTS_MIN_LIST_HEIGHT = 120;
const BOTS_HEIGHT_STORAGE_KEY = "n9code:orca-sidebar-bots-height";
const KEYBOARD_STEP_PX = 8;
const NULLABLE_NUMBER_SCHEMA = Schema.NullOr(Schema.Number);

function clampSplitHeight(candidate: number, maxAvailable: number): number {
  const ceiling = Math.max(SIDEBAR_BOTS_MIN_HEIGHT, maxAvailable);
  return Math.max(SIDEBAR_BOTS_MIN_HEIGHT, Math.min(ceiling, Math.round(candidate)));
}

function measureMaxSplitHeight(section: HTMLElement | null): number {
  const parent = section?.parentElement;
  if (parent === null || parent === undefined) return 420;
  const parentHeight = parent.clientHeight;
  if (parentHeight <= 0) return 420;
  return Math.max(SIDEBAR_BOTS_MIN_HEIGHT, parentHeight - SIDEBAR_PROJECTS_MIN_LIST_HEIGHT);
}

export function OrcaBotsSidebarSplit(props: {
  readonly collapsed: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const [savedHeight, setSavedHeight] = useLocalStorage(
    BOTS_HEIGHT_STORAGE_KEY,
    null,
    NULLABLE_NUMBER_SCHEMA,
  );
  const [draggingHeight, setDraggingHeight] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragSessionRef = useRef<{
    readonly startY: number;
    readonly startHeight: number;
    latestHeight: number;
  } | null>(null);

  const isResizing = draggingHeight !== null;

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- tracks pointer drag across the owner window and commits the final split height on mouseup
  useEffect(() => {
    if (!isResizing) return;
    const onMouseMove = (event: globalThis.MouseEvent) => {
      const session = dragSessionRef.current;
      if (session === null) return;
      const maxHeight = measureMaxSplitHeight(containerRef.current);
      const next = clampSplitHeight(
        session.startHeight + (event.clientY - session.startY),
        maxHeight,
      );
      session.latestHeight = next;
      setDraggingHeight(next);
    };
    const onMouseUp = () => {
      const session = dragSessionRef.current;
      dragSessionRef.current = null;
      setDraggingHeight(null);
      if (session !== null) {
        setSavedHeight(session.latestHeight);
      }
    };
    ownerWindow.addEventListener("mousemove", onMouseMove);
    ownerWindow.addEventListener("mouseup", onMouseUp);
    return () => {
      ownerWindow.removeEventListener("mousemove", onMouseMove);
      ownerWindow.removeEventListener("mouseup", onMouseUp);
    };
  }, [isResizing, ownerWindow, setSavedHeight]);

  const effectiveHeight = draggingHeight ?? savedHeight;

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
    };
    setDraggingHeight(startHeight);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const section = containerRef.current;
    if (section === null) return;
    const current = effectiveHeight ?? section.offsetHeight;
    const delta = event.key === "ArrowDown" ? KEYBOARD_STEP_PX : -KEYBOARD_STEP_PX;
    const next = clampSplitHeight(current + delta, measureMaxSplitHeight(section));
    setSavedHeight(next);
  };

  return (
    <div
      ref={containerRef}
      data-sidebar-bots-split=""
      className={cn(
        "relative z-10 flex min-h-12 shrink-0 flex-col border-b border-sidebar-section-divider pb-1.5 group-data-[collapsible=icon]:border-b-0 group-data-[collapsible=icon]:pb-0",
        effectiveHeight === null && !props.collapsed && "max-h-[40%]",
      )}
      style={
        !props.collapsed && effectiveHeight !== null
          ? { maxHeight: `${effectiveHeight}px` }
          : undefined
      }
    >
      {props.children}
      {props.collapsed ? null : (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-valuenow={effectiveHeight ?? SIDEBAR_BOTS_MIN_HEIGHT}
          aria-label={gt`Resize bots and projects`}
          data-sidebar-bots-resize-handle=""
          className={cn(
            "group absolute inset-x-0 -bottom-1 z-10 h-2 cursor-row-resize outline-none focus-visible:bg-ring/10 group-data-[collapsible=icon]:hidden",
            isResizing && "bg-ring/10",
          )}
          onMouseDown={handleMouseDown}
          onKeyDown={handleKeyDown}
        >
          <div className="absolute inset-x-0 bottom-0.75 h-px bg-transparent transition-colors group-hover:bg-ring/60 group-active:bg-ring group-focus-visible:bg-ring" />
        </div>
      )}
    </div>
  );
}
