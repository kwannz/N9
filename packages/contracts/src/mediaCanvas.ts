// 职责：画布模式的素材、节点、时间轴片段与导出清单契约，由片段顺序推导起止时间的唯一实现，以及 Agent 读改画板的消息。
// 边界：只有 Schema 与纯函数；素材文件、画布视口与历史由客户端自存，合成视频的服务端只读清单，Agent 的操作由打开画布的页面执行。
// 不变量：时间一律为整数毫秒；清单从 0 开始首尾相接，末尾等于总时长，且每个片段的素材都在清单内。
import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const TIMELINE_CLIP_MIN_MS = 100;
export const TIMELINE_CLIP_MAX_MS = 60 * 60_000;

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const MediaCanvasAsset = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literals(["image", "video"]),
  name: TrimmedNonEmptyString,
  mimeType: TrimmedNonEmptyString,
  byteSize: PositiveInt,
  width: PositiveInt,
  height: PositiveInt,
  /** Null for an image, and for a video whose file does not say how long it is. */
  durationMs: Schema.NullOr(PositiveInt),
});
export type MediaCanvasAsset = typeof MediaCanvasAsset.Type;

export const CANVAS_CARD_TITLE_MAX_LENGTH = 120;
const CanvasCardTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CANVAS_CARD_TITLE_MAX_LENGTH),
);

export const MediaCanvasNode = Schema.Struct({
  id: TrimmedNonEmptyString,
  assetId: TrimmedNonEmptyString,
  x: Schema.Finite,
  y: Schema.Finite,
  /** The card's own name. Without one it goes by its file's name. */
  title: Schema.optionalKey(CanvasCardTitle),
});
export type MediaCanvasNode = typeof MediaCanvasNode.Type;

const ClipDurationMs = Schema.Int.check(
  Schema.isBetween({ minimum: TIMELINE_CLIP_MIN_MS, maximum: TIMELINE_CLIP_MAX_MS }),
);

/** A node's place in the video. Its position in the list is its order, so it stores no times. */
export const TimelineClip = Schema.Struct({
  nodeId: TrimmedNonEmptyString,
  durationMs: ClipDurationMs,
});
export type TimelineClip = typeof TimelineClip.Type;

export const TimelineManifestClip = Schema.Struct({
  nodeId: TrimmedNonEmptyString,
  assetId: TrimmedNonEmptyString,
  title: Schema.optionalKey(CanvasCardTitle),
  startMs: NonNegativeInt,
  endMs: NonNegativeInt,
});
export type TimelineManifestClip = typeof TimelineManifestClip.Type;

export const TimelineExportManifest = Schema.Struct({
  version: Schema.Literal(1),
  projectId: ProjectId,
  threadId: ThreadId,
  totalDurationMs: NonNegativeInt,
  assets: Schema.Array(MediaCanvasAsset),
  clips: Schema.Array(TimelineManifestClip),
}).check(
  Schema.makeFilter(
    (manifest) => {
      const assetIds = new Set(manifest.assets.map((asset) => asset.id));
      let end = 0;
      for (const clip of manifest.clips) {
        if (clip.startMs !== end || clip.endMs - clip.startMs < TIMELINE_CLIP_MIN_MS) return false;
        if (!assetIds.has(clip.assetId)) return false;
        end = clip.endMs;
      }
      return end === manifest.totalDurationMs;
    },
    { expected: "clips that follow each other from 0 to the total, each with a listed asset" },
  ),
);
export type TimelineExportManifest = typeof TimelineExportManifest.Type;

export interface TimelineClipRange {
  readonly startMs: number;
  readonly endMs: number;
}

/** Start and end of each clip, in order. The last end is the total. */
export function timelineClipRanges(
  clips: ReadonlyArray<Pick<TimelineClip, "durationMs">>,
): ReadonlyArray<TimelineClipRange> {
  let endMs = 0;
  return clips.map((clip) => {
    const startMs = endMs;
    endMs += clip.durationMs;
    return { startMs, endMs };
  });
}

/** The manifest of a timeline, or the clips whose node or asset is gone. */
export function buildTimelineExportManifest(input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly nodes: ReadonlyArray<MediaCanvasNode>;
  readonly clips: ReadonlyArray<TimelineClip>;
  readonly assets: ReadonlyArray<MediaCanvasAsset>;
}):
  | { readonly ok: true; readonly manifest: TimelineExportManifest }
  | { readonly ok: false; readonly missingNodeIds: ReadonlyArray<string> } {
  const nodesById = new Map(input.nodes.map((node) => [node.id, node]));
  const assetsById = new Map(input.assets.map((asset) => [asset.id, asset]));
  const ranges = timelineClipRanges(input.clips);
  const used = new Map<string, MediaCanvasAsset>();
  const missingNodeIds: string[] = [];
  const clips: TimelineManifestClip[] = [];
  input.clips.forEach((clip, index) => {
    const node = nodesById.get(clip.nodeId);
    const asset = assetsById.get(node?.assetId ?? "");
    if (asset === undefined) {
      missingNodeIds.push(clip.nodeId);
      return;
    }
    used.set(asset.id, asset);
    clips.push({
      nodeId: clip.nodeId,
      assetId: asset.id,
      ...(node?.title === undefined ? {} : { title: node.title }),
      ...ranges[index]!,
    });
  });
  if (missingNodeIds.length > 0) return { ok: false, missingNodeIds };
  return {
    ok: true,
    manifest: {
      version: 1,
      projectId: input.projectId,
      threadId: input.threadId,
      totalDurationMs: ranges.at(-1)?.endMs ?? 0,
      assets: [...used.values()].map((asset) => ({
        id: asset.id,
        kind: asset.kind,
        name: asset.name,
        mimeType: asset.mimeType,
        byteSize: asset.byteSize,
        width: asset.width,
        height: asset.height,
        durationMs: asset.durationMs,
      })),
      clips,
    },
  };
}

