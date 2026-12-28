// 职责：证明任意排序、改时长、增删片段后，导出清单的时间仍连续且总和一致。
// 边界：只测契约里的纯函数与 Schema；画布交互由 web 侧负责。
// 不变量：生成的操作序列确实包含排序与改时长，断言不会因空输入而空过。
import * as fc from "fast-check";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProjectId, ThreadId } from "./baseSchemas.ts";
import {
  buildTimelineExportManifest,
  type MediaCanvasAsset,
  type MediaCanvasNode,
  TIMELINE_CLIP_MAX_MS,
  TIMELINE_CLIP_MIN_MS,
  type TimelineClip,
  TimelineExportManifest,
} from "./mediaCanvas.ts";

const encode = Schema.encodeSync(TimelineExportManifest);
const accepts = Schema.is(TimelineExportManifest);

const asset = (id: string): MediaCanvasAsset => ({
  id,
  kind: "image",
  name: `${id}.png`,
  mimeType: "image/png",
  byteSize: 1,
  width: 16,
  height: 9,
  durationMs: null,
});
const build = (
  clips: ReadonlyArray<TimelineClip>,
  nodes: ReadonlyArray<MediaCanvasNode>,
  assets: ReadonlyArray<MediaCanvasAsset>,
) =>
  buildTimelineExportManifest({
    projectId: ProjectId.make("project-1"),
    threadId: ThreadId.make("thread-1"),
    clips,
    nodes,
    assets,
  });

const duration = fc.integer({ min: TIMELINE_CLIP_MIN_MS, max: TIMELINE_CLIP_MAX_MS });
const operation = fc.oneof(
  fc.record({ kind: fc.constant("move" as const), from: fc.nat(), to: fc.nat() }),
  fc.record({ kind: fc.constant("resize" as const), at: fc.nat(), durationMs: duration }),
  fc.record({ kind: fc.constant("remove" as const), at: fc.nat() }),
);

describe("timeline export manifest", () => {
  it("stays contiguous and adds up after any reordering, resizing and removal", () => {
    fc.assert(
      fc.property(
        fc.array(duration, { minLength: 1, maxLength: 30 }),
        fc.array(operation, { maxLength: 40 }),
        (durations, operations) => {
          const nodes = durations.map((_, index) => ({
            id: `node-${index}`,
            // Two cards can show the same asset.
            assetId: `asset-${index % 7}`,
            x: 0,
            y: 0,
          }));
          let clips: ReadonlyArray<TimelineClip> = durations.map((durationMs, index) => ({
            nodeId: `node-${index}`,
            durationMs,
          }));
          for (const step of operations) {
            if (clips.length === 0) break;
            if (step.kind === "move") {
              const from = step.from % clips.length;
              clips = clips
                .filter((_, index) => index !== from)
                .toSpliced(step.to % clips.length, 0, clips[from]!);
            } else if (step.kind === "resize") {
              const at = step.at % clips.length;
              clips = clips.with(at, { ...clips[at]!, durationMs: step.durationMs });
            } else {
              clips = clips.toSpliced(step.at % clips.length, 1);
            }
          }

          const result = build(
            clips,
            nodes,
            Array.from({ length: 7 }, (_, i) => asset(`asset-${i}`)),
          );
          if (!result.ok) throw new Error("Every clip has an asset.");
          const { manifest } = result;
          expect(manifest.clips.map((clip) => clip.nodeId)).toEqual(
            clips.map((clip) => clip.nodeId),
          );
          expect(manifest.clips.map((clip) => clip.endMs - clip.startMs)).toEqual(
            clips.map((clip) => clip.durationMs),
          );
          manifest.clips.forEach((clip, index) => {
            expect(clip.startMs).toBe(index === 0 ? 0 : manifest.clips[index - 1]!.endMs);
          });
          expect(manifest.totalDurationMs).toBe(
            clips.reduce((sum, clip) => sum + clip.durationMs, 0),
          );
          // The schema's own check agrees, and rejects the same manifest once a time slips.
          expect(encode(manifest)).toEqual(manifest);
          for (const at of manifest.clips.keys()) {
            const clip = manifest.clips[at]!;
            const slipped = manifest.clips.with(at, { ...clip, startMs: clip.startMs + 1 });
            expect(accepts({ ...manifest, clips: slipped })).toBe(false);
          }
          expect(accepts({ ...manifest, totalDurationMs: manifest.totalDurationMs + 1 })).toBe(
            false,
          );
        },
      ),
    );
  });

  it("names every clip without a file instead of exporting a shorter video", () => {
    const nodes = ["a", "b", "c"].map((id) => ({ id, assetId: id, x: 0, y: 0 }));
    const clips = ["c", "a", "gone", "b"].map((nodeId) => ({ nodeId, durationMs: 1_000 }));
    expect(build(clips, nodes, [asset("a"), asset("b")])).toEqual({
      ok: false,
      missingNodeIds: ["c", "gone"],
    });
  });
});
