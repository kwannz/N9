// 职责：一个线程画板的状态：素材、节点、时间轴、视口、选中与撤销历史，以及它们的存盘时机。
// 边界：不渲染、不弹提示；文件读取走 canvasImport，存取走 canvasStorage，起止时间由契约推导。
// 不变量：每个片段都指向画板上的一个节点且不重复；撤销只恢复画板内容，已删除的素材不会随撤销回来；
//         未读完存储前不写入，因此读取失败不会用空画板覆盖已有内容。
import {
  CANVAS_CARD_TITLE_MAX_LENGTH,
  type CanvasAgentAction,
  type CanvasAgentOutcome,
  type MediaCanvasAsset,
} from "@n9tools/contracts";
import { createStore } from "zustand";

import { randomUUID } from "~/lib/utils";

import { applyCanvasOperations, canvasRevision, canvasSnapshot } from "./canvasAgent";
import {
  clampClipDuration,
  freePosition,
  newClip,
  NODE_HEIGHT,
  NODE_WIDTH,
  withoutAsset,
} from "./canvasBoard";
import { type ImportFailure, readMediaFile } from "./canvasImport";
import {
  type CanvasBoard,
  type CanvasScope,
  type CanvasViewport,
  hasRoomFor,
  keepCanvasStorage,
  openCanvasStorage,
  type StoredCanvasAsset,
} from "./canvasStorage";

const BOARD_MARGIN = 40;
/** Clears the toolbar over the top of the stage. */
const BOARD_TOP = 64;
const HISTORY_LIMIT = 100;
const VIEWPORT_SAVE_DELAY_MS = 300;
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 3;

const EMPTY_BOARD: CanvasBoard = { nodes: [], clips: [] };

export interface CanvasState extends CanvasBoard {
  readonly status: "loading" | "ready" | "failed";
  readonly assets: ReadonlyArray<StoredCanvasAsset>;
  readonly viewport: CanvasViewport;
  readonly selectedNodeId: string | null;
  readonly past: ReadonlyArray<CanvasBoard>;
  readonly future: ReadonlyArray<CanvasBoard>;
  readonly importing: boolean;
}

/** Zooms around a point of the stage, so what is under the pointer stays there. */
export function zoomViewport(
  viewport: CanvasViewport,
  zoom: number,
  at: { readonly x: number; readonly y: number },
): CanvasViewport {
  const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));
  const scale = next / viewport.zoom;
  return {
    x: at.x - (at.x - viewport.x) * scale,
    y: at.y - (at.y - viewport.y) * scale,
    zoom: next,
  };
}