const CardId = TrimmedNonEmptyString;
/** 1-based, as people count shots. */
const TimelinePosition = PositiveInt;

/** One change an agent makes. A card's id is its node's id, on the canvas and on the timeline. */
export const CanvasEditOperation = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("set_duration"),
    cardId: CardId,
    durationMs: ClipDurationMs,
  }),
  Schema.Struct({ op: Schema.Literal("move_clip"), cardId: CardId, position: TimelinePosition }),
  Schema.Struct({ op: Schema.Literal("rename_card"), cardId: CardId, title: CanvasCardTitle }),
  Schema.Struct({
    op: Schema.Literal("move_card"),
    cardId: CardId,
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  Schema.Struct({
    op: Schema.Literal("add_clip"),
    cardId: CardId,
    position: Schema.optionalKey(TimelinePosition),
  }),
  Schema.Struct({ op: Schema.Literal("remove_clip"), cardId: CardId }),
  Schema.Struct({ op: Schema.Literal("add_card"), assetId: TrimmedNonEmptyString }).annotate({
    description: "Puts an asset from `otherAssets` on the canvas and at the end of the timeline.",
  }),
  Schema.Struct({ op: Schema.Literal("remove_card"), cardId: CardId }),
]);
export type CanvasEditOperation = typeof CanvasEditOperation.Type;

export const CanvasEditOperations = Schema.Array(CanvasEditOperation).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
);

/** What an agent sees of a board: names, sizes and times, never the files. */
export const CanvasSnapshot = Schema.Struct({
  revision: TrimmedNonEmptyString,
  totalDurationMs: NonNegativeInt,
  /** Cards on the timeline come first, in its order; only they have times. */
  cards: Schema.Array(
    Schema.Struct({
      cardId: CardId,
      title: Schema.String,
      startMs: Schema.optionalKey(NonNegativeInt),
      endMs: Schema.optionalKey(NonNegativeInt),
      x: Schema.Finite,
      y: Schema.Finite,
      kind: Schema.optionalKey(Schema.Literals(["image", "video"])),
      width: Schema.optionalKey(PositiveInt),
      height: Schema.optionalKey(PositiveInt),
      /** A video's own length, which its clip cannot exceed. */
      fileDurationMs: Schema.optionalKey(PositiveInt),
      fileName: Schema.optionalKey(Schema.String),
      fileMissing: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  /** Project assets with no card on this board. */
  otherAssets: Schema.Array(
    Schema.Struct({
      assetId: TrimmedNonEmptyString,
      fileName: Schema.String,
      kind: Schema.Literals(["image", "video"]),
      width: PositiveInt,
      height: PositiveInt,
      fileDurationMs: Schema.optionalKey(PositiveInt),
    }),
  ),
});
export type CanvasSnapshot = typeof CanvasSnapshot.Type;

export const CanvasAgentAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("read") }),
  Schema.Struct({
    type: Schema.Literal("edit"),
    revision: TrimmedNonEmptyString,
    operations: CanvasEditOperations,
  }),
]);
export type CanvasAgentAction = typeof CanvasAgentAction.Type;

/** Sent to the page that shows the board, which carries it out and reports back. */
export const CanvasAgentRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  /** The run the agent is in, so its edits undo together. Older servers leave it out. */
  runId: Schema.optionalKey(RunId),
  action: CanvasAgentAction,
});
export type CanvasAgentRequest = typeof CanvasAgentRequest.Type;

export const CanvasAgentOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("done"), snapshot: CanvasSnapshot }),
  /** The board is not the one the edit was made for. Nothing changed. */
  Schema.Struct({ status: Schema.Literal("changed"), snapshot: CanvasSnapshot }),
  /** One operation cannot be done, so none was. */
  Schema.Struct({
    status: Schema.Literal("refused"),
    operation: PositiveInt,
    reason: Schema.String,
  }),
]);
export type CanvasAgentOutcome = typeof CanvasAgentOutcome.Type;

export const CanvasSubscribeAgentRequestsInput = Schema.Struct({ threadId: ThreadId });
export type CanvasSubscribeAgentRequestsInput = typeof CanvasSubscribeAgentRequestsInput.Type;

export const CanvasReportInput = Schema.Union([
  /** The person just used this window's canvas, so agents reach this one. */
  Schema.Struct({ type: Schema.Literal("active"), threadId: ThreadId }),
  Schema.Struct({
    type: Schema.Literal("outcome"),
    threadId: ThreadId,
    requestId: TrimmedNonEmptyString,
    outcome: CanvasAgentOutcome,
  }),
]);
export type CanvasReportInput = typeof CanvasReportInput.Type;
