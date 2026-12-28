// 职责：画板内容的纯规则：卡片尺寸与落点、片段时长上下限、卡片显示名、随素材一起移除。
// 边界：不持有状态，不读写存储；工作区与 Agent 编辑共用这一份规则。
// 不变量：视频片段不长于原片；新卡片不与已有卡片重叠。
import {
  type MediaCanvasAsset,
  type MediaCanvasNode,
  TIMELINE_CLIP_MAX_MS,
  TIMELINE_CLIP_MIN_MS,
  type TimelineClip,
} from "@n9tools/contracts";

import type { CanvasBoard } from "./canvasStorage";

export const NODE_WIDTH = 208;
export const NODE_HEIGHT = 184;
const NODE_GAP = 56;
const NODES_PER_ROW = 3;
const DEFAULT_CLIP_MS = 3_000;

/** The name a card goes by: its own, or its file's. */
export function cardTitle(
  node: Pick<MediaCanvasNode, "title"> | undefined,
  asset: Pick<MediaCanvasAsset, "name"> | undefined,
): string | undefined {
  return node?.title ?? asset?.name;
}

/** A video clip cannot outlast its file; an image can stay on screen as long as a clip may. */
export function clampClipDuration(
  durationMs: number,
  asset: Pick<MediaCanvasAsset, "durationMs"> | undefined,
): number {
  const max = Math.min(TIMELINE_CLIP_MAX_MS, asset?.durationMs ?? TIMELINE_CLIP_MAX_MS);
  return Math.max(TIMELINE_CLIP_MIN_MS, Math.min(max, Math.round(durationMs)));
}

export function newClip(
  nodeId: string,
  asset: Pick<MediaCanvasAsset, "durationMs"> | undefined,
): TimelineClip {
  return { nodeId, durationMs: clampClipDuration(asset?.durationMs ?? DEFAULT_CLIP_MS, asset) };
}

export function freePosition(nodes: ReadonlyArray<MediaCanvasNode>): { x: number; y: number } {
  for (let index = 0; ; index += 1) {
    const x = (index % NODES_PER_ROW) * (NODE_WIDTH + NODE_GAP);
    const y = Math.floor(index / NODES_PER_ROW) * (NODE_HEIGHT + NODE_GAP);
    const taken = nodes.some(
      (node) => Math.abs(node.x - x) < NODE_WIDTH && Math.abs(node.y - y) < NODE_HEIGHT,
    );
    if (!taken) return { x, y };
  }
}

export function withoutAsset(board: CanvasBoard, assetId: string): CanvasBoard {
  const nodes = board.nodes.filter((node) => node.assetId !== assetId);
  if (nodes.length === board.nodes.length) return board;
  const ids = new Set(nodes.map((node) => node.id));
  return { nodes, clips: board.clips.filter((clip) => ids.has(clip.nodeId)) };
}
