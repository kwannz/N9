// 职责：点阵自由画布：平移、缩放、拖动卡片、键盘操作，以及按时间轴顺序连线。
// 边界：只读写传入的工作区；不碰存储，也不解码媒体。
// 不变量：平移缩放只改一层的 transform 与背景，不触发 React 渲染；一次拖动只记一步撤销；
//         画布用 overflow-clip，聚焦画布外的卡片时浏览器不会偷偷滚动它。
import type { MediaCanvasNode, TimelineClip } from "@n9tools/contracts";
import { CANVAS_CARD_TITLE_MAX_LENGTH, timelineClipRanges } from "@n9tools/contracts";
import { T, useGT } from "gt-react";
import {
  FileQuestionIcon,
  FilmIcon,
  ListPlusIcon,
  MinusIcon,
  PencilIcon,
  PlusIcon,
  Redo2Icon,
  Undo2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  memo,
  type PointerEvent as ReactPointerEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useStore } from "zustand";

import { isEditableFocused } from "~/lib/editableFocus";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { cardTitle, NODE_HEIGHT, NODE_WIDTH } from "./canvasBoard";
import type { StoredCanvasAsset } from "./canvasStorage";
import { formatSeconds } from "./canvasTime";
import type { CanvasWorkspace } from "./canvasWorkspaceStore";

const DOT_SPACING = 24;
const DOT_SPACING_MIN = 14;
const DRAG_THRESHOLD = 3;
const NUDGE = 8;
const NUDGE_LARGE = 40;
const ZOOM_STEP = 1.2;
const WHEEL_LINE_PX = 16;

interface Drag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  /** Null while the background is dragged, which pans. */
  readonly node: MediaCanvasNode | null;
  /** The board at the first move, not the press: the agent may edit it in between. */
  before: ReturnType<CanvasWorkspace["board"]> | null;
  lastX: number;
  lastY: number;
  moved: boolean;
}

