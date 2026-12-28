// 职责：用随机操作序列守护画板不变量、撤销重做，以及 Agent 批量编辑的全有或全无。
// 边界：不打开浏览器存储；存取由 canvasStorage.browser.test.ts 覆盖。
// 不变量：片段必指向现有节点且不重复；撤销到底再重做到底，回到同一画板。
import * as fc from "fast-check";
import { type CanvasEditOperation, TIMELINE_CLIP_MIN_MS } from "@n9tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { StoredCanvasAsset } from "./canvasStorage";
import { createCanvasWorkspace, zoomViewport } from "./canvasWorkspaceStore";

const VIDEO_MS = 4_033;

function seededWorkspace(count: number) {
  const workspace = createCanvasWorkspace({ projectKey: "project", threadKey: "thread" });
  const assets = Array.from({ length: count }, (_, index): StoredCanvasAsset => ({
    id: `asset-${index}`,
    kind: index % 2 === 0 ? "image" : "video",
    name: `Scene ${index}`,
    mimeType: index % 2 === 0 ? "image/png" : "video/mp4",
    byteSize: 10,
    width: 16,
    height: 9,
    durationMs: index % 2 === 0 ? null : VIDEO_MS,
    thumbnail: "",
    addedAt: index,
    fileMissing: false,
  }));
  workspace.store.setState({ status: "ready", assets });
  for (const asset of assets) workspace.showAsset(asset.id);
  return workspace;
}

const operation = fc.record({
  kind: fc.constantFrom("move", "remove", "clip", "unclip", "order", "resize", "undo", "redo"),
  at: fc.nat({ max: 7 }),
  value: fc.integer({ min: -20_000, max: 20_000 }),
});