export function createCanvasWorkspace(scope: CanvasScope) {
  const store = createStore<CanvasState>(() => ({
    ...EMPTY_BOARD,
    status: "loading",
    assets: [],
    viewport: { x: BOARD_MARGIN, y: BOARD_TOP, zoom: 1 },
    selectedNodeId: null,
    past: [],
    future: [],
    importing: false,
  }));
  const { getState: get, setState: set } = store;
  let storage: ReturnType<typeof openCanvasStorage> | null = null;
  let stage = { width: 0, height: 0 };
  let viewportTimer: ReturnType<typeof setTimeout> | null = null;
  let onSaveFailed = () => {};
  /** The last undo step while it is an agent run's own; that run's next edit joins it. */
  let agentStep: {
    readonly runId: string;
    readonly before: CanvasBoard;
    readonly changes: number;
  } | null = null;

  const board = (): CanvasBoard => ({ nodes: get().nodes, clips: get().clips });
  const saveBoard = () => {
    void storage?.saveBoard(board()).catch(() => onSaveFailed());
  };
  const flushViewport = () => {
    if (viewportTimer === null) return;
    clearTimeout(viewportTimer);
    viewportTimer = null;
    // Losing where the board was scrolled to is not worth interrupting anyone.
    void storage?.saveViewport(get().viewport).catch(() => undefined);
  };
  const setViewport = (viewport: CanvasViewport) => {
    set({ viewport });
    if (viewportTimer !== null) clearTimeout(viewportTimer);
    viewportTimer = setTimeout(flushViewport, VIEWPORT_SAVE_DELAY_MS);
  };
  const showBoard = (next: CanvasBoard) => {
    agentStep = null;
    set((state) => ({
      nodes: next.nodes,
      clips: next.clips,
      selectedNodeId: next.nodes.some((node) => node.id === state.selectedNodeId)
        ? state.selectedNodeId
        : null,
    }));
  };
  /** One undoable change. `before` is the board to return to when a drag has already moved on. */
  const edit = (next: Partial<CanvasBoard>, before = board()) => {
    set({ past: [...get().past, before].slice(-HISTORY_LIMIT), future: [] });
    showBoard({ ...board(), ...next });
    saveBoard();
  };
  const assetOf = (nodeId: string) => {
    const assetId = get().nodes.find((node) => node.id === nodeId)?.assetId;
    return get().assets.find((asset) => asset.id === assetId);
  };
  const place = (assets: ReadonlyArray<MediaCanvasAsset>) => {
    if (assets.length === 0) return;
    const nodes = [...get().nodes];
    const clips = [...get().clips];
    for (const asset of assets) {
      const id = randomUUID();
      nodes.push({ id, assetId: asset.id, ...freePosition(nodes) });
      clips.push(newClip(id, asset));
    }
    edit({ nodes, clips });
    actions.reveal(nodes.at(-1)!.id);
  };

  const load = async () => {
    const current = storage;
    if (current === null) return;
    set({ status: "loading" });
    try {
      const [assets, loaded, viewport] = await Promise.all([
        current.loadAssets(),
        current.loadBoard(),
        current.loadViewport(),
      ]);
      if (storage !== current) return;
      showBoard(loaded);
      set({ status: "ready", assets, ...(viewport === null ? {} : { viewport }) });
    } catch {
      if (storage === current) set({ status: "failed" });
    }
  };
  const reload = async (kind: "assets" | "board") => {
    const current = storage;
    if (current === null || get().status !== "ready") return;
    try {
      if (kind === "assets") {
        const assets = await current.loadAssets();
        if (storage === current) set({ assets });
      } else {
        const loaded = await current.loadBoard();
        if (storage === current) showBoard(loaded);
      }
    } catch {
      // What is on screen stays; the next change asks again.
    }
  };

  const actions = {
    /** Starts reading and saving; the returned function writes what is pending and stops. */
    open(options: { readonly onSaveFailed: () => void }) {
      onSaveFailed = options.onSaveFailed;
      storage = openCanvasStorage(scope, (kind) => void reload(kind));
      void load();
      return () => {
        flushViewport();
        storage?.close();
        storage = null;
      };
    },
    retry: () => void load(),

    async importFiles(
      files: ReadonlyArray<File>,
    ): Promise<ReadonlyArray<{ readonly name: string; readonly reason: ImportFailure }>> {
      const target = storage;
      if (target === null || get().status !== "ready" || get().importing) return [];
      set({ importing: true });
      void keepCanvasStorage();
      const failures: Array<{ name: string; reason: ImportFailure }> = [];
      const added: StoredCanvasAsset[] = [];
      // One at a time: decoding several large videos at once can exhaust the tab's memory.
      for (const file of files) {
        const details = await readMediaFile(file);
        if (typeof details === "string") {
          failures.push({ name: file.name, reason: details });
          continue;
        }
        if (!(await hasRoomFor(file.size))) {
          failures.push({ name: file.name, reason: "no-space" });
          continue;
        }
        const asset = {
          ...details,
          id: randomUUID(),
          name: file.name.trim() || details.kind,
          mimeType: file.type,
          byteSize: file.size,
          addedAt: Date.now(),
        };
        try {
          await target.putAsset(asset, file);
          added.push({ ...asset, fileMissing: false });
        } catch (error) {
          const full = error instanceof DOMException && error.name === "QuotaExceededError";
          failures.push({ name: file.name, reason: full ? "no-space" : "not-saved" });
        }
      }
      // A second reload can already list an asset this import announced.
      const known = new Set(added.map((asset) => asset.id));
      set({
        importing: false,
        assets: [...get().assets.filter((asset) => !known.has(asset.id)), ...added],
      });
      // The view closed meanwhile: the files are in the project's assets, off this board.
      if (storage === target) place(added);
      return failures;
    },
    /** Frees the file. Its cards leave this board and its history; other boards show it missing. */
    async deleteAsset(assetId: string): Promise<boolean> {
      const target = storage;
      if (target === null) return false;
      try {
        await target.deleteAsset(assetId);
      } catch {
        return false;
      }
      const state = get();
      const next = withoutAsset(board(), assetId);
      const changed = next.nodes !== state.nodes;
      set({
        assets: state.assets.filter((asset) => asset.id !== assetId),
        past: state.past.map((entry) => withoutAsset(entry, assetId)),
        future: state.future.map((entry) => withoutAsset(entry, assetId)),
      });
      if (changed) {
        showBoard(next);
        saveBoard();
      }
      return true;
    },
    /** Shows the asset's card, adding one when the board has none. */
    showAsset(assetId: string) {
      const node = get().nodes.find((candidate) => candidate.assetId === assetId);
      if (node) return actions.reveal(node.id);
      place(get().assets.filter((asset) => asset.id === assetId));
    },

    select: (nodeId: string | null) => {
      const { selectedNodeId, nodes } = get();
      if (selectedNodeId === nodeId) return;
      if (nodeId !== null && !nodes.some((node) => node.id === nodeId)) return;
      set({ selectedNodeId: nodeId });
    },
    /** Selects a node and pans only as far as needed to bring it into view. */
    reveal(nodeId: string) {
      const node = get().nodes.find((candidate) => candidate.id === nodeId);
      if (!node) return;
      actions.select(nodeId);
      const { x, y, zoom } = get().viewport;
      const shift = (start: number, size: number, available: number, inset: number) => {
        if (start < inset || size > available - inset - BOARD_MARGIN) return inset - start;
        return Math.min(0, available - BOARD_MARGIN - size - start);
      };
      const dx = shift(x + node.x * zoom, NODE_WIDTH * zoom, stage.width, BOARD_MARGIN);
      const dy = shift(y + node.y * zoom, NODE_HEIGHT * zoom, stage.height, BOARD_TOP);
      if (dx !== 0 || dy !== 0) setViewport({ x: x + dx, y: y + dy, zoom });
    },
    /** Follows a drag without saving or touching history; `finishMove` does both once. */
    dragNode(nodeId: string, x: number, y: number) {
      agentStep = null;
      set({ nodes: get().nodes.map((node) => (node.id === nodeId ? { ...node, x, y } : node)) });
    },
    finishMove(before: CanvasBoard) {
      edit({}, before);
    },
    /** A held key repeats, and all of its steps undo together. */
    nudge(dx: number, dy: number, repeat: boolean) {
      const { selectedNodeId, nodes } = get();
      const node = nodes.find((candidate) => candidate.id === selectedNodeId);
      if (!node) return;
      const before = board();
      actions.dragNode(node.id, node.x + dx, node.y + dy);
      if (repeat) saveBoard();
      else edit({}, before);
      actions.reveal(node.id);
    },
    /** An empty name goes back to the file's. */
    renameNode(nodeId: string, name: string) {
      const { nodes } = get();
      const node = nodes.find((candidate) => candidate.id === nodeId);
      if (!node) return;
      const text = name.trim().slice(0, CANVAS_CARD_TITLE_MAX_LENGTH).trim();
      const { title, ...untitled } = node;
      const next = text === "" || text === assetOf(nodeId)?.name ? undefined : text;
      if (next === title) return;
      const renamed = next === undefined ? untitled : { ...untitled, title: next };
      edit({ nodes: nodes.map((candidate) => (candidate === node ? renamed : candidate)) });
    },
    removeNode(nodeId: string) {
      const { nodes, clips } = get();
      if (!nodes.some((node) => node.id === nodeId)) return;
      edit({
        nodes: nodes.filter((node) => node.id !== nodeId),
        clips: clips.filter((clip) => clip.nodeId !== nodeId),
      });
    },
    undo() {
      const { past, future } = get();
      const previous = past.at(-1);
      if (previous === undefined) return;
      set({ past: past.slice(0, -1), future: [board(), ...future] });
      showBoard(previous);
      saveBoard();
    },
    redo() {
      const { past, future } = get();
      const next = future[0];
      if (next === undefined) return;
      set({ past: [...past, board()], future: future.slice(1) });
      showBoard(next);
      saveBoard();
    },

    /**
     * Carries out what the thread's agent asked, as the user's own edits are. Edits of one run are
     * one undo step until the user changes something in between. `changes` counts that step's, and
     * `undo` takes it back, unless something was changed after it.
     */
    runForAgent(
      action: CanvasAgentAction,
      runId?: string,
    ): {
      readonly outcome: CanvasAgentOutcome;
      readonly changes?: number;
      readonly undo?: () => boolean;
    } {
      const current = board();
      const snapshot = () => canvasSnapshot(board(), get().assets);
      if (action.type === "read") return { outcome: { status: "done", snapshot: snapshot() } };
      if (action.revision !== canvasRevision(current)) {
        return { outcome: { status: "changed", snapshot: snapshot() } };
      }
      const result = applyCanvasOperations(current, get().assets, action.operations);
      if (!result.ok) return { outcome: result.outcome };
      const joined = agentStep !== null && agentStep.runId === runId ? agentStep : null;
      const before = joined?.before ?? current;
      const changes = (joined?.changes ?? 0) + action.operations.length;
      if (joined === null) {
        edit(result.board, before);
      } else {
        showBoard(result.board);
        saveBoard();
      }
      if (runId !== undefined) agentStep = { runId, before, changes };
      return {
        outcome: { status: "done", snapshot: snapshot() },
        changes,
        undo: () => {
          if (get().past.at(-1) !== before) return false;
          actions.undo();
          return true;
        },
      };
    },

    addClip(nodeId: string) {
      const { nodes, clips } = get();
      if (!nodes.some((node) => node.id === nodeId)) return;
      if (clips.some((clip) => clip.nodeId === nodeId)) return;
      edit({ clips: [...clips, newClip(nodeId, assetOf(nodeId))] });
    },
    removeClip(nodeId: string) {
      const clips = get().clips.filter((clip) => clip.nodeId !== nodeId);
      if (clips.length !== get().clips.length) edit({ clips });
    },
    moveClip(nodeId: string, toIndex: number) {
      const { clips } = get();
      const clip = clips.find((candidate) => candidate.nodeId === nodeId);
      if (!clip || clips[toIndex] === clip) return;
      edit({ clips: clips.filter((candidate) => candidate !== clip).toSpliced(toIndex, 0, clip) });
    },
    setClipDuration(nodeId: string, durationMs: number) {
      if (!Number.isFinite(durationMs)) return;
      const { clips } = get();
      const next = clampClipDuration(durationMs, assetOf(nodeId));
      if (clips.find((clip) => clip.nodeId === nodeId)?.durationMs === next) return;
      edit({
        clips: clips.map((clip) => (clip.nodeId === nodeId ? { ...clip, durationMs: next } : clip)),
      });
    },

    resizeStage(width: number, height: number) {
      stage = { width, height };
    },
    pan(dx: number, dy: number) {
      const { x, y, zoom } = get().viewport;
      setViewport({ x: x + dx, y: y + dy, zoom });
    },
    zoomTo(zoom: number, at = { x: stage.width / 2, y: stage.height / 2 }) {
      setViewport(zoomViewport(get().viewport, zoom, at));
    },
    /** Back to 100% with the board's top left corner in view. */
    resetView() {
      const { nodes } = get();
      const left = nodes.reduce((min, node) => Math.min(min, node.x), nodes[0]?.x ?? 0);
      const top = nodes.reduce((min, node) => Math.min(min, node.y), nodes[0]?.y ?? 0);
      setViewport({ x: BOARD_MARGIN - left, y: BOARD_TOP - top, zoom: 1 });
    },
    board,
  };
  return { store, ...actions };
}

export type CanvasWorkspace = ReturnType<typeof createCanvasWorkspace>;
