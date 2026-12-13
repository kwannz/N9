// 职责：验证 Nitro 移动端房间时间线的去重与排序、@ 候选过滤与移除成员的残留提议隐藏。
// 边界：只测纯逻辑；夹具是手写的最小契约值，不经过 RPC 或渲染层。
// 不变量：同一消息与同一发言至多一条；条目按全局序稳定排列；候选只含名单里现存的 bot 成员。
import {
  BotId,
  MessageId,
  RoomId,
  RoomMemberId,
  ThreadId,
  type RoomMember,
  type RoomPendingDelivery,
  type RoomTimelineItem,
} from "@t4tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { mentionCandidates, mergeRoomTimeline } from "./roomTimeline.logic.ts";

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
  botId: null,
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

const message = (input: {
  readonly id: string;
  readonly order: number;
  readonly eventSequence: number;
  readonly text: string;
  readonly utteranceNumber?: number;
}): RoomTimelineItem => ({
  type: "message",
  order: input.order,
  eventSequence: input.eventSequence,
  messageId: MessageId.make(input.id),
  threadId: ThreadId.make("thread:host"),
  role: "user",
  author: { kind: "human", name: "You" },
  text: input.text,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...(input.utteranceNumber === undefined ? {} : { utteranceNumber: input.utteranceNumber }),
});

const pending = (input: {
  readonly deliveryId: string;
  readonly target: RoomMemberId;
  readonly text: string;
}): RoomPendingDelivery => ({
  deliveryId: MessageId.make(input.deliveryId),
  sequence: 3,
  sourceKey: "ask:1",
  sourceMessageId: MessageId.make("room:source"),
  targetMemberId: input.target,
  kind: "ask",
  text: input.text,
  author: { kind: "bot", botId: BotId.make("bot:red"), name: "red" },
  runtimeModeCeiling: "auto",
  status: "proposal",
  epoch: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
});

const proposal = (input: {
  readonly deliveryId: string;
  readonly target: RoomMemberId;
  readonly order: number;
}): RoomTimelineItem => ({
  type: "proposal",
  order: input.order,
  delivery: pending({ ...input, text: "Please review the diff." }),
});

const notice = (order: number): RoomTimelineItem => ({
  type: "notice",
  order,
  kind: "handoff_limit",
  handoffCount: 4,
  text: "已移交 4 次，回复以继续",
});

describe("mergeRoomTimeline", () => {
  it("keeps one copy of a message and one copy of a human utterance", () => {
    const merged = mergeRoomTimeline({
      members: [host, red],
      items: [
        message({ id: "room:a", order: 1, eventSequence: 10, text: "hello", utteranceNumber: 1 }),
        message({
          id: "room:a-copy",
          order: 1,
          eventSequence: 10,
          text: "hello",
          utteranceNumber: 1,
        }),
        message({ id: "room:a", order: 1, eventSequence: 10, text: "hello", utteranceNumber: 1 }),
      ],
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ type: "message", text: "hello" });
  });

  it("orders items by their global sequence and keeps equal orders deterministic", () => {
    const merged = mergeRoomTimeline({
      members: [host, red],
      items: [
        notice(7),
        message({ id: "room:c", order: 5, eventSequence: 50, text: "third" }),
        proposal({ deliveryId: "delivery:b", target: red.memberId, order: 7 }),
        message({ id: "room:a", order: 1, eventSequence: 10, text: "first" }),
        message({ id: "room:b", order: 3, eventSequence: 30, text: "second" }),
      ],
    });
    expect(merged.map((item) => item.order)).toEqual([1, 3, 5, 7, 7]);
    expect(merged.map((item) => item.type)).toEqual([
      "message",
      "message",
      "message",
      "notice",
      "proposal",
    ]);
  });

  it("sorts the same order by event sequence before the type", () => {
    const merged = mergeRoomTimeline({
      members: [host, red],
      items: [
        proposal({ deliveryId: "delivery:b", target: red.memberId, order: 4 }),
        message({ id: "room:a", order: 4, eventSequence: 20, text: "later" }),
        message({ id: "room:b", order: 4, eventSequence: 12, text: "earlier" }),
      ],
    });
    expect(merged.map((item) => (item.type === "message" ? item.text : item.type))).toEqual([
      "earlier",
      "later",
      "proposal",
    ]);
  });

  it("drops a proposal whose member left the room", () => {
    const merged = mergeRoomTimeline({
      members: [host, blue],
      items: [
        proposal({ deliveryId: "delivery:gone", target: red.memberId, order: 2 }),
        proposal({ deliveryId: "delivery:here", target: blue.memberId, order: 3 }),
      ],
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      type: "proposal",
      delivery: { deliveryId: "delivery:here" },
    });
  });

  it("keeps only the newest items when the room is long", () => {
    const items = Array.from({ length: 6 }, (_, index) =>
      message({
        id: `room:${index}`,
        order: index + 1,
        eventSequence: (index + 1) * 10,
        text: `message ${index}`,
      }),
    );
    const merged = mergeRoomTimeline({ members: [host], items }, 3);
    expect(merged.map((item) => (item.type === "message" ? item.text : null))).toEqual([
      "message 3",
      "message 4",
      "message 5",
    ]);
  });
});

describe("mentionCandidates", () => {
  it("lists only bot members, never the human host or a duplicate name", () => {
    const duplicate = { ...red, memberId: RoomMemberId.make("bot:red-copy") };
    const names = mentionCandidates([host, red, blue, duplicate], "").map(
      (candidate) => candidate.name,
    );
    expect(names).toEqual(["everyone", "blue", "red"]);
  });

  it("filters by a case-insensitive substring and keeps @everyone addressable", () => {
    expect(mentionCandidates([host, red, blue], "EV").map((candidate) => candidate.name)).toEqual([
      "everyone",
    ]);
    expect(mentionCandidates([host, red, blue], "RED").map((candidate) => candidate.name)).toEqual([
      "red",
    ]);
    expect(mentionCandidates([host, red, blue], "lu").map((candidate) => candidate.name)).toEqual([
      "blue",
    ]);
  });

  it("shows no bot whose name cannot match", () => {
    expect(mentionCandidates([host, red], "zzz")).toEqual([]);
  });
});