describe("canvas workspace", () => {
  it("keeps clips valid under any edits, and undoes and redoes all of them", () => {
    fc.assert(
      fc.property(fc.array(operation, { maxLength: 60 }), (operations) => {
        const workspace = seededWorkspace(6);
        const { store } = workspace;
        const ids = store.getState().nodes.map((node) => node.id);
        const start = workspace.board();
        expect(start.clips).toHaveLength(6);
        store.setState({ past: [] });
        for (const { kind, at, value } of operations) {
          const id = ids[at % ids.length]!;
          if (kind === "move") {
            workspace.select(id);
            workspace.nudge(value, -value, false);
          } else if (kind === "remove") workspace.removeNode(id);
          else if (kind === "clip") workspace.addClip(id);
          else if (kind === "unclip") workspace.removeClip(id);
          else if (kind === "order") workspace.moveClip(id, at);
          else if (kind === "resize") workspace.setClipDuration(id, value);
          else if (kind === "undo") workspace.undo();
          else workspace.redo();

          const { nodes, clips, assets, selectedNodeId } = store.getState();
          const nodeIds = nodes.map((node) => node.id);
          expect(new Set(clips.map((clip) => clip.nodeId)).size).toBe(clips.length);
          for (const clip of clips) {
            const node = nodes.find((entry) => entry.id === clip.nodeId);
            const asset = assets.find((entry) => entry.id === node?.assetId);
            expect(asset).toBeDefined();
            expect(clip.durationMs).toBeGreaterThanOrEqual(TIMELINE_CLIP_MIN_MS);
            if (asset?.durationMs != null) {
              expect(clip.durationMs).toBeLessThanOrEqual(asset.durationMs);
            }
          }
          if (selectedNodeId !== null) expect(nodeIds).toContain(selectedNodeId);
        }
        while (store.getState().future.length > 0) workspace.redo();
        const end = workspace.board();
        while (store.getState().past.length > 0) workspace.undo();
        expect(workspace.board()).toEqual(start);
        while (store.getState().future.length > 0) workspace.redo();
        expect(workspace.board()).toEqual(end);
      }),
    );
  });

  it("applies an agent's operations all or not at all, as one undo step", () => {
    const agentOperation = fc.record({
      op: fc.constantFrom<CanvasEditOperation["op"]>(
        "set_duration",
        "move_clip",
        "rename_card",
        "move_card",
        "add_clip",
        "remove_clip",
        "add_card",
        "remove_card",
      ),
      // Now and then a card or asset that does not exist.
      at: fc.nat({ max: 8 }),
      position: fc.integer({ min: 1, max: 8 }),
      // Some are longer than the videos.
      durationMs: fc.integer({ min: TIMELINE_CLIP_MIN_MS, max: VIDEO_MS * 2 }),
    });
    const seen = { done: 0, refused: 0 };
    fc.assert(
      fc.property(fc.array(agentOperation, { minLength: 1, maxLength: 12 }), (drafts) => {
        const workspace = seededWorkspace(6);
        const { store } = workspace;
        // One asset without a card, for add_card.
        workspace.removeNode(store.getState().nodes[5]!.id);
        store.setState({ past: [] });
        const before = workspace.board();
        const read = workspace.runForAgent({ type: "read" }).outcome;
        if (read.status !== "done") throw new Error("Reading always works.");
        const operations = drafts.map(({ op, at, position, durationMs }): CanvasEditOperation => {
          const cardId = before.nodes[at]?.id ?? "no-such-card";
          switch (op) {
            case "set_duration":
              return { op, cardId, durationMs };
            case "move_clip":
            case "add_clip":
              return { op, cardId, position };
            case "rename_card":
              return { op, cardId, title: `Shot ${position}` };
            case "move_card":
              return { op, cardId, x: position, y: durationMs };
            case "add_card":
              return { op, assetId: `asset-${at}` };
            default:
              return { op, cardId };
          }
        });
        const { outcome, undo } = workspace.runForAgent({
          type: "edit",
          revision: read.snapshot.revision,
          operations,
        });
        if (outcome.status === "refused") {
          seen.refused += 1;
          expect(workspace.board()).toEqual(before);
          expect(store.getState().past).toEqual([]);
          expect(undo).toBeUndefined();
          return;
        }
        seen.done += 1;
        if (outcome.status !== "done") throw new Error("The revision is the one just read.");
        const { cards, totalDurationMs } = outcome.snapshot;
        const timed = cards.filter((card) => card.endMs !== undefined);
        expect(timed.map((card) => card.cardId)).toEqual(
          workspace.board().clips.map((clip) => clip.nodeId),
        );
        let end = 0;
        for (const card of timed) {
          expect(card.startMs).toBe(end);
          end = card.endMs!;
          expect(end - card.startMs!).toBeLessThanOrEqual(card.fileDurationMs ?? Infinity);
        }
        expect(totalDurationMs).toBe(end);
        expect(store.getState().past).toHaveLength(1);
        expect(undo?.()).toBe(true);
        expect(workspace.board()).toEqual(before);
      }),
      { numRuns: 300 },
    );
    expect(seen.done).toBeGreaterThan(5);
    expect(seen.refused).toBeGreaterThan(5);
  });

  it("undoes all of one turn's edits together, and never the user's own with them", () => {
    const step = fc.record({
      by: fc.constantFrom("run-1", "run-1", "run-2", "no-run", "user", "drag", "undo"),
      at: fc.nat({ max: 3 }),
      changes: fc.integer({ min: 1, max: 3 }),
    });
    const seen = { joined: 0, separate: 0 };
    fc.assert(
      fc.property(fc.array(step, { maxLength: 20 }), (steps) => {
        const workspace = seededWorkspace(4);
        const { store } = workspace;
        store.setState({ past: [] });
        const ids = store.getState().nodes.map((node) => node.id);
        // What one undo each should go back to, oldest first.
        const expected: Array<ReturnType<typeof workspace.board>> = [];
        const joinable = { run: "", changes: 0 };
        for (const [index, { by, at, changes }] of steps.entries()) {
          const cardId = ids[at]!;
          const before = workspace.board();
          if (by === "undo") {
            workspace.undo();
            expect(workspace.board()).toEqual(expected.pop() ?? before);
            joinable.run = "";
          } else if (by === "user") {
            workspace.renameNode(cardId, `Mine ${index}`);
            expected.push(before);
            joinable.run = "";
          } else if (by === "drag") {
            workspace.dragNode(cardId, index, index);
            workspace.finishMove(before);
            expected.push(before);
            joinable.run = "";
          } else {
            const read = workspace.runForAgent({ type: "read" }).outcome;
            if (read.status !== "done") throw new Error("Reading always works.");
            const edited = workspace.runForAgent(
              {
                type: "edit",
                revision: read.snapshot.revision,
                operations: Array.from({ length: changes }, (_, count) => ({
                  op: "rename_card" as const,
                  cardId,
                  title: `Shot ${index}.${count}`,
                })),
              },
              by === "no-run" ? undefined : by,
            );
            if (joinable.run === by) {
              seen.joined += 1;
              joinable.changes += changes;
            } else {
              seen.separate += 1;
              expected.push(before);
              joinable.run = by === "no-run" ? "" : by;
              joinable.changes = changes;
            }
            expect(edited.changes).toBe(joinable.changes);
          }
          expect(store.getState().past).toHaveLength(expected.length);
        }
        for (const board of expected.toReversed()) {
          workspace.undo();
          expect(workspace.board()).toEqual(board);
        }
      }),
      { numRuns: 300 },
    );
    expect(seen.joined).toBeGreaterThan(20);
    expect(seen.separate).toBeGreaterThan(20);
  });

  it("refuses an agent's edit of an older board, and never undoes the user's own change", () => {
    const workspace = seededWorkspace(3);
    const [first, second] = workspace.store.getState().nodes;
    const read = workspace.runForAgent({ type: "read" }).outcome;
    if (read.status !== "done") throw new Error("Reading always works.");
    const rename = (revision: string) =>
      workspace.runForAgent({
        type: "edit",
        revision,
        operations: [{ op: "rename_card", cardId: first!.id, title: "Opening" }],
      });

    workspace.setClipDuration(second!.id, 1_000);
    const stale = rename(read.snapshot.revision).outcome;
    expect(stale.status).toBe("changed");
    expect(workspace.store.getState().nodes[0]!.title).toBeUndefined();

    if (stale.status !== "changed") return;
    const { undo } = rename(stale.snapshot.revision);
    workspace.renameNode(second!.id, "Mine");
    expect(undo?.()).toBe(false);
    expect(workspace.store.getState().nodes.map((node) => node.title)).toEqual([
      "Opening",
      "Mine",
      undefined,
    ]);
  });

  it("keeps the point under the pointer still at any zoom", () => {
    const coordinate = fc.double({ min: -5_000, max: 5_000, noNaN: true });
    fc.assert(
      fc.property(
        coordinate,
        coordinate,
        fc.double({ min: 0.1, max: 3, noNaN: true }),
        fc.double({ min: 0.001, max: 50, noNaN: true }),
        coordinate,
        coordinate,
        (x, y, zoom, nextZoom, atX, atY) => {
          const next = zoomViewport({ x, y, zoom }, nextZoom, { x: atX, y: atY });
          expect((atX - next.x) / next.zoom).toBeCloseTo((atX - x) / zoom, 4);
          expect((atY - next.y) / next.zoom).toBeCloseTo((atY - y) / zoom, 4);
        },
      ),
    );
  });
});
