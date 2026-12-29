import { ProjectId, RoomSummary, RoomWorkLedger, ThreadId } from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { assert, describe, it } from "@effect/vitest";

import { findCallerRoom, roomMembersView } from "./roomMembers.ts";

const decodeSummary = Schema.decodeUnknownSync(RoomSummary);
const decodeLedger = Schema.decodeSync(RoomWorkLedger);

const at = "2026-12-17T00:00:00.000Z";

const summary = (id: string, name: string, botThreads: ReadonlyArray<string>) =>
  decodeSummary({
    room: {
      id,
      name,
      projectId: "home",
      folders: ["home", "api"],
      hostThreadId: `host-${id}`,
      replyPolicy: "mentions",
      handoffLimit: 8,
      epoch: 0,
      paused: false,
      archivedAt: null,
      createdAt: at,
      updatedAt: at,
    },
    members: [
      {
        roomId: id,
        memberId: "human",
        kind: "human",
        botId: null,
        threadId: `host-${id}`,
        name: "You",
        joinedAt: at,
      },
      {
        roomId: id,
        memberId: "red",
        kind: "bot",
        botId: "bot-red",
        threadId: botThreads[0],
        threads: botThreads.map((threadId, index) => ({
          projectId: index === 0 ? "api" : "home",
          threadId,
        })),
        name: "red",
        joinedAt: at,
      },
    ],
    state: {
      roomId: id,
      epoch: 0,
      lastSequence: 0,
      humanUtteranceCount: 0,
      handoffCount: 0,
      handoffLimit: 8,
      paused: false,
      stopReason: null,
      watermarks: {},
      pending: [],
      openAsks: [],
      humanUtterances: [],
    },
  });

describe("findCallerRoom", () => {
  const rooms = [
    summary("room-a", "Daily", ["red-api", "red-home"]),
    summary("room-b", "daily", ["red-b"]),
    summary("room-c", "Secret", ["other"]),
  ];

  it("only resolves rooms the calling thread belongs to, through any of its folder threads", () => {
    assert.strictEqual(findCallerRoom(rooms, ThreadId.make("red-home"), "daily").kind, "found");
    assert.strictEqual(
      findCallerRoom(rooms, ThreadId.make("red-home"), "room-c").kind,
      "not_found",
    );
    assert.strictEqual(
      findCallerRoom(rooms, ThreadId.make("red-home"), "Secret").kind,
      "not_found",
    );
  });

  it("refuses an ambiguous name but accepts the id", () => {
    const twice = [rooms[0]!, summary("room-d", "DAILY", ["red-home"])];
    assert.strictEqual(findCallerRoom(twice, ThreadId.make("red-home"), "daily").kind, "conflict");
    assert.strictEqual(findCallerRoom(twice, ThreadId.make("red-home"), "room-d").kind, "found");
  });
});

describe("roomMembersView", () => {
  it("names counterparts and the current folder of each member", () => {
    const room = summary("room-a", "Daily", ["red-api", "red-home"]);
    const ledger = decodeLedger({
      items: [
        {
          kind: "owe_answer",
          memberId: "red",
          counterpartMemberId: "human",
          workId: "ask-1",
          summary: "Is the cache safe?",
          createdAt: at,
        },
      ],
    });
    const view = roomMembersView(room, ledger, room.members[1]!.memberId);
    assert.deepStrictEqual(
      view.members.map(({ name, role, you, folder, work }) => ({
        name,
        role,
        you,
        folder,
        work: work.map((item) => `${item.kind}:${item.with}`),
      })),
      [
        { name: "You", role: "host", you: false, folder: ProjectId.make("home"), work: [] },
        {
          name: "red",
          role: "bot",
          you: true,
          folder: ProjectId.make("api"),
          work: ["owe_answer:You"],
        },
      ],
    );
  });
});
