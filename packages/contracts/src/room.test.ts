// 职责：守护房间时间线增量游标契约，使窗口分页能按 order 续读而不重读全量。
// 边界：只解码输入与结果 Schema；不测服务端投影、轮询间隔或渲染。
// 不变量：游标只接受非负整数；结果可省略 latestSequence，老服务端的结果仍能解码。
import * as fc from "fast-check";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  RoomAddMemberInput,
  RoomBindProjectInput,
  RoomBot,
  RoomCreateInput,
  RoomSummary,
  RoomTimeline,
  RoomTimelineInput,
  botMayUseFolder,
  isSyntheticRoomHostThreadId,
  roomFolderIds,
  roomHasRealHostThread,
  roomProjectBinding,
} from "./room.ts";

const decodeTimelineInput = Schema.decodeUnknownSync(RoomTimelineInput);
const encodeTimelineInput = Schema.encodeSync(RoomTimelineInput);
const decodeTimeline = Schema.decodeUnknownSync(RoomTimeline);
const encodeTimeline = Schema.encodeSync(RoomTimeline);
const decodeBot = Schema.decodeUnknownSync(RoomBot);
const encodeBot = Schema.encodeSync(RoomBot);
const decodeAddMember = Schema.decodeUnknownSync(RoomAddMemberInput);
const encodeAddMember = Schema.encodeSync(RoomAddMemberInput);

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

