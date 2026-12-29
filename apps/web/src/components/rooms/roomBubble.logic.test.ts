// 职责：房间群聊气泡与实时成员状态条的纯逻辑单测：5 分钟同作者合组、日期边界、成员状态推导、模型简称与 @提及匹配。
import {
  BotId,
  MessageId,
  RoomId,
  RoomMemberId,
  ThreadId,
  type RoomMember,
  type RoomMessageAuthor,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { matchInlineRoomMentions } from "../chat/SkillInlineText";
import {
  buildTimelineRenderRows,
  formatCompactDuration,
  resolveRosterMemberStatus,
  shortModelName,
} from "./roomBubble.logic";

const roomId = RoomId.make("room:bubble");

const msgItem = (id: string, author: RoomMessageAuthor, createdAt: string): RoomTimelineItem =>
  ({
    type: "message",
    order: 1,
    eventSequence: 1,
    messageId: MessageId.make(id),
    threadId: ThreadId.make("thread:1"),
    role: author.kind === "bot" ? "assistant" : "user",
    author,
    text: id,
    createdAt,
  }) as RoomTimelineItem;

const botAuthor = { kind: "bot" as const, botId: BotId.make("bot:scout"), name: "Scout" };
const humanAuthor = { kind: "human" as const, name: "You" };

const baseMember: RoomMember = {
  roomId,
  memberId: RoomMemberId.make("rmi:scout"),
  kind: "bot",
  botId: BotId.make("bot:scout"),
  threadId: ThreadId.make("thread:scout"),
  threads: [],
  name: "Scout",
  joinedAt: "2026-01-01T00:00:00.000Z",
};

describe("buildTimelineRenderRows", () => {
  it("groups consecutive messages by the same author within 5 minutes and splits after 5 minutes or date change", () => {
    const rows = buildTimelineRenderRows([
      msgItem("m1", botAuthor, "2026-06-01T10:00:00.000Z"),
      msgItem("m2", botAuthor, "2026-06-01T10:04:30.000Z"),
      msgItem("m3", botAuthor, "2026-06-01T10:12:00.000Z"),
      msgItem("m4", humanAuthor, "2026-06-01T10:13:00.000Z"),
      msgItem("m5", humanAuthor, "2026-06-02T10:13:30.000Z"),
    ]);

    expect(rows.map((row) => row.groupedWithPrevious)).toEqual([false, true, false, false, false]);
    expect(rows.map((row) => row.dateSeparatorDayKey !== null)).toEqual([
      true,
      false,
      false,
      false,
      true,
    ]);
  });
});

describe("resolveRosterMemberStatus", () => {
  it("distinguishes thinking, running_tool, waiting_approval, queued, stalled, crashed and idle", () => {
    expect(
      resolveRosterMemberStatus({
        member: baseMember,
        threadState: { active: true, needsAttention: false, status: "running" } as never,
        pending: [],
        runningTool: false,
      }),
    ).toBe("thinking");
    expect(
      resolveRosterMemberStatus({
        member: baseMember,
        threadState: { active: true, needsAttention: false, status: "running" } as never,
        pending: [],
        runningTool: true,
      }),
    ).toBe("running_tool");
    expect(
      resolveRosterMemberStatus({
        member: { ...baseMember, health: "waiting" },
        threadState: null,
        pending: [],
      }),
    ).toBe("waiting_approval");
    expect(
      resolveRosterMemberStatus({
        member: baseMember,
        threadState: null,
        pending: [{ targetMemberId: baseMember.memberId, status: "pending" }],
      }),
    ).toBe("queued");
    expect(
      resolveRosterMemberStatus({
        member: { ...baseMember, health: "stalled" },
        threadState: null,
        pending: [],
      }),
    ).toBe("stalled");
    expect(
      resolveRosterMemberStatus({
        member: { ...baseMember, health: "crashed" },
        threadState: null,
        pending: [],
      }),
    ).toBe("crashed");
    expect(
      resolveRosterMemberStatus({
        member: baseMember,
        threadState: null,
        pending: [],
      }),
    ).toBe("idle");
  });
});

describe("roomBubble helpers", () => {
  it("shortens model names, formats durations, and matches inline @mentions outside identifiers", () => {
    expect(shortModelName("anthropic/claude-sonnet-4-5")).toBe("sonnet-4-5");
    expect(shortModelName("openai/gpt-5.3-codex")).toBe("gpt-5.3-codex");
    expect(formatCompactDuration(4_200)).toBe("4s");
    expect(formatCompactDuration(125_000)).toBe("2m 5s");
    expect(
      matchInlineRoomMentions("Ask @Scout and @everyone, not user@Scout.dev", ["Scout"]).map(
        (match) => match.rawText,
      ),
    ).toEqual(["@Scout", "@everyone"]);
  });
});
