// 职责：视频拼接时间轴：排序、改时长、移出片段、总时长、导出清单，以及说明 MP4 合成暂不可用。
// 边界：起止时间与清单都来自契约函数；这里不保存任何时间，也不合成视频。
// 不变量：有片段缺文件时不导出残缺清单，而是说明缺了几个；导出内容先过契约校验。
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import {
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  buildTimelineExportManifest,
  type ProjectId,
  type ThreadId,
  TIMELINE_CLIP_MIN_MS,
  type TimelineClip,
  type TimelineClipRange,
  timelineClipRanges,
  TimelineExportManifest,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { plural, T, useGT } from "gt-react";
import { ClapperboardIcon, DownloadIcon, GripVerticalIcon, XIcon } from "lucide-react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { cardTitle } from "./canvasBoard";
import { formatSeconds, secondsInputValue } from "./canvasTime";
import type { StoredCanvasAsset } from "./canvasStorage";
import type { CanvasWorkspace } from "./canvasWorkspaceStore";

const encodeManifest = Schema.encodeSync(TimelineExportManifest);

function downloadJson(name: string, value: unknown) {
  const url = URL.createObjectURL(
    new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: "application/json" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function CanvasTimeline(props: {
  readonly workspace: CanvasWorkspace;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}) {
  const { workspace } = props;
  const gt = useGT();
  const clips = useStore(workspace.store, (state) => state.clips);
  // Shallow, because dragging a card changes `nodes` every frame and must not render 200 clips.
  const clipDetails = useStore(
    workspace.store,
    useShallow((state) => {
      const assetsById = new Map(state.assets.map((asset) => [asset.id, asset]));
      const nodesById = new Map(state.nodes.map((node) => [node.id, node]));
      // Assets and titles in one flat list, which is what a shallow comparison can tell apart.
      return state.clips.flatMap((clip) => {
        const node = nodesById.get(clip.nodeId);
        const asset = assetsById.get(node?.assetId ?? "");
        return [asset, cardTitle(node, asset)] as const;
      });
    }),
  );
  const selectedNodeId = useStore(workspace.store, (state) => state.selectedNodeId);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const ranges = timelineClipRanges(clips);
  const ids = clips.map((clip) => clip.nodeId);

  const handleDragEnd = (event: DragEndEvent) => {
    if (event.over === null) return;
    workspace.moveClip(String(event.active.id), ids.indexOf(String(event.over.id)));
  };
  const exportManifest = () => {
    const { nodes, assets } = workspace.store.getState();
    const result = buildTimelineExportManifest({
      projectId: props.projectId,
      threadId: props.threadId,
      nodes,
      clips,
      assets: assets.filter((asset) => !asset.fileMissing),
    });
    if (!result.ok) {
      const count = result.missingNodeIds.length;
      toastManager.add({
        type: "error",
        title: gt`Could not export the clip list`,
        description: gt`${plural({ count }, { one: "One clip has no file. Remove it from the timeline first.", other: "Some clips have no file. Remove them from the timeline first." })}`,
      });
      return;
    }
    downloadJson(`timeline-${props.threadId}.json`, encodeManifest(result.manifest));
  };
  const mp4Reason = gt`N9 cannot join clips into an MP4 yet. Export the clip list instead.`;

  return (
    <section
      aria-label={gt`Video timeline`}
      className="flex shrink-0 flex-col border-t border-border bg-background"
    >
      <div className="flex flex-wrap items-center gap-2 px-4 py-2">
        <h2 className="shrink-0 grow text-sm font-medium tabular-nums">
          {gt`Total ${{ duration: formatSeconds(ranges.at(-1)?.endMs ?? 0) }}`}
        </h2>
        <Button size="sm" variant="outline" disabled={clips.length === 0} onClick={exportManifest}>
          <DownloadIcon />
          <T>Export clip list</T>
        </Button>
        <SharedTooltipTrigger
          label={mp4Reason}
          render={
            <Button
              size="sm"
              variant="outline"
              aria-disabled
              onClick={() =>
                toastManager.add({
                  type: "info",
                  title: gt`MP4 is not available yet`,
                  description: mp4Reason,
                })
              }
            >
              <ClapperboardIcon />
              <T>Make MP4 (not available yet)</T>
            </Button>
          }
        />
      </div>
      {clips.length === 0 ? (
        <p className="flex h-19 items-center px-4 pb-3 text-xs text-muted-foreground">
          <T>Add cards to the timeline to set their order and length.</T>
        </p>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToHorizontalAxis]}
          onDragEnd={handleDragEnd}
        >
          <SortableContext items={ids} strategy={horizontalListSortingStrategy}>
            <ol
              aria-label={gt`Clips in order`}
              className="flex h-19 gap-1 overflow-x-auto overflow-y-hidden px-4 pb-3"
            >
              {clips.map((clip, index) => (
                <TimelineClipItem
                  key={clip.nodeId}
                  workspace={workspace}
                  clip={clip}
                  position={index + 1}
                  range={ranges[index]!}
                  asset={clipDetails[index * 2] as StoredCanvasAsset | undefined}
                  title={clipDetails[index * 2 + 1] as string | undefined}
                  selected={clip.nodeId === selectedNodeId}
                />
              ))}
            </ol>
          </SortableContext>
        </DndContext>
      )}
    </section>
  );
}

function TimelineClipItem(props: {
  readonly workspace: CanvasWorkspace;
  readonly clip: TimelineClip;
  readonly position: number;
  readonly range: TimelineClipRange;
  readonly asset: StoredCanvasAsset | undefined;
  readonly title: string | undefined;
  readonly selected: boolean;
}) {
  const { workspace, clip, asset, range, position } = props;
  const { nodeId } = clip;
  const gt = useGT();
  const missing = asset === undefined || asset.fileMissing;
  const name = props.title ?? gt`Missing file`;
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: nodeId });
  return (
    <li
      ref={setNodeRef}
      style={{
        flexGrow: clip.durationMs,
        transform: CSS.Translate.toString(transform),
        transition,
      }}
      className={cn(
        "flex min-w-72 basis-0 items-center gap-1.5 rounded-lg border bg-card pr-1.5 pl-1 text-xs",
        props.selected ? "border-ring" : "border-border",
        isDragging && "relative z-10",
      )}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={gt`Reorder ${{ name }}`}
        className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing"
      >
        <GripVerticalIcon className="size-3.5" />
      </button>
      <button
        type="button"
        aria-pressed={props.selected}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onClick={() => workspace.reveal(nodeId)}
      >
        {missing ? null : (
          <img
            src={asset.thumbnail}
            alt=""
            draggable={false}
            className="h-9 w-12 shrink-0 rounded-sm bg-muted object-cover"
          />
        )}
        <span className="flex min-w-0 flex-col">
          <span className="truncate font-medium">{`${position} · ${name}`}</span>
          <span
            className={cn(
              "truncate text-2xs tabular-nums",
              missing ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {missing ? (
              <T>File missing</T>
            ) : (
              `${formatSeconds(range.startMs)} – ${formatSeconds(range.endMs)}`
            )}
          </span>
        </span>
      </button>
      <span className="w-15 shrink-0">
        <DraftInput
          type="number"
          size="sm"
          min={TIMELINE_CLIP_MIN_MS / 1000}
          step={0.1}
          aria-label={gt`Seconds on screen for ${{ name }}`}
          value={secondsInputValue(clip.durationMs)}
          onCommit={(value) => {
            if (value.trim() !== "") workspace.setClipDuration(nodeId, Number(value) * 1000);
          }}
        />
      </span>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt`Remove ${{ name }} from the timeline`}
        onClick={(event) => {
          event.currentTarget
            .closest<HTMLElement>("[data-canvas-pane]")
            ?.focus({ preventScroll: true });
          workspace.removeClip(nodeId);
        }}
      >
        <XIcon />
      </Button>
    </li>
  );
}
