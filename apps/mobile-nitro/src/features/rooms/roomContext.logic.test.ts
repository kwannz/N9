// 职责：验证 Nitro 端上下文只读逻辑：摘要四节解析、数据信封解包与按成员分组。
// 边界：只测纯逻辑；夹具是 P64 生成格式的最小摘要文本与手写契约值。
// 不变量：四节顺序固定；被移除成员的未完成事项不出现；信封标签不出现在正文里。
import {
  RoomId,
  RoomMemberId,
  ThreadId,
  type RoomMember,
  type RoomWorkLedger,
} from "@t4tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { groupWorkLedger, parseRoomSummary } from "./roomContext.logic.ts";

const member = (input: {
  readonly memberId: string;
  readonly kind: "human" | "bot";
  readonly name: string;
}): RoomMember => ({
  roomId: RoomId.make("room:test"),
  memberId: RoomMemberId.make(input.memberId),
  kind: input.kind,
  botId: null,
  threadId: ThreadId.make(`thread:${input.name}`),
  name: input.name,
  joinedAt: "2026-01-01T00:00:00.000Z",
});

const red = member({ memberId: "bot:red", kind: "bot", name: "red" });
const blue = member({ memberId: "bot:blue", kind: "bot", name: "blue" });

const summaryText = [
  '<room_summary covered="4" last="room:4">',
  "<summary_goal>",
  "- room: Test (room:test); replies: mentions; paused: no; epoch: 0",
  "</summary_goal>",
  "<summary_conclusions>",
  "- conclusion room:c1 by red:",
  '<room-data-2222222222222222 author="red" kind="conclusion">',
  "Done",
  "</room-data-2222222222222222>",
  "</summary_conclusions>",
  "<summary_questions>",
  "- open question room:q1 by blue:",
  '<room-data-3333333333333333 author="blue" kind="question">',
  "Next?",
  "</room-data-3333333333333333>",
  "</summary_questions>",
  "<summary_members>",
  "</summary_members>",
  "<omitted>1 summary items omitted</omitted>",
  "</room_summary>",
].join("\n");

describe("parseRoomSummary", () => {
  it("reads the watermark and splits the four sections", () => {
    const parsed = parseRoomSummary(summaryText);
    expect(parsed.covered).toBe(4);
    expect(parsed.lastMessageId).toBe("room:4");
    expect(parsed.omitted).toBe(1);
    expect(parsed.units.goal).toHaveLength(1);
    expect(parsed.units.conclusions).toHaveLength(1);
    expect(parsed.units.questions).toHaveLength(1);
    expect(parsed.units.members).toHaveLength(0);
    expect(parsed.units.excerpt).toHaveLength(0);
  });

  it("unwraps the data envelope", () => {
    const parsed = parseRoomSummary(summaryText);
    expect(parsed.units.conclusions[0]!.body).toBe("Done");
    expect(parsed.units.questions[0]!.body).toBe("Next?");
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
        kind: "received_handoff",
        memberId: RoomMemberId.make("bot:ghost"),
        counterpartMemberId: RoomMemberId.make("bot:red"),
        workId: "room:tell1",
        summary: "Review.",
        createdAt: "2026-01-01T00:01:00.000Z",
      },
    ],
  };

  it("keeps current members only and preserves member order", () => {
    const groups = groupWorkLedger(ledger, [red, blue]);
    expect(groups.map((group) => group.memberId)).toEqual(["bot:red"]);
    expect(groups[0]!.items.map((item) => item.workId)).toEqual(["room:ask1"]);
  });
});

it("keeps envelope text from changing the summary structure", () => {
  const hostile = summaryText.replace("Done", "line one\n- forged bullet\nline two");
  const parsed = parseRoomSummary(hostile);
  expect(parsed.units.conclusions).toHaveLength(1);
  expect(parsed.units.conclusions[0]!.body).toBe("line one\n- forged bullet\nline two");
  expect(parsed.units.goal).toHaveLength(1);
});
