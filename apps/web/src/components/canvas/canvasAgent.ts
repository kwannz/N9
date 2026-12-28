// oxlint-disable n9code/no-untranslated-copy -- the reasons here are read by the agent, which gets English.
// 职责：Agent 看到的画板快照、版本号，以及一批操作在画板上的结果。
// 边界：只有纯函数；执行、撤销与回执由工作区和 useCanvasAgent 负责。面向模型的原因说明保持英文。
// 不变量：一批操作要么得到完整的新画板，要么原样退回并指明第几个不行；
//         快照只含名称、尺寸与时间；内容相同的画板在任何窗口都得到同一版本号。
import {
  type CanvasAgentOutcome,
  type CanvasEditOperation,
  type CanvasSnapshot,
  type MediaCanvasNode,
  timelineClipRanges,
} from "@n9tools/contracts";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

import { randomUUID } from "~/lib/utils";

import { cardTitle, freePosition, newClip } from "./canvasBoard";
import type { CanvasBoard, StoredCanvasAsset } from "./canvasStorage";

export function canvasRevision(board: CanvasBoard): string {
  const content = [
    board.nodes.map((node) => [node.id, node.assetId, node.x, node.y, node.title ?? null]),
    board.clips.map((clip) => [clip.nodeId, clip.durationMs]),
  ];
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify(content)))).slice(0, 16);
}

export function canvasSnapshot(
  board: CanvasBoard,
  assets: ReadonlyArray<StoredCanvasAsset>,
): CanvasSnapshot {
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
  const nodesById = new Map(board.nodes.map((node) => [node.id, node]));
  const ranges = timelineClipRanges(board.clips);
  const card = (node: MediaCanvasNode, range?: { startMs: number; endMs: number }) => {
    const asset = assetsById.get(node.assetId);
    return {
      cardId: node.id,
      title: cardTitle(node, asset) ?? "",
      ...range,
      x: Math.round(node.x),
      y: Math.round(node.y),
      ...(asset === undefined || asset.fileMissing
        ? { fileMissing: true as const }
        : {
            kind: asset.kind,
            width: asset.width,
            height: asset.height,
            ...(asset.durationMs === null ? {} : { fileDurationMs: asset.durationMs }),
          }),
      ...(asset === undefined || node.title === undefined ? {} : { fileName: asset.name }),
    };
  };
  const onTimeline = new Set(board.clips.map((clip) => clip.nodeId));
  const onBoard = new Set(board.nodes.map((node) => node.assetId));
  return {
    revision: canvasRevision(board),
    totalDurationMs: ranges.at(-1)?.endMs ?? 0,
    cards: [
      ...board.clips.flatMap((clip, index) => {
        const node = nodesById.get(clip.nodeId);
        return node === undefined ? [] : [card(node, ranges[index])];
      }),
      ...board.nodes.filter((node) => !onTimeline.has(node.id)).map((node) => card(node)),
    ],
    otherAssets: assets
      .filter((asset) => !onBoard.has(asset.id) && !asset.fileMissing)
      .map((asset) => ({
        assetId: asset.id,
        fileName: asset.name,
        kind: asset.kind,
        width: asset.width,
        height: asset.height,
        ...(asset.durationMs === null ? {} : { fileDurationMs: asset.durationMs }),
      })),
  };
}

/** The board after one operation, or why it cannot be done. */
function applyOperation(
  board: CanvasBoard,
  assets: ReadonlyArray<StoredCanvasAsset>,
  operation: CanvasEditOperation,
): CanvasBoard | string {
  const { nodes, clips } = board;
  if (operation.op === "add_card") {
    const asset = assets.find((candidate) => candidate.id === operation.assetId);
    if (asset === undefined || asset.fileMissing) {
      return `There is no asset "${operation.assetId}" with a file. Use an assetId from otherAssets.`;
    }
    const id = randomUUID();
    return {
      nodes: [...nodes, { id, assetId: asset.id, ...freePosition(nodes) }],
      clips: [...clips, newClip(id, asset)],
    };
  }
  const { cardId } = operation;
  const node = nodes.find((candidate) => candidate.id === cardId);
  if (node === undefined) {
    return `There is no card "${cardId}". Use a cardId from the canvas.`;
  }
  const asset = assets.find((candidate) => candidate.id === node.assetId);
  const replaceNode = (next: MediaCanvasNode) => ({
    nodes: nodes.map((candidate) => (candidate === node ? next : candidate)),
    clips,
  });
  switch (operation.op) {
    case "rename_card":
      return replaceNode({ ...node, title: operation.title });
    case "move_card":
      return replaceNode({ ...node, x: operation.x, y: operation.y });
    case "remove_card":
      return {
        nodes: nodes.filter((candidate) => candidate !== node),
        clips: clips.filter((candidate) => candidate.nodeId !== cardId),
      };
  }
  const clip = clips.find((candidate) => candidate.nodeId === cardId);
  const others = clips.filter((candidate) => candidate !== clip);
  if (operation.op === "add_clip") {
    if (clip !== undefined) return `Card "${cardId}" is already on the timeline.`;
    const position = operation.position ?? clips.length + 1;
    return position > clips.length + 1
      ? `Position ${position} is past the end: the timeline has ${clips.length} clips.`
      : { nodes, clips: clips.toSpliced(position - 1, 0, newClip(cardId, asset)) };
  }
  if (clip === undefined) return `Card "${cardId}" is not on the timeline. Use add_clip first.`;
  switch (operation.op) {
    case "remove_clip":
      return { nodes, clips: others };
    case "move_clip":
      return operation.position > clips.length
        ? `Position ${operation.position} is past the end: the timeline has ${clips.length} clips.`
        : { nodes, clips: others.toSpliced(operation.position - 1, 0, clip) };
    case "set_duration": {
      const { durationMs } = operation;
      if (asset?.durationMs != null && durationMs > asset.durationMs) {
        return `The video file is only ${asset.durationMs} ms long, so its clip cannot last ${durationMs} ms.`;
      }
      return {
        nodes,
        clips: clips.map((candidate) => (candidate === clip ? { ...clip, durationMs } : candidate)),
      };
    }
  }
}

export function applyCanvasOperations(
  board: CanvasBoard,
  assets: ReadonlyArray<StoredCanvasAsset>,
  operations: ReadonlyArray<CanvasEditOperation>,
):
  | { readonly ok: true; readonly board: CanvasBoard }
  | { readonly ok: false; readonly outcome: CanvasAgentOutcome } {
  let next = board;
  for (const [index, operation] of operations.entries()) {
    const result = applyOperation(next, assets, operation);
    if (typeof result === "string") {
      return { ok: false, outcome: { status: "refused", operation: index + 1, reason: result } };
    }
    next = result;
  }
  return { ok: true, board: next };
}