describe("RoomBot and RoomAddMemberInput compatibility", () => {
  const baseBot = {
    id: "bot-1",
    name: "规划师",
    persona: "planner",
    defaultModel: { instanceId: "claudeAgent", model: "claude-sonnet-4-5" },
    runtimeModeLimit: "full-access",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as const;

  it("omits the new bot metadata fields for an old payload", () => {
    const decoded = decodeBot(baseBot);
    expect(decoded.sourceDir).toBeUndefined();
    expect(decoded.agentHint).toBeUndefined();
    expect(decoded.avatar).toBeUndefined();
    expect(decoded.admin).toBe(false);
    const encoded = encodeBot(decoded);
    expect(Object.hasOwn(encoded, "sourceDir")).toBe(false);
    expect(Object.hasOwn(encoded, "agentHint")).toBe(false);
    expect(Object.hasOwn(encoded, "avatar")).toBe(false);
  });

  it("round-trips the optional N9 disk metadata fields", () => {
    const rich = {
      ...baseBot,
      sourceDir: "bug-investigation",
      agentHint: "antigravity",
      avatar: "mascot:H1",
    };
    const decoded = decodeBot(rich);
    expect(decoded.sourceDir).toBe("bug-investigation");
    expect(decoded.agentHint).toBe("antigravity");
    expect(decoded.avatar).toBe("mascot:H1");
    const encoded = encodeBot(decoded);
    expect(encoded.sourceDir).toBe("bug-investigation");
    expect(encoded.agentHint).toBe("antigravity");
    expect(encoded.avatar).toBe("mascot:H1");
  });

  it("keeps explicit thread ids decodable without modelSelection", () => {
    const decoded = decodeAddMember({
      roomId: "room-1",
      botId: "bot-1",
      threadId: "thread-1",
    });
    expect(decoded.threadId).toBe("thread-1");
    expect(decoded.modelSelection).toBeUndefined();
    const encoded = encodeAddMember(decoded);
    expect(encoded.threadId).toBe("thread-1");
    expect(Object.hasOwn(encoded, "modelSelection")).toBe(false);
  });

  it("accepts an omitted thread id with a model selection", () => {
    const decoded = decodeAddMember({
      roomId: "room-1",
      botId: "bot-1",
      modelSelection: { instanceId: "codex", model: "gpt-5.3-codex" },
    });
    expect(decoded.threadId).toBeUndefined();
    expect(decoded.modelSelection).toEqual({ instanceId: "codex", model: "gpt-5.3-codex" });
    const encoded = encodeAddMember(decoded);
    expect(Object.hasOwn(encoded, "threadId")).toBe(false);
    expect(encoded.modelSelection).toEqual({ instanceId: "codex", model: "gpt-5.3-codex" });
  });
});

describe("multi-folder rooms and admin bots", () => {
  const decodeSummary = Schema.decodeUnknownSync(RoomSummary);
  const oldMember = {
    roomId: "room-1",
    memberId: "bot:bot-1",
    kind: "bot",
    botId: "bot-1",
    threadId: "thread-2",
    name: "规划师",
    joinedAt: "2026-01-01T00:00:00.000Z",
  } as const;

  it("reads a summary from a server that predates folders as a single-folder room", () => {
    const decoded = decodeSummary({ room, members: [oldMember], state });
    expect(decoded.room.folders).toEqual([]);
    expect(roomFolderIds(decoded.room)).toEqual(["project-1"]);
    expect(decoded.members[0]?.threads).toEqual([]);
  });

  it("puts the home folder first and lets only admins leave the room's folders", () => {
    const decoded = decodeSummary({
      room: { ...room, folders: ["project-2", "project-1"] },
      members: [],
      state,
    });
    expect(roomFolderIds(decoded.room)).toEqual(["project-1", "project-2"]);
    const elsewhere = "project-3" as (typeof decoded.room.folders)[number];
    expect(botMayUseFolder({ admin: false }, decoded.room, decoded.room.folders[0]!)).toBe(true);
    expect(botMayUseFolder({ admin: false }, decoded.room, elsewhere)).toBe(false);
    expect(botMayUseFolder({ admin: true }, decoded.room, elsewhere)).toBe(true);
  });
});

describe("room host thread and creation model contract", () => {
  it("distinguishes synthetic host thread ids from real host threads", () => {
    expect(isSyntheticRoomHostThreadId("room-host:room-1")).toBe(true);
    expect(isSyntheticRoomHostThreadId("thread:real")).toBe(false);
    expect(isSyntheticRoomHostThreadId(null)).toBe(false);
    expect(roomHasRealHostThread({ hostThreadId: "thread:real" as never })).toBe(true);
    expect(roomHasRealHostThread({ hostThreadId: "room-host:room-1" as never })).toBe(false);
    expect(
      roomHasRealHostThread({ hostThreadId: "thread:real" as never, hasHostThread: false }),
    ).toBe(false);
    expect(
      roomHasRealHostThread({ hostThreadId: "thread:real" as never, hasHostThread: true }),
    ).toBe(true);
    expect(roomHasRealHostThread({ hostThreadId: null })).toBe(false);
    expect(roomHasRealHostThread({})).toBe(false);
  });

  it("accepts an optional host model selection on room creation", () => {
    const decodeCreate = Schema.decodeUnknownSync(RoomCreateInput);
    const decoded = decodeCreate({
      name: "rooms",
      projectId: "project-1",
      replyPolicy: "mentions",
      handoffLimit: 8,
      modelSelection: { instanceId: "codex", model: "gpt-5.3-codex" },
    });
    expect(decoded.modelSelection).toEqual({ instanceId: "codex", model: "gpt-5.3-codex" });
  });

  it("decodes optional projectBinding and derives it for older servers", () => {
    const decodeSummary = Schema.decodeUnknownSync(RoomSummary);
    const withoutBinding = decodeSummary({
      room,
      members: [],
      state,
    });
    expect(withoutBinding.room.projectBinding).toBeUndefined();
    expect(roomProjectBinding(withoutBinding.room)).toBe("legacy");
    expect(
      roomProjectBinding({
        folders: ["project-1"],
        hostThreadId: "thread-real",
        hasHostThread: true,
      }),
    ).toBe("project");
    expect(
      roomProjectBinding({
        folders: ["project-1", "project-2"],
        hostThreadId: "thread-real",
        hasHostThread: true,
      }),
    ).toBe("legacy");
    expect(roomProjectBinding({ isZeroFolder: true, hostThreadId: "room-host:room-1" })).toBe(
      "legacy",
    );
    const withBinding = decodeSummary({
      room: { ...room, projectBinding: "legacy" },
      members: [],
      state,
    });
    expect(withBinding.room.projectBinding).toBe("legacy");
    expect(
      roomProjectBinding({
        projectBinding: "project",
        folders: [],
        hostThreadId: "room-host:room-1",
      }),
    ).toBe("project");
  });

  it("decodes bindProject input with optional access, model and commandId", () => {
    const decodeBind = Schema.decodeUnknownSync(RoomBindProjectInput);
    const decoded = decodeBind({ roomId: "room-1", projectId: "project-1" });
    expect(decoded).toEqual({ roomId: "room-1", projectId: "project-1" });
    const full = decodeBind({
      roomId: "room-1",
      projectId: "project-1",
      access: "read-only",
      modelSelection: { instanceId: "codex", model: "gpt-5.3-codex" },
      commandId: "bind-1",
    });
    expect(full.access).toBe("read-only");
    expect(full.commandId).toBe("bind-1");
  });
});
