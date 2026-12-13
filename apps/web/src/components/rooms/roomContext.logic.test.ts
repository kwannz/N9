// 职责：验证上下文面板的纯逻辑：摘要四节解析与出处跳转、工作账本按成员分组、bot 记事去重。
// 边界：只处理契约值与 P64 生成的摘要文本，不发请求、不依赖 React 或浏览器。
// 不变量：出处指针只解析到已知成员或时间线条目；已移除成员不出现；相同正文至多一条记事。
import {
  BotId,
  MessageId,
  RoomId,
  RoomMemberId,
  ThreadId,
  type RoomMember,
  type RoomTimelineItem,
  type RoomWorkLedger,
} from "@t4tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  groupWorkLedger,
  noteAddRejection,
  parseRoomSummary,
  resolveSummaryTarget,
} from "./roomContext.logic";

const roomId = RoomId.make("room:test");

const member = (input: {
  readonly memberId: string;
  readonly kind: "human" | "bot";
  readonly threadId: string;
  readonly name: string;
}): RoomMember => ({
  roomId,
  memberId: RoomMemberId.make(input.memberId),
  kind: input.kind,
  botId: input.kind === "bot" ? BotId.make(input.memberId) : null,
  threadId: ThreadId.make(input.threadId),
  name: input.name,
  joinedAt: "2026-01-01T00:00:00.000Z",
});

const host = member({
  memberId: "human:host",
  kind: "human",
  threadId: "thread:host",
  name: "You",
});
const red = member({ memberId: "bot:red", kind: "bot", threadId: "thread:red", name: "red" });
const blue = member({ memberId: "bot:blue", kind: "bot", threadId: "thread:blue", name: "blue" });

const timelineMessage = (input: {
  readonly id: string;
  readonly order: number;
  readonly threadId: string;
  readonly authorName: string;
}): RoomTimelineItem => ({
  type: "message",
  order: input.order,
  eventSequence: input.order,
  messageId: MessageId.make(input.id),
  threadId: ThreadId.make(input.threadId),
  role: "assistant",
  author: { kind: "bot", botId: BotId.make(`bot:${input.authorName}`), name: input.authorName },
  text: "source text",
  createdAt: "2026-01-01T00:00:00.000Z",
});

// Verbatim shape produced by apps/server/src/rooms/roomSummary.ts.
const summaryText = [
  '<room_summary covered="7" last="room:7">',
  "<summary_goal>",
  "- room: Build room (room:test); replies: mentions; paused: no; epoch: 0",
  "- latest human instruction room:7 by You:",
  '<room-data-1111111111111111 author="You" kind="goal">',
  "ship it",
  "</room-data-1111111111111111>",
  "</summary_goal>",
  "<summary_conclusions>",
  "- conclusion room:c1 by red:",
  '<room-data-2222222222222222 author="red" kind="conclusion">',
  "Did the thing",
  "Next step: test",
  "</room-data-2222222222222222>",
  "</summary_conclusions>",
  "<summary_questions>",
  "- open question room:c2 by blue:",
  '<room-data-3333333333333333 author="blue" kind="question">',
  "What next?",
  "</room-data-3333333333333333>",
  "- unanswered question to red by You at room:3:",
  '<room-data-4444444444444444 author="You" kind="question">',
  "Why?",
  "</room-data-4444444444444444>",
  "</summary_questions>",
  "<summary_members>",
  "- red owes an answer to blue at room:5:",
  '<room-data-5555555555555555 author="red" kind="work">',
  "Why?",
  "</room-data-5555555555555555>",
  "</summary_members>",
  "<summary_excerpt>",
  "- excerpt room:5 (red, 2026-01-01T00:00:00.000Z):",
  '<room-data-6666666666666666 author="red" kind="excerpt">',
  "excerpt body",
  "</room-data-6666666666666666>",
  "- omitted message pointers: room:a, room:b; fetch with t4_thread_read.",
  "</summary_excerpt>",
  "<omitted>2 summary items omitted</omitted>",
  "</room_summary>",
].join("\n");