export function CanvasStage(props: {
  readonly workspace: CanvasWorkspace;
  readonly onImport: () => void;
  readonly onDropFiles: (files: ReadonlyArray<File>) => void;
}) {
  const { workspace } = props;
  const gt = useGT();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const isEmpty = useStore(workspace.store, (state) => state.nodes.length === 0);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- writes the viewport straight to the layer, so a pan or zoom frame renders no component
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const layer = layerRef.current;
    if (stage === null || layer === null) return;
    const apply = ({ x, y, zoom }: { x: number; y: number; zoom: number }) => {
      layer.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
      let spacing = DOT_SPACING * zoom;
      while (spacing < DOT_SPACING_MIN) spacing *= 2;
      stage.style.backgroundSize = `${spacing}px ${spacing}px`;
      stage.style.backgroundPosition = `${x}px ${y}px`;
    };
    apply(workspace.store.getState().viewport);
    return workspace.store.subscribe((state, previous) => {
      if (state.viewport !== previous.viewport) apply(state.viewport);
    });
  }, [workspace]);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- tells the workspace how large the stage is, and listens for wheel events that must be cancelled, which React's passive listener cannot do
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (stage === null) return;
    const measure = () => workspace.resizeStage(stage.clientWidth, stage.clientHeight);
    measure();
    const unobserve = observeResize(stage, measure);
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX : 1;
      if (event.ctrlKey || event.metaKey) {
        const rect = stage.getBoundingClientRect();
        // A mouse wheel notch is ~100, a pinch step ~1 to 10; the cap keeps both comfortable.
        const delta = Math.max(-40, Math.min(40, event.deltaY * unit));
        workspace.zoomTo(workspace.store.getState().viewport.zoom * Math.exp(-delta * 0.01), {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        });
      } else if (event.shiftKey && event.deltaX === 0) {
        workspace.pan(-event.deltaY * unit, 0);
      } else {
        workspace.pan(-event.deltaX * unit, -event.deltaY * unit);
      }
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      unobserve();
      stage.removeEventListener("wheel", onWheel);
    };
  }, [workspace]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || dragRef.current !== null) return;
    const target = event.target as Element;
    if (target.closest("button, input") !== null) return;
    const nodeId = target.closest<HTMLElement>("[data-canvas-node]")?.dataset.canvasNode;
    const node = workspace.store.getState().nodes.find((entry) => entry.id === nodeId) ?? null;
    workspace.select(node?.id ?? null);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      node,
      before: null,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    drag.moved = true;
    if (drag.before === null) drag.before = workspace.board();
    if (drag.node === null) {
      workspace.pan(event.clientX - drag.lastX, event.clientY - drag.lastY);
    } else {
      const { zoom } = workspace.store.getState().viewport;
      workspace.dragNode(drag.node.id, drag.node.x + dx / zoom, drag.node.y + dy / zoom);
    }
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
  };
  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (drag.before !== null && drag.node !== null) workspace.finishMove(drag.before);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // A card's name being typed.
    if (isEditableFocused(event.target)) return;
    // A drag commits its own undo step from the board it started on.
    if (dragRef.current !== null) return;
    const selected = workspace.store.getState().selectedNodeId;
    const step = event.shiftKey ? NUDGE_LARGE : NUDGE;
    const move = (dx: number, dy: number) =>
      selected === null ? workspace.pan(-dx * 5, -dy * 5) : workspace.nudge(dx, dy, event.repeat);
    switch (event.key) {
      case "ArrowLeft":
        move(-step, 0);
        break;
      case "ArrowRight":
        move(step, 0);
        break;
      case "ArrowUp":
        move(0, -step);
        break;
      case "ArrowDown":
        move(0, step);
        break;
      case "Delete":
      case "Backspace":
        if (selected === null) return;
        workspace.removeNode(selected);
        // The focused card is gone, and undo listens from here.
        stageRef.current?.focus();
        break;
      case "Escape":
        if (selected === null) return;
        workspace.select(null);
        stageRef.current?.focus();
        break;
      case "+":
      case "=":
        workspace.zoomTo(workspace.store.getState().viewport.zoom * ZOOM_STEP);
        break;
      case "-":
        workspace.zoomTo(workspace.store.getState().viewport.zoom / ZOOM_STEP);
        break;
      case "0":
        workspace.resetView();
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={stageRef}
        role="application"
        aria-label={gt`Canvas. Tab picks a card, arrow keys move it, Delete removes it.`}
        tabIndex={0}
        className={cn(
          "relative min-h-0 flex-1 cursor-grab touch-none overflow-clip bg-muted/40 outline-none select-none active:cursor-grabbing focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          dropActive && "ring-2 ring-ring ring-inset",
        )}
        style={{ backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onKeyDown={onKeyDown}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setDropActive(true);
        }}
        onDragLeave={() => setDropActive(false)}
        onDrop={(event) => {
          setDropActive(false);
          if (event.dataTransfer.files.length === 0) return;
          event.preventDefault();
          props.onDropFiles([...event.dataTransfer.files]);
        }}
      >
        <div ref={layerRef} className="absolute top-0 left-0 size-0 origin-top-left">
          <CanvasLayer workspace={workspace} />
        </div>
      </div>
      {isEmpty ? (
        <div className="pointer-events-none absolute inset-0 flex">
          <Empty size="compact">
            <EmptyHeader>
              <EmptyTitle>
                <T>Start with your images and videos</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Drop files here or import them. They stay in this browser and are not uploaded.
                </T>
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <div className="pointer-events-auto">
                <Button size="sm" variant="outline" onClick={props.onImport}>
                  <UploadIcon />
                  <T>Import</T>
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        </div>
      ) : null}
      <CanvasToolbar workspace={workspace} />
    </div>
  );
}

function CanvasLayer({ workspace }: { readonly workspace: CanvasWorkspace }) {
  const nodes = useStore(workspace.store, (state) => state.nodes);
  const clips = useStore(workspace.store, (state) => state.clips);
  const assets = useStore(workspace.store, (state) => state.assets);
  const selectedNodeId = useStore(workspace.store, (state) => state.selectedNodeId);
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
  const ranges = timelineClipRanges(clips);
  const rangeByNode = new Map(clips.map((clip, index) => [clip.nodeId, ranges[index]!]));
  return (
    <>
      <CanvasArrows nodes={nodes} clips={clips} />
      {nodes.map((node) => (
        <CanvasCard
          key={node.id}
          workspace={workspace}
          node={node}
          asset={assetsById.get(node.assetId)}
          startMs={rangeByNode.get(node.id)?.startMs}
          endMs={rangeByNode.get(node.id)?.endMs}
          selected={node.id === selectedNodeId}
        />
      ))}
    </>
  );
}

/** Where the line from a card's center to `toward` leaves the card. */
function edgePoint(node: MediaCanvasNode, toward: MediaCanvasNode, gap: number) {
  const dx = toward.x - node.x;
  const dy = toward.y - node.y;
  const reach = Math.min(
    dx === 0 ? Infinity : (NODE_WIDTH / 2 + gap) / Math.abs(dx),
    dy === 0 ? Infinity : (NODE_HEIGHT / 2 + gap) / Math.abs(dy),
  );
  return {
    reach,
    x: node.x + NODE_WIDTH / 2 + dx * reach,
    y: node.y + NODE_HEIGHT / 2 + dy * reach,
  };
}

