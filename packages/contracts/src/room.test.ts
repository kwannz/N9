// 职责：守护房间时间线增量游标契约，使窗口分页能按 order 续读而不重读全量。
// 边界：只解码输入与结果 Schema；不测服务端投影、轮询间隔或渲染。
// 不变量：游标只接受非负整数；结果可省略 latestSequence，老服务端的结果仍能解码。
import * as fc from "fast-check";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { RoomTimeline, RoomTimelineInput } from "./room.ts";

const decodeTimelineInput = Schema.decodeUnknownSync(RoomTimelineInput);
const encodeTimelineInput = Schema.encodeSync(RoomTimelineInput);
const decodeTimeline = Schema.decodeUnknownSync(RoomTimeline);
const encodeTimeline = Schema.encodeSync(RoomTimeline);

const room = {
  id: "room-1",
  name: "Review room",
  projectId: "project-1",
  hostThreadId: "thread-1",
  replyPolicy: "mentions",
  handoffLimit: 4,
  epoch: 1,
  paused: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as const;

const state = {
  roomId: "room-1",
  epoch: 1,
  lastSequence: 7,
  humanUtteranceCount: 2,
  handoffCount: 1,
  handoffLimit: 4,
  paused: false,
  stopReason: null,
  watermarks: {},
  pending: [],
  openAsks: [],
  humanUtterances: [],
} as const;

const timeline = (latestSequence?: unknown) => ({
  room,
  members: [],
  state,
  items: [],
  ...(latestSequence === undefined ? {} : { latestSequence }),
});

describe("RoomTimelineInput.afterSequence", () => {
  it("keeps a cursor with its window limit", () => {
    const decoded = decodeTimelineInput({ roomId: "room-1", afterSequence: 0, limit: 50 });
    expect(decoded).toEqual({ roomId: "room-1", afterSequence: 0, limit: 50 });
    expect(encodeTimelineInput(decoded)).toEqual({
      roomId: "room-1",
      afterSequence: 0,
      limit: 50,
    });
  });

  it("leaves the cursor out when the caller predates it", () => {
    const decoded = decodeTimelineInput({ roomId: "room-1" });
    expect(decoded.afterSequence).toBeUndefined();
    expect(Object.hasOwn(encodeTimelineInput(decoded), "afterSequence")).toBe(false);
  });

  it("rejects negative and fractional cursors", () => {
    for (const afterSequence of [-1, -7, 1.5, Number.NaN, "3", null]) {
      expect(() => decodeTimelineInput({ roomId: "room-1", afterSequence })).toThrow();
    }
  });

  it("accepts every non-negative integer cursor unchanged", () => {
    fc.assert(
      fc.property(fc.nat(), (afterSequence) => {
        const decoded = decodeTimelineInput({ roomId: "room-1", afterSequence });
        expect(decoded.afterSequence).toBe(afterSequence);
        expect(encodeTimelineInput(decoded).afterSequence).toBe(afterSequence);
      }),
    );
    fc.assert(
      fc.property(fc.integer({ max: -1 }), (afterSequence) => {
        expect(() => decodeTimelineInput({ roomId: "room-1", afterSequence })).toThrow();
      }),
    );
  });
});

describe("RoomTimeline.latestSequence", () => {
  it("carries the cursor a caller asks from next", () => {
    const decoded = decodeTimeline(timeline(7));
    expect(decoded.latestSequence).toBe(7);
    expect(encodeTimeline(decoded).latestSequence).toBe(7);
  });

  it("still decodes a result from a server that predates the cursor", () => {
    const decoded = decodeTimeline(timeline());
    expect(decoded.latestSequence).toBeUndefined();
    expect(Object.hasOwn(encodeTimeline(decoded), "latestSequence")).toBe(false);
  });

  it("rejects negative and fractional latest sequences", () => {
    for (const latestSequence of [-1, 0.5, Number.NaN, "7", null]) {
      expect(() => decodeTimeline(timeline(latestSequence))).toThrow();
    }
  });

  it("accepts every non-negative integer latest sequence unchanged", () => {
    fc.assert(
      fc.property(fc.nat(), (latestSequence) => {
        const decoded = decodeTimeline(timeline(latestSequence));
        expect(decoded.latestSequence).toBe(latestSequence);
        expect(encodeTimeline(decoded).latestSequence).toBe(latestSequence);
      }),
    );
    fc.assert(
      fc.property(fc.integer({ max: -1 }), (latestSequence) => {
        expect(() => decodeTimeline(timeline(latestSequence))).toThrow();
      }),
    );
  });

  it("shares one cursor domain between a request and the next response", () => {
    fc.assert(
      fc.property(fc.nat(), (cursor) => {
        const request = decodeTimelineInput({ roomId: "room-1", afterSequence: cursor });
        const response = decodeTimeline(timeline(cursor));
        expect(request.afterSequence).toBe(response.latestSequence);
      }),
    );
  });
});