describe("parseRoomSummary", () => {
  it("splits the deterministic summary into the fixed sections with pointers", () => {
    const parsed = parseRoomSummary(summaryText);
    expect(parsed.covered).toBe(7);
    expect(parsed.lastMessageId).toBe("room:7");
    expect(parsed.omitted).toBe(2);
    expect(parsed.units.goal.map((unit) => unit.pointer)).toEqual([null, "room:7"]);
    expect(parsed.units.conclusions).toHaveLength(1);
    expect(parsed.units.questions).toHaveLength(2);
    expect(parsed.units.members).toHaveLength(1);
    expect(parsed.units.excerpt).toHaveLength(2);
  });

  it("unwraps the data envelope and keeps the author and body readable", () => {
    const parsed = parseRoomSummary(summaryText);
    const conclusion = parsed.units.conclusions[0]!;
    expect(conclusion.pointer).toBe("room:c1");
    expect(conclusion.author).toBe("red");
    expect(conclusion.body).toBe("Did the thing\nNext step: test");
    expect(conclusion.body).not.toContain("room-data");
    const question = parsed.units.questions[1]!;
    expect(question.pointer).toBe("room:3");
    expect(question.author).toBe("You");
  });

  it("returns empty sections for a missing or unparseable summary", () => {
    const parsed = parseRoomSummary("");
    expect(parsed.covered).toBeNull();
    expect(parsed.units.goal).toEqual([]);
    expect(parsed.units.conclusions).toEqual([]);
  });
});

describe("resolveSummaryTarget", () => {
  const items = [
    timelineMessage({ id: "room:c1", order: 4, threadId: "thread:red", authorName: "red" }),
  ];

  it("jumps inside the room timeline when the pointer is already loaded", () => {
    expect(
      resolveSummaryTarget({
        pointer: "room:c1",
        author: "red",
        members: [host, red, blue],
        items,
      }),
    ).toEqual({ kind: "timeline", messageId: "room:c1", threadId: "thread:red", order: 4 });
  });

  it("opens the author's member thread when the pointer is older than the loaded window", () => {
    expect(
      resolveSummaryTarget({
        pointer: "room:old",
        author: "blue",
        members: [host, red, blue],
        items,
      }),
    ).toEqual({ kind: "thread", messageId: "room:old", threadId: "thread:blue" });
  });

  it("refuses to guess for an author who is no longer a member", () => {
    expect(
      resolveSummaryTarget({
        pointer: "room:old",
        author: "ghost",
        members: [host, red, blue],
        items,
      }),
    ).toBeNull();
  });
});

describe("groupWorkLedger", () => {
  const ledger: RoomWorkLedger = {
    items: [
      {
        kind: "owe_answer",
        memberId: RoomMemberId.make("bot:red"),
        counterpartMemberId: RoomMemberId.make("bot:blue"),
        workId: "room:ask1",
        summary: "Why?",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        kind: "await_answer",
        memberId: RoomMemberId.make("bot:blue"),
        counterpartMemberId: RoomMemberId.make("bot:red"),
        workId: "room:ask1",
        summary: "Why?",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        kind: "received_handoff",
        memberId: RoomMemberId.make("bot:red"),
        counterpartMemberId: RoomMemberId.make("bot:blue"),
        workId: "room:tell1",
        summary: "Review the diff.",
        createdAt: "2026-01-01T00:01:00.000Z",
      },
      {
        kind: "owe_answer",
        memberId: RoomMemberId.make("bot:ghost"),
        counterpartMemberId: RoomMemberId.make("bot:red"),
        workId: "room:ask2",
        summary: "Stale item.",
        createdAt: "2026-01-01T00:02:00.000Z",
      },
    ],
  };

  it("groups unfinished items per member and splits them by kind", () => {
    const groups = groupWorkLedger(ledger, [host, red, blue]);
    expect(groups.map((group) => group.memberId)).toEqual(["bot:red", "bot:blue"]);
    expect(groups[0]!.owe.map((item) => item.workId)).toEqual(["room:ask1"]);
    expect(groups[0]!.handoffs.map((item) => item.workId)).toEqual(["room:tell1"]);
    expect(groups[1]!.waiting.map((item) => item.workId)).toEqual(["room:ask1"]);
  });

  it("drops items that name a member who has left the room", () => {
    const groups = groupWorkLedger(ledger, [host, red, blue]);
    expect(
      groups.flatMap((group) => [group.owe, group.waiting, group.handoffs]).flat(),
    ).toHaveLength(3);
    expect(groups.some((group) => group.memberId === "bot:ghost")).toBe(false);
  });
});

describe("noteAddRejection", () => {
  const notes = [{ text: "Uses pnpm." }, { text: "Prefers pnpm." }];

  it("rejects blank text", () => {
    expect(noteAddRejection(notes, "   ")).toBe("empty");
  });

  it("rejects a duplicate after trimming", () => {
    expect(noteAddRejection(notes, "  Uses pnpm.  ")).toBe("duplicate");
  });

  it("rejects text beyond the server's per-note limit", () => {
    expect(noteAddRejection(notes, "x".repeat(2_001))).toBe("too_long");
  });

  it("accepts a new note", () => {
    expect(noteAddRejection(notes, "Prefers vitest.")).toBeNull();
  });
});