function CanvasArrows(props: {
  readonly nodes: ReadonlyArray<MediaCanvasNode>;
  readonly clips: ReadonlyArray<TimelineClip>;
}) {
  const markerId = useId();
  const nodesById = new Map(props.nodes.map((node) => [node.id, node]));
  const path = props.clips.flatMap((clip, index) => {
    const from = nodesById.get(props.clips[index - 1]?.nodeId ?? "");
    const to = nodesById.get(clip.nodeId);
    if (!from || !to) return [];
    const start = edgePoint(from, to, 0);
    const end = edgePoint(to, from, 4);
    // Cards that touch or overlap leave no room for a line.
    if (start.reach + end.reach >= 1) return [];
    return [{ key: clip.nodeId, d: `M${start.x} ${start.y}L${end.x} ${end.y}` }];
  });
  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute top-0 left-0 size-px overflow-visible text-muted-foreground/60"
    >
      <defs>
        <marker
          id={markerId}
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="8"
          markerHeight="8"
          orient="auto"
        >
          <path d="M1 1L7 4L1 7" fill="none" stroke="currentColor" />
        </marker>
      </defs>
      {path.map(({ key, d }) => (
        <path key={key} d={d} fill="none" stroke="currentColor" markerEnd={`url(#${markerId})`} />
      ))}
    </svg>
  );
}

const CanvasCard = memo(function CanvasCard(props: {
  readonly workspace: CanvasWorkspace;
  readonly node: MediaCanvasNode;
  readonly asset: StoredCanvasAsset | undefined;
  readonly startMs: number | undefined;
  readonly endMs: number | undefined;
  readonly selected: boolean;
}) {
  const { workspace, node, asset, startMs, endMs } = props;
  const gt = useGT();
  const missing = asset === undefined || asset.fileMissing;
  const name = cardTitle(node, asset) ?? gt`Missing file`;
  const [renaming, setRenaming] = useState(false);
  const rename = gt`Rename card`;
  return (
    <div
      role="group"
      aria-label={name}
      tabIndex={0}
      data-canvas-node={node.id}
      className={cn(
        "group absolute top-0 left-0 flex flex-col gap-1.5 rounded-lg border bg-card p-2.5 text-xs text-card-foreground outline-none",
        props.selected ? "z-10 border-ring ring-1 ring-ring" : "border-border",
      )}
      style={{
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        // Cards out of view are not painted, which is most of the cost of zooming a full board.
        contentVisibility: "auto",
        transform: `translate(${node.x}px, ${node.y}px)`,
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "F2" && event.key !== "Enter") return;
        event.preventDefault();
        setRenaming(true);
      }}
      onFocus={(event) => {
        // Only a card reached with the keyboard may be out of view.
        if (event.target !== event.currentTarget) return;
        if (event.currentTarget.matches(":focus-visible")) workspace.reveal(node.id);
        else workspace.select(node.id);
      }}
    >
      <div className="flex h-5 items-center gap-1.5">
        {renaming ? (
          <CardNameInput
            name={cardTitle(node, asset) ?? ""}
            placeholder={asset?.name}
            onDone={(next) => {
              setRenaming(false);
              if (next !== null) workspace.renameNode(node.id, next);
            }}
          />
        ) : (
          <span
            className="min-w-0 flex-1 truncate font-medium"
            onDoubleClick={() => setRenaming(true)}
          >
            {name}
          </span>
        )}
        <span
          // Not just transparent: each Button is its own compositor layer, and hundreds of them
          // made every pan frame slow.
          className={cn(
            "hidden shrink-0 group-focus-within:flex group-hover:flex",
            props.selected && "flex",
            renaming && "hidden!",
          )}
        >
          <SharedTooltipTrigger
            label={rename}
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={rename}
                onClick={() => setRenaming(true)}
              >
                <PencilIcon />
              </Button>
            }
          />
          {endMs === undefined && !missing ? (
            <SharedTooltipTrigger
              label={gt`Add to timeline`}
              render={
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={gt`Add to timeline`}
                  onClick={() => workspace.addClip(node.id)}
                >
                  <ListPlusIcon />
                </Button>
              }
            />
          ) : null}
          <SharedTooltipTrigger
            label={gt`Remove from canvas`}
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={gt`Remove from canvas`}
                onClick={(event) => {
                  event.currentTarget
                    .closest<HTMLElement>("[data-canvas-pane]")
                    ?.focus({ preventScroll: true });
                  workspace.removeNode(node.id);
                }}
              >
                <XIcon />
              </Button>
            }
          />
        </span>
      </div>
      <CanvasThumbnail asset={asset} missing={missing} />
      <div className="flex h-4 items-center justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
        <span className="truncate">
          {startMs === undefined || endMs === undefined ? (
            <T>Not on the timeline</T>
          ) : (
            `${formatSeconds(startMs)} – ${formatSeconds(endMs)}`
          )}
        </span>
        {asset && !missing ? (
          <span className="shrink-0">{`${asset.width}×${asset.height}`}</span>
        ) : null}
      </div>
    </div>
  );
});

/** Enter or leaving the field saves, Escape does not; an empty name goes back to the file's. */
function CardNameInput(props: {
  readonly name: string;
  readonly placeholder: string | undefined;
  readonly onDone: (name: string | null) => void;
}) {
  const gt = useGT();
  // Closing the field on a key also blurs it, which must not save a second time.
  const finished = useRef(false);
  const finish = (input: HTMLInputElement, name: string | null) => {
    if (finished.current) return;
    finished.current = true;
    input.closest<HTMLElement>("[data-canvas-node]")?.focus({ preventScroll: true });
    props.onDone(name);
  };
  return (
    <span className="min-w-0 flex-1">
      <Input
        autoFocus
        size="sm"
        aria-label={gt`Card name`}
        defaultValue={props.name}
        placeholder={props.placeholder}
        maxLength={CANVAS_CARD_TITLE_MAX_LENGTH}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={(event) => {
          if (finished.current) return;
          finished.current = true;
          props.onDone(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") finish(event.currentTarget, event.currentTarget.value);
          else if (event.key === "Escape") finish(event.currentTarget, null);
          else return;
          event.preventDefault();
          event.stopPropagation();
        }}
      />
    </span>
  );
}

export function CanvasThumbnail(props: {
  readonly asset: StoredCanvasAsset | undefined;
  readonly missing: boolean;
}) {
  const { asset } = props;
  return (
    <div className="relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden rounded-md bg-muted">
      {asset === undefined || props.missing ? (
        <span className="flex flex-col items-center gap-1 text-2xs text-muted-foreground">
          <FileQuestionIcon className="size-4" />
          <T>File missing</T>
        </span>
      ) : (
        <img
          src={asset.thumbnail}
          alt=""
          draggable={false}
          decoding="async"
          className="absolute inset-0 size-full object-contain"
        />
      )}
      {asset?.kind === "video" ? (
        <span className="absolute right-1 bottom-1 flex items-center gap-1 rounded-sm bg-black/65 px-1 text-3xs text-white tabular-nums">
          <FilmIcon className="size-2.5" />
          {asset.durationMs === null ? null : formatSeconds(asset.durationMs)}
        </span>
      ) : null}
    </div>
  );
}

function CanvasToolbar({ workspace }: { readonly workspace: CanvasWorkspace }) {
  const gt = useGT();
  const percent = useStore(workspace.store, (state) => Math.round(state.viewport.zoom * 100));
  const canUndo = useStore(workspace.store, (state) => state.past.length > 0);
  const canRedo = useStore(workspace.store, (state) => state.future.length > 0);
  const zoomBy = (factor: number) =>
    workspace.zoomTo(workspace.store.getState().viewport.zoom * factor);
  const actions = [
    { label: gt`Undo`, icon: <Undo2Icon />, run: workspace.undo, disabled: !canUndo },
    { label: gt`Redo`, icon: <Redo2Icon />, run: workspace.redo, disabled: !canRedo },
    { label: gt`Zoom out`, icon: <MinusIcon />, run: () => zoomBy(1 / ZOOM_STEP) },
    { label: gt`Zoom in`, icon: <PlusIcon />, run: () => zoomBy(ZOOM_STEP) },
  ];
  return (
    <div
      role="toolbar"
      aria-label={gt`Canvas tools`}
      className="absolute top-3 right-3 flex items-center gap-0.5 rounded-lg border border-border bg-card p-1"
    >
      {actions.map((action) => (
        <SharedTooltipTrigger
          key={action.label}
          label={action.label}
          side="bottom"
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={action.label}
              disabled={action.disabled === true}
              onClick={action.run}
            >
              {action.icon}
            </Button>
          }
        />
      ))}
      <span className="w-10 text-center text-xs text-muted-foreground tabular-nums">
        {`${percent}%`}
      </span>
      <Button size="xs" variant="ghost-muted" onClick={workspace.resetView}>
        <T context="canvas zoom and position">Reset</T>
      </Button>
    </div>
  );
}
