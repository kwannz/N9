// 职责：验证房间合流时间线的去重与排序、乐观发言的合入、末尾条目的滚动键、@ 候选的过滤与补全，以及被移除成员的残留提案不显示。
// 边界：只测纯逻辑；夹具是手写的最小契约值，不经过 RPC 或 React。
// 不变量：同一消息与同一发言至多一条；乐观消息不丢已有消息也不重复上屏；条目按全局序稳定排列；候选只含名单里现存的 bot 成员。
import {
  BotId,
  MessageId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  ThreadId,
  type RoomMember,
  type RoomPendingDelivery,
  type RoomTellHandoff,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import {
  mergeRoomTimelineIncrement,
  roomTimelineAfterSequence,
} from "@n9tools/client-runtime/state/rooms";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  completeMention,
  handoffCapsuleFacts,
  mentionCandidates,
  mentionTokenAt,
  failOptimisticRoomMessage,
  mergeRoomOptimisticMessages,
  mergeRoomTimeline,
  reclaimDeliveredOptimisticMessages,
  roomCoyoteTarget,
  roomTimelineTailKey,
  settleOptimisticRoomMessage,
  type OptimisticRoomMessage,
  type RoomCoyoteAction,
} from "./roomTimeline.logic";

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
  threads: [],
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
  readonly sender?: RoomMemberId;
  readonly epoch?: number;
}): RoomPendingDelivery => ({
  deliveryId: MessageId.make(input.deliveryId),
  sequence: 3,
  sourceKey: "ask:1",
  sourceMessageId: MessageId.make("room:source"),
  targetMemberId: input.target,
  kind: "ask",
  text: input.text,
  author: { kind: "bot", botId: BotId.make("bot:red"), name: "red" },
  ...(input.sender === undefined ? {} : { senderMemberId: input.sender }),
  runtimeModeCeiling: "auto",
  status: "proposal",
  epoch: input.epoch ?? 0,
  createdAt: "2026-01-01T00:00:00.000Z",
});

const proposal = (input: {
  readonly deliveryId: string;
  readonly target: RoomMemberId;
  readonly order: number;
  readonly sender?: RoomMemberId;
  readonly epoch?: number;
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
        // The member thread's marked copy of the same utterance can arrive under another id.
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
        proposal({
          deliveryId: "delivery:here",
          target: blue.memberId,
          sender: blue.memberId,
          order: 3,
        }),
      ],
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      type: "proposal",
      delivery: { deliveryId: "delivery:here" },
    });
  });

  it("drops a proposal whose sender left the room", () => {
    const merged = mergeRoomTimeline({
      members: [host, blue],
      items: [
        proposal({
          deliveryId: "delivery:outgoing-gone",
          target: blue.memberId,
          sender: red.memberId,
          order: 2,
        }),
        proposal({
          deliveryId: "delivery:both-here",
          target: blue.memberId,
          sender: blue.memberId,
          order: 3,
        }),
        // Older rows can lack senderMemberId; the bot author still names the removed sender.
        proposal({ deliveryId: "delivery:author-gone", target: blue.memberId, order: 4 }),
      ],
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      type: "proposal",
      delivery: { deliveryId: "delivery:both-here" },
    });
  });

  it("drops a proposal from an older epoch that the server would refuse as stale", () => {
    const merged = mergeRoomTimeline({
      members: [host, red],
      epoch: 2,
      items: [
        proposal({ deliveryId: "delivery:stale", target: red.memberId, order: 2, epoch: 1 }),
        proposal({ deliveryId: "delivery:current", target: red.memberId, order: 3, epoch: 2 }),
      ],
    });
    expect(
      merged.map((item) => (item.type === "proposal" ? item.delivery.deliveryId : null)),
    ).toEqual(["delivery:current"]);
  });

  it("orders back-to-back human utterances by utterance number rather than message id", () => {
    const merged = mergeRoomTimeline({
      members: [host],
      items: [
        message({
          id: "room:0000",
          order: 100,
          eventSequence: 100,
          text: "second",
          utteranceNumber: 2,
        }),
        message({
          id: "room:ffff",
          order: 100,
          eventSequence: 100,
          text: "first",
          utteranceNumber: 1,
        }),
      ],
    });
    expect(merged.map((item) => (item.type === "message" ? item.text : null))).toEqual([
      "first",
      "second",
    ]);
  });

  it("keeps human utterances in utterance order whatever ids the server generated", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.uuid(),
        fc.uuid(),
        (utteranceNumber, firstId, secondId) => {
          // Give the earlier utterance the lexically larger id, the case the old tiebreak lost.
          const earlierId = firstId > secondId ? firstId : secondId;
          const laterId = firstId > secondId ? secondId : firstId;
          const merged = mergeRoomTimeline({
            members: [host],
            items: [
              message({
                id: `room:${laterId}`,
                order: 100,
                eventSequence: 100,
                text: "later",
                utteranceNumber: utteranceNumber + 1,
              }),
              message({
                id: `room:${earlierId}`,
                order: 100,
                eventSequence: 100,
                text: "earlier",
                utteranceNumber,
              }),
            ],
          });
          expect(merged.map((item) => (item.type === "message" ? item.text : null))).toEqual([
            "earlier",
            "later",
          ]);
        },
      ),
      { numRuns: 250 },
    );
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

  it("∀ 服务端末尾标点：查询附带标点仍精确匹配候选", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("、", "”", "’", "…", "—", "～", ".", "!", "。", "）", "】"),
        (punctuation) => {
          expect(mentionCandidates([host, red, blue], `red${punctuation}`)).toEqual([
            { kind: "bot", name: "red", memberId: red.memberId },
          ]);
          expect(mentionCandidates([host, red, blue], `EV${punctuation}`)).toEqual([
            { kind: "everyone", name: "everyone", memberId: null },
          ]);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ NFD/NFC 名称：候选、查询与补全统一为 NFC", () => {
    fc.assert(
      fc.property(fc.constantFrom("café", "naïve", "résumé"), (base) => {
        const nfc = base.normalize("NFC");
        const nfd = base.normalize("NFD");
        expect(nfd).not.toBe(nfc);
        const bot = member({
          memberId: `bot:${nfc}`,
          kind: "bot",
          threadId: `thread:${nfc}`,
          name: nfd,
        });
        const candidates = mentionCandidates([host, bot], nfc);
        expect(candidates).toEqual([{ kind: "bot", name: nfc, memberId: bot.memberId }]);
        const token = mentionTokenAt(`@${nfd}`, 1 + nfd.length);
        expect(token?.query).toBe(nfc);
        expect(completeMention(`@${nfd}`, token!, candidates[0]!.name)).toEqual({
          text: `@${nfc} `,
          caret: nfc.length + 2,
        });
      }),
      { numRuns: 250 },
    );
  });
});

describe("mentionTokenAt", () => {
  it("finds the token a caret sits in", () => {
    expect(mentionTokenAt("@red hi", 4)).toEqual({ start: 0, end: 4, query: "red" });
    expect(mentionTokenAt("hi @re", 6)).toEqual({ start: 3, end: 6, query: "re" });
    expect(mentionTokenAt("@red", 1)).toEqual({ start: 0, end: 1, query: "" });
  });

  it("does not treat an email-like @ as a mention", () => {
    expect(mentionTokenAt("mail me at a@red", 15)).toBeNull();
  });

  it("∀ 服务端前导边界 [A-Za-z0-9._+-]：紧贴 @ 前时不触发点名", () => {
    fc.assert(
      fc.property(fc.constantFrom(...Array.from("AZaz09._+-")), (character) => {
        const text = `${character}@red`;
        expect(mentionTokenAt(text, text.length)).toBeNull();
        expect(mentionTokenAt(` ${text}`, text.length + 1)).toBeNull();
      }),
      { numRuns: 250 },
    );
    expect(mentionTokenAt("@red", 4)).toEqual({ start: 0, end: 4, query: "red" });
  });

  it("is not a mention outside a token", () => {
    expect(mentionTokenAt("hello", 5)).toBeNull();
    expect(mentionTokenAt("", 0)).toBeNull();
    expect(mentionTokenAt("@", 1)).toMatchObject({ query: "" });
  });
});

describe("completeMention", () => {
  it("replaces the typed token and lands the caret after the name", () => {
    const token = mentionTokenAt("ping @re now", 8);
    expect(token).not.toBeNull();
    const completed = completeMention("ping @re now", token!, "red");
    expect(completed).toEqual({ text: "ping @red now", caret: 9 });
  });

  it("adds the separating space at the end of the text", () => {
    const token = mentionTokenAt("ping @re", 8);
    expect(token).not.toBeNull();
    const completed = completeMention("ping @re", token!, "red");
    expect(completed).toEqual({ text: "ping @red ", caret: 10 });
  });

  it("inserts a full member name with spaces, CJK and full-width punctuation", () => {
    const token = mentionTokenAt("@01", 3);
    expect(token).not.toBeNull();
    const completed = completeMention("@01", token!, "01 Lead（负责人）");
    expect(completed).toEqual({
      text: "@01 Lead（负责人） ",
      caret: "@01 Lead（负责人） ".length,
    });
    expect(`${completed.text}测试点名`).toBe("@01 Lead（负责人） 测试点名");
  });
});

const otherRoomId = RoomId.make("room:test-other");

const optimistic = (input: {
  readonly roomId?: RoomId;
  readonly localId: string;
  readonly text: string;
  readonly threadId?: string;
  readonly authorName?: string;
  readonly afterOrder?: number | undefined;
  readonly afterUtteranceNumber?: number | undefined;
  readonly utteranceNumber?: number | undefined;
  readonly settled?: boolean | undefined;
}): OptimisticRoomMessage => ({
  roomId: input.roomId ?? roomId,
  localId: input.localId,
  threadId: input.threadId ?? "thread:host",
  author: { kind: "human", name: input.authorName ?? "You" },
  text: input.text,
  createdAt: "2026-01-01T00:00:01.000Z",
  ...(input.afterOrder === undefined ? {} : { afterOrder: input.afterOrder }),
  ...(input.afterUtteranceNumber === undefined
    ? {}
    : { afterUtteranceNumber: input.afterUtteranceNumber }),
  ...(input.utteranceNumber === undefined ? {} : { utteranceNumber: input.utteranceNumber }),
  ...(input.settled === undefined ? {} : { settled: input.settled }),
});

describe("mergeRoomOptimisticMessages", () => {
  it("never drops a server message and never repeats a message id", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.uuid(),
            order: fc.integer({ min: 1, max: 10_000 }),
            sequence: fc.integer({ min: 1, max: 10_000 }),
          }),
          { maxLength: 12 },
        ),
        fc.array(fc.record({ id: fc.uuid(), text: fc.string({ minLength: 1, maxLength: 80 }) }), {
          maxLength: 6,
        }),
        (serverMessages, pendingMessages) => {
          const items = serverMessages.map((entry) =>
            message({
              id: `room:${entry.id}`,
              order: entry.order,
              eventSequence: entry.sequence,
              text: `server ${entry.id}`,
            }),
          );
          const merged = mergeRoomOptimisticMessages(
            items,
            pendingMessages.map((entry) =>
              optimistic({ localId: entry.id, text: `local ${entry.text}` }),
            ),
            roomId,
          );
          const serverIds = new Set(
            items.map((item) => (item.type === "message" ? item.messageId : "")),
          );
          for (const id of serverIds) {
            expect(merged.some((item) => item.type === "message" && item.messageId === id)).toBe(
              true,
            );
          }
          const ids = merged.map((item) => (item.type === "message" ? item.messageId : ""));
          expect(new Set(ids).size).toBe(ids.length);
          expect(merged.length).toBeLessThanOrEqual(items.length + pendingMessages.length);
          // Applying the same optimistic batch twice in a row renders the same rows.
          expect(
            mergeRoomOptimisticMessages(
              items,
              pendingMessages.map((entry) =>
                optimistic({ localId: entry.id, text: `local ${entry.text}` }),
              ),
              roomId,
            ),
          ).toEqual(merged);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("replaces an optimistic utterance once the server carries the same words", () => {
    const items = [message({ id: "room:1", order: 1, eventSequence: 1, text: "ship it" })];
    const merged = mergeRoomOptimisticMessages(
      items,
      [
        optimistic({ localId: "a", text: "ship it" }),
        optimistic({ localId: "b", text: "and then test" }),
      ],
      roomId,
    );
    expect(
      merged.filter((item) => item.type === "message" && item.text === "ship it"),
    ).toHaveLength(1);
    expect(merged.map((item) => (item.type === "message" ? item.text : ""))).toEqual([
      "ship it",
      "and then test",
    ]);
  });

  it("keeps the transient proposal tail while adding an optimistic message", () => {
    const items = [
      message({ id: "room:1", order: 1, eventSequence: 1, text: "hello" }),
      proposal({ deliveryId: "room:p1", target: red.memberId, order: 2 }),
    ];
    const merged = mergeRoomOptimisticMessages(
      items,
      [optimistic({ localId: "a", text: "next" })],
      roomId,
    );
    expect(merged.some((item) => item.type === "proposal")).toBe(true);
    expect(merged.filter((item) => item.type === "message")).toHaveLength(2);
    expect(merged[merged.length - 1]!.type).toBe("proposal");
  });

  it("leaves the timeline untouched when nothing is in flight or everything landed", () => {
    const items = [
      message({ id: "room:1", order: 1, eventSequence: 1, text: "hello", utteranceNumber: 1 }),
    ];
    expect(mergeRoomOptimisticMessages(items, [], roomId)).toBe(items);
    expect(
      mergeRoomOptimisticMessages(items, [optimistic({ localId: "a", text: "hello" })], roomId),
    ).toBe(items);
  });

  it("∀ 多房间乐观消息：只合入目标房间，跨房消息零泄漏", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            roomId: fc.constantFrom(roomId, otherRoomId),
            localId: fc.uuid(),
            text: fc.string({ minLength: 1, maxLength: 40 }),
            threadId: fc.constantFrom("thread:host", "thread:other"),
          }),
          { maxLength: 10 },
        ),
        fc.constantFrom(roomId, otherRoomId),
        (entries, targetRoomId) => {
          const items = [
            message({ id: "room:server", order: 1, eventSequence: 1, text: "server" }),
          ];
          const scopedEntries = entries.map((entry, index) => ({
            ...entry,
            localId: `${index}-${entry.localId}`,
          }));
          const merged = mergeRoomOptimisticMessages(
            items,
            scopedEntries.map((entry) =>
              optimistic({
                roomId: entry.roomId,
                localId: entry.localId,
                text: `local ${entry.localId} ${entry.text}`,
                threadId: entry.threadId,
              }),
            ),
            targetRoomId,
          );
          const shownIds = new Set(
            merged.flatMap((item) => (item.type === "message" ? [item.messageId] : [])),
          );
          for (const entry of scopedEntries) {
            expect(shownIds.has(MessageId.make(`optimistic:${entry.localId}`))).toBe(
              entry.roomId === targetRoomId,
            );
          }
          const foreignTexts = scopedEntries
            .filter((entry) => entry.roomId !== targetRoomId)
            .map((entry) => `local ${entry.localId} ${entry.text}`);
          for (const item of merged) {
            if (item.type === "message") expect(foreignTexts).not.toContain(item.text);
          }
          if (!scopedEntries.some((entry) => entry.roomId === targetRoomId)) {
            expect(merged).toBe(items);
          }
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("roomCoyoteTarget", () => {
  it("∀ 撤回动作与当前房间：目标始终是动作绑定的房间与成员", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(roomId, otherRoomId),
        fc.constantFrom(roomId, otherRoomId),
        fc.record({
          kind: fc.constantFrom("stop" as const, "removeMember" as const),
          memberId: fc.uuid(),
          instanceId: fc.uuid(),
          name: fc.string({ minLength: 1, maxLength: 24 }),
        }),
        (actionRoomId, currentRoomId, payload) => {
          const action: RoomCoyoteAction =
            payload.kind === "stop"
              ? { kind: "stop", roomId: actionRoomId }
              : {
                  kind: "removeMember",
                  roomId: actionRoomId,
                  memberId: RoomMemberId.make(payload.memberId),
                  instanceId: RoomMemberInstanceId.make(`rmi:${payload.instanceId}`),
                  name: payload.name,
                };
          const target = roomCoyoteTarget(action);
          expect(target.kind).toBe(action.kind);
          expect(target.roomId).toBe(actionRoomId);
          expect(target.roomId === currentRoomId).toBe(actionRoomId === currentRoomId);
          if (target.kind === "removeMember" && action.kind === "removeMember") {
            expect(target.memberId).toBe(action.memberId);
            expect(target.instanceId).toBe(action.instanceId);
          }
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("roomTimelineTailKey", () => {
  it("changes with the tail's identity and order, and only then", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.integer({ min: 1, max: 100_000 }),
        fc.integer({ min: 1, max: 100_000 }),
        fc.integer({ min: 1, max: 100_000 }),
        (id, order, otherOrder, sequence) => {
          const first = message({ id: `room:${id}`, order, eventSequence: sequence, text: "tail" });
          expect(roomTimelineTailKey([first])).toBe(roomTimelineTailKey([first]));
          if (otherOrder !== order) {
            const moved = message({
              id: `room:${id}`,
              order: otherOrder,
              eventSequence: sequence,
              text: "tail",
            });
            expect(roomTimelineTailKey([moved])).not.toBe(roomTimelineTailKey([first]));
          }
          const edited = message({
            id: `room:${id}-edit`,
            order,
            eventSequence: sequence,
            text: "tail",
          });
          expect(roomTimelineTailKey([edited])).not.toBe(roomTimelineTailKey([first]));
        },
      ),
      { numRuns: 250 },
    );
    expect(roomTimelineTailKey([])).toBe("empty");
  });
});

describe("handoffCapsuleFacts", () => {
  const handoff = (input: {
    readonly fileCommits: ReadonlyArray<string>;
    readonly openQuestions: ReadonlyArray<string>;
  }): RoomTellHandoff => ({
    done: "Did the thing",
    evidence: [
      ...input.fileCommits.map((commit) => ({ kind: "file" as const, path: "src/a.ts", commit })),
      { kind: "url" as const, url: "https://example.com" },
    ],
    openQuestions: input.openQuestions,
    nextStep: "Run the tests",
  });

  it("takes the short commit from the first file evidence and counts the rest", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[0-9a-f]{40}$/u), { minLength: 1, maxLength: 4 }),
        fc.array(fc.string({ minLength: 1, maxLength: 20 }), { maxLength: 4 }),
        (commits, questions) => {
          const facts = handoffCapsuleFacts(
            handoff({ fileCommits: commits, openQuestions: questions }),
          );
          expect(facts.evidenceCount).toBe(commits.length + 1);
          expect(facts.openAskCount).toBe(questions.length);
          expect(facts.sha7).toBe(commits[0]!.slice(0, 7));
        },
      ),
      { numRuns: 250 },
    );
  });

  it("reports no short commit when no file evidence exists", () => {
    const facts = handoffCapsuleFacts({
      done: "Reviewed",
      evidence: [{ kind: "url", url: "https://example.com" }],
      openQuestions: [],
      nextStep: "Ship it",
    });
    expect(facts).toEqual({ evidenceCount: 1, openAskCount: 0, sha7: null });
  });
});

const transientKeys = (items: ReadonlyArray<RoomTimelineItem>): ReadonlyArray<string> =>
  items
    .filter((item) => item.type !== "message")
    .map((item) =>
      item.type === "proposal"
        ? `proposal:${item.delivery.deliveryId}`
        : item.type === "post"
          ? `post:${item.messageId}`
          : `notice:${item.kind}`,
    );

const messageIds = (items: ReadonlyArray<RoomTimelineItem>): ReadonlyArray<string> =>
  items.flatMap((item) => (item.type === "message" ? [item.messageId] : []));

describe("mergeRoomTimelineIncrement", () => {
  it("clears the transient cards on an empty page and keeps every durable message", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 8 }), { maxLength: 8 }),
        fc.nat(4),
        fc.array(fc.string({ maxLength: 8 }), { maxLength: 4 }),
        (texts, notices, laterTexts) => {
          const durable = texts.map((text, index) =>
            message({ id: `room:${index}`, order: index + 1, eventSequence: index + 1, text }),
          );
          const window: ReadonlyArray<RoomTimelineItem> = [
            ...durable,
            ...Array.from({ length: notices }, (_, index) => notice(durable.length + index + 1)),
            proposal({ deliveryId: "delivery:1", target: red.memberId, order: durable.length + 9 }),
          ];
          // `epoch: 0` keeps the pending proposal approvable, so the window really carries it.
          const before = mergeRoomTimeline({ members: [host, red], items: window, epoch: 0 });
          // One notice kind at most, plus the one pending proposal.
          expect(before.length).toBe(durable.length + 1 + (notices > 0 ? 1 : 0));

          const after = mergeRoomTimeline({
            members: [host, red],
            items: mergeRoomTimelineIncrement(window, []),
            epoch: 0,
          });
          // The empty page is the server saying nothing is waiting any more.
          expect(transientKeys(after)).toEqual([]);
          expect(messageIds(after)).toEqual(messageIds(before));

          // A page with only new messages still drops the old transients and keeps the rest.
          const next = mergeRoomTimelineIncrement(
            window,
            laterTexts.map((text, index) =>
              message({
                id: `room:later:${index}`,
                order: durable.length + 20 + index,
                eventSequence: durable.length + 20 + index,
                text,
              }),
            ),
          );
          expect([...messageIds(next)].sort()).toEqual(
            [...messageIds(window), ...laterTexts.map((_, index) => `room:later:${index}`)].sort(),
          );
          expect(transientKeys(next)).toEqual([]);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("refuses stale proposals once members or the epoch moved on", () => {
    fc.assert(
      fc.property(fc.nat(4), fc.nat(2), (notices, epoch) => {
        const window: ReadonlyArray<RoomTimelineItem> = [
          message({ id: "room:1", order: 1, eventSequence: 1, text: "hello" }),
          ...Array.from({ length: notices }, (_, index) => notice(2 + index)),
          proposal({ deliveryId: `delivery:${epoch}`, target: red.memberId, order: 9, epoch }),
        ];
        const cleared = mergeRoomTimelineIncrement(window, []);
        expect(mergeRoomTimeline({ members: [host], items: cleared, epoch: epoch + 1 })).toEqual([
          message({ id: "room:1", order: 1, eventSequence: 1, text: "hello" }),
        ]);
      }),
      { numRuns: 250 },
    );
  });

  it("folds trailing pages onto one cursor without losing or duplicating a message", () => {
    const entry = fc.record({
      text: fc.string({ maxLength: 6 }),
      kind: fc.constantFrom("message" as const, "notice" as const, "proposal" as const),
    });
    fc.assert(
      fc.property(fc.array(entry, { maxLength: 12 }), (entries) => {
        const pages = new Map<number, RoomTimelineItem[]>();
        let index = 0;
        for (const row of entries) {
          const page = Math.min(3, Math.floor(index / 3));
          const order = index + 2;
          const item: RoomTimelineItem =
            row.kind === "message"
              ? message({ id: `room:${index}`, order, eventSequence: order, text: row.text })
              : row.kind === "notice"
                ? notice(order)
                : proposal({ deliveryId: `delivery:${index}`, target: red.memberId, order });
          const bucket = pages.get(page) ?? [];
          bucket.push(item);
          pages.set(page, bucket);
          index += 1;
        }

        let items: ReadonlyArray<RoomTimelineItem> = [
          message({ id: "room:seed", order: 1, eventSequence: 1, text: "seed" }),
        ];
        const durable = new Set<string>(messageIds(items));
        for (const page of [...pages.keys()].sort((left, right) => left - right)) {
          const delta = pages.get(page) ?? [];
          const cursor = roomTimelineAfterSequence(items) ?? 0;
          const merged = mergeRoomTimelineIncrement(items, delta);
          const nextCursor = roomTimelineAfterSequence(merged) ?? 0;
          // The cursor never rewinds, and a page carrying a message always moves it forward.
          expect(nextCursor).toBeGreaterThanOrEqual(cursor);
          if (delta.some((item) => item.type === "message")) {
            expect(nextCursor).toBeGreaterThan(cursor);
          }
          for (const item of delta) {
            if (item.type === "message") durable.add(item.messageId);
          }
          const shown = messageIds(merged);
          // Zero duplication and zero loss, however many pages trail each other.
          expect(new Set(shown).size).toBe(shown.length);
          expect([...shown].sort()).toEqual([...durable].sort());
          // Only the last page's transients survive the merge (a notice kind is one row).
          expect(new Set(transientKeys(merged))).toEqual(new Set(transientKeys(delta)));
          items = merged;
        }
      }),
      { numRuns: 250 },
    );
  });
});

describe("settleOptimisticRoomMessage", () => {
  it("∀ 空房间/未拉回窗口且不足 200 条：settled 仍 pending 且可见不闪退", () => {
    const emptySettled = settleOptimisticRoomMessage(
      [optimistic({ localId: "first", text: "hello", afterOrder: -Infinity })],
      "first",
      [],
      roomId,
    );
    expect(emptySettled).toHaveLength(1);
    expect(emptySettled[0]?.settled).toBe(true);
    expect(
      mergeRoomOptimisticMessages([], emptySettled, roomId).some(
        (item) => item.type === "message" && item.messageId === MessageId.make("optimistic:first"),
      ),
    ).toBe(true);

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 199 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.constantFrom("ok", "ship it", "测试"),
        (serverCount, minOrder, text) => {
          const serverItems = Array.from({ length: serverCount }, (_, index) =>
            message({
              id: `room:window-${index}`,
              order: minOrder + index,
              eventSequence: index + 1,
              text: `server ${minOrder} ${index}`,
            }),
          );
          const post = optimistic({ localId: "target", text, afterOrder: minOrder - 1 });
          const settled = settleOptimisticRoomMessage([post], "target", serverItems, roomId);
          expect(settled).toHaveLength(1);
          expect(settled[0]?.settled).toBe(true);
          expect(settleOptimisticRoomMessage(settled, "target", serverItems, roomId)).toBe(settled);
          const merged = mergeRoomOptimisticMessages(serverItems, settled, roomId);
          expect(
            merged.some(
              (item) =>
                item.type === "message" && item.messageId === MessageId.make("optimistic:target"),
            ),
          ).toBe(true);
          expect(merged).toHaveLength(serverCount + 1);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ 少于 200 条窗口内并发新消息不误吞 settled 乐观消息", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 199 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.boolean(),
        fc.constantFrom("ok", "ship it", "测试"),
        (serverCount, minOrder, useNegativeInfinity, text) => {
          const afterOrder = useNegativeInfinity ? -Infinity : minOrder - 1;
          const serverItems = Array.from({ length: serverCount }, (_, index) =>
            message({
              id: `room:concurrent-${index}`,
              order: minOrder + index,
              eventSequence: index + 1,
              text: `server ${minOrder} ${index}`,
            }),
          );
          const post = optimistic({ localId: "target", text, afterOrder });
          const settled = settleOptimisticRoomMessage([post], "target", [], roomId);
          expect(settled[0]?.settled).toBe(true);
          // minMessageOrder > afterOrder，但本轮窗口不满 200 条，不能走滑窗回收。
          const reclaimed = reclaimDeliveredOptimisticMessages(settled, serverItems, roomId);
          expect(reclaimed).toBe(settled);
          expect(reclaimed).toHaveLength(1);
          const merged = mergeRoomOptimisticMessages(serverItems, settled, roomId);
          expect(
            merged.some(
              (item) =>
                item.type === "message" && item.messageId === MessageId.make("optimistic:target"),
            ),
          ).toBe(true);
          expect(merged).toHaveLength(serverCount + 1);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ 200 条滑窗滚出后回收 settled 不回魂，但保留在途请求", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 200, max: 260 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.integer({ min: 0, max: 2 }),
        fc.constantFrom("ok", "ship it", "测试"),
        (serverCount, minOrder, afterOrderMode, text) => {
          const afterOrder =
            afterOrderMode === 0 ? -Infinity : afterOrderMode === 1 ? minOrder - 1 : undefined;
          const serverItems = Array.from({ length: serverCount }, (_, index) =>
            message({
              id: `room:rolled-${index}`,
              order: minOrder + index,
              eventSequence: index + 1,
              text: `server ${minOrder} ${index}`,
            }),
          );
          const settled = settleOptimisticRoomMessage(
            [optimistic({ localId: "settled", text, afterOrder })],
            "settled",
            [],
            roomId,
          );
          const settledPost = settled[0]!;
          expect(settledPost.settled).toBe(true);
          const inFlightPost = optimistic({
            localId: "in-flight",
            text: `in-flight ${minOrder}`,
            afterOrder,
          });
          const reclaimed = reclaimDeliveredOptimisticMessages(
            [settledPost, inFlightPost],
            serverItems,
            roomId,
          );
          expect(reclaimed).toEqual([inFlightPost]);
          expect(reclaimed[0]).toBe(inFlightPost);
          const mergedDirect = mergeRoomOptimisticMessages(
            serverItems,
            [settledPost, inFlightPost],
            roomId,
          );
          const mergedReclaimed = mergeRoomOptimisticMessages(serverItems, reclaimed, roomId);
          for (const merged of [mergedDirect, mergedReclaimed]) {
            expect(
              merged.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:settled"),
              ),
            ).toBe(false);
            expect(
              merged.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:in-flight"),
              ),
            ).toBe(true);
          }
          expect(mergedDirect).toEqual(mergedReclaimed);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("failOptimisticRoomMessage", () => {
  it("∀ 失败回滚无论窗口是否为空或不足 200 条，立即移除目标且不误伤其他", () => {
    const emptyFailed = failOptimisticRoomMessage(
      [
        optimistic({ localId: "target", text: "hello" }),
        optimistic({ roomId: otherRoomId, localId: "target", text: "other room" }),
      ],
      "target",
      [],
      roomId,
    );
    expect(emptyFailed).toHaveLength(1);
    expect(emptyFailed[0]?.roomId).toBe(otherRoomId);
    const delivered = message({ id: "room:delivered", order: 1, eventSequence: 1, text: "gone" });
    expect(
      failOptimisticRoomMessage(
        [
          optimistic({ localId: "gone", text: "gone" }),
          optimistic({ localId: "failed", text: "failed" }),
        ],
        "failed",
        [delivered],
        roomId,
      ),
    ).toEqual([]);

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            roomId: fc.constantFrom(roomId, otherRoomId),
            localId: fc.uuid(),
            text: fc.stringMatching(/^[A-Za-z0-9 ]{0,20}$/),
          }),
          { maxLength: 8 },
        ),
        fc.uuid(),
        fc.integer({ min: 0, max: 199 }),
        (entries, targetId, serverCount) => {
          const targetPost = optimistic({ localId: targetId, text: "target" });
          const otherRoomSameId = optimistic({
            roomId: otherRoomId,
            localId: targetId,
            text: "same id in another room",
          });
          const others = entries.map((entry, index) =>
            optimistic({
              roomId: entry.roomId,
              localId: `entry-${index}-${entry.localId}`,
              text: `text ${entry.localId} ${entry.text}`,
            }),
          );
          const optimisticPosts = [targetPost, otherRoomSameId, ...others];
          const serverItems = Array.from({ length: serverCount }, (_, index) =>
            message({
              id: `room:other-${index}`,
              order: index + 1,
              eventSequence: index + 1,
              text: `server ${index}`,
            }),
          );
          const failed = failOptimisticRoomMessage(optimisticPosts, targetId, serverItems, roomId);
          expect(failed).toEqual([otherRoomSameId, ...others]);
          expect(failOptimisticRoomMessage(optimisticPosts, "missing", serverItems, roomId)).toBe(
            optimisticPosts,
          );
          expect(
            failOptimisticRoomMessage(optimisticPosts, targetId, serverItems, otherRoomId),
          ).toEqual([targetPost, ...others]);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("reclaimDeliveredOptimisticMessages", () => {
  it("does not let a historical message with the same text swallow a newer optimistic post", () => {
    const oldMessage = message({ id: "room:old", order: 5, eventSequence: 5, text: "ok" });
    const post = optimistic({ localId: "new", text: "ok", afterOrder: 5 });
    const mergedBeforeDelivery = mergeRoomOptimisticMessages([oldMessage], [post], roomId);
    expect(
      mergedBeforeDelivery.filter((item) => item.type === "message").map((item) => item.text),
    ).toEqual(["ok", "ok"]);
    expect(reclaimDeliveredOptimisticMessages([post], [oldMessage], roomId)).toEqual([post]);

    const delivered = message({ id: "room:new", order: 6, eventSequence: 6, text: "ok" });
    const itemsAfterDelivery = [oldMessage, delivered];
    expect(reclaimDeliveredOptimisticMessages([post], itemsAfterDelivery, roomId)).toEqual([]);
    expect(mergeRoomOptimisticMessages(itemsAfterDelivery, [post], roomId)).toBe(
      itemsAfterDelivery,
    );
  });

  it("∀ historical same-text messages never swallow a newer optimistic post", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 1, max: 5 }),
        fc.constantFrom("ok", "ship it", "测试"),
        (firstOrder, count, text) => {
          const items = Array.from({ length: count }, (_, index) =>
            message({
              id: `room:old-${index}`,
              order: firstOrder + index,
              eventSequence: index + 1,
              text,
            }),
          );
          const lastOrder = firstOrder + count - 1;
          const post = optimistic({ localId: "new", text, afterOrder: lastOrder });
          const merged = mergeRoomOptimisticMessages(items, [post], roomId);
          expect(
            merged.some(
              (item) =>
                item.type === "message" && item.messageId === MessageId.make("optimistic:new"),
            ),
          ).toBe(true);
          expect(reclaimDeliveredOptimisticMessages([post], items, roomId)).toEqual([post]);

          const newer = message({
            id: "room:new",
            order: lastOrder + 1,
            eventSequence: count + 1,
            text,
          });
          expect(reclaimDeliveredOptimisticMessages([post], [...items, newer], roomId)).toEqual([]);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ consumes matching server messages one-to-one and respects afterOrder", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: -5, max: 25 }), { maxLength: 6 }),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: -1, max: 20 }),
        fc.constantFrom("ok", "ship it", "测试"),
        (serverOrders, optimisticCount, afterOrder, text) => {
          const serverItems = serverOrders.map((order, index) =>
            message({
              id: `room:server-${index}`,
              order,
              eventSequence: index + 1,
              text,
            }),
          );
          const optimisticPosts = Array.from({ length: optimisticCount }, (_, index) =>
            optimistic({ localId: `local-${index}`, text, afterOrder }),
          );
          const matchingServerCount = serverOrders.filter((order) => order > afterOrder).length;
          const consumed = Math.min(optimisticCount, matchingServerCount);
          const reclaimed = reclaimDeliveredOptimisticMessages(
            optimisticPosts,
            serverItems,
            roomId,
          );
          expect(reclaimed).toHaveLength(optimisticCount - consumed);

          const merged = mergeRoomOptimisticMessages(serverItems, optimisticPosts, roomId);
          const shown = merged.filter((item) => item.type === "message" && item.text === text);
          expect(shown).toHaveLength(serverOrders.length + optimisticCount - consumed);
          const shownIds = shown.map((item) => (item.type === "message" ? item.messageId : ""));
          expect(new Set(shownIds).size).toBe(shownIds.length);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("drops only optimistic posts whose localId a delivered server message confirms", () => {
    const items = [message({ id: "room:1", order: 1, eventSequence: 1, text: "ship it" })];
    const optimisticPosts = [
      optimistic({ localId: "a", text: "ship it" }),
      optimistic({ localId: "b", text: "still pending" }),
      optimistic({ roomId: otherRoomId, localId: "c", text: "other room" }),
    ];
    expect(reclaimDeliveredOptimisticMessages(optimisticPosts, items, roomId)).toEqual([
      optimisticPosts[1],
      optimisticPosts[2],
    ]);
    expect(reclaimDeliveredOptimisticMessages(optimisticPosts, [], roomId)).toBe(optimisticPosts);
  });

  it("∀ arbitrary optimistic batches never keeps a confirmed post or drops an unconfirmed one", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            roomId: fc.constantFrom(roomId, otherRoomId),
            localId: fc.uuid(),
            text: fc.stringMatching(/^[A-Za-z0-9 ]{0,20}$/),
            delivered: fc.boolean(),
          }),
          { maxLength: 8 },
        ),
        (entries) => {
          const optimisticPosts = entries.map((entry, index) =>
            optimistic({
              roomId: entry.roomId,
              localId: entry.localId,
              text: `text ${index}-${entry.localId} ${entry.text}`,
            }),
          );
          const deliveredPosts = optimisticPosts.filter((_, index) => entries[index]!.delivered);
          const items = deliveredPosts.map((post, index) =>
            message({
              id: `room:delivered-${index}`,
              order: index + 1,
              eventSequence: index + 1,
              text: post.text,
            }),
          );
          const reclaimed = reclaimDeliveredOptimisticMessages(optimisticPosts, items, roomId);
          const expected = optimisticPosts.filter(
            (post, index) => post.roomId !== roomId || !entries[index]!.delivered,
          );
          expect(reclaimed).toEqual(expected);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ 同 eventSequence 连续人类发言：in-flight 推送与 settled 精确编号均 1:1 去重不误吞", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 1, max: 1_000 }),
        fc.integer({ min: 0, max: 4 }),
        fc.constantFrom("ok", "same", "测试"),
        fc.boolean(),
        (sequence, baseUtterance, priorCount, text, pushArrived) => {
          const priorItems = Array.from({ length: priorCount }, (_, index) =>
            message({
              id: `room:prior-${index}`,
              order: sequence,
              eventSequence: sequence,
              text,
              utteranceNumber: baseUtterance + index,
            }),
          );
          const afterUtteranceNumber =
            priorCount === 0 ? -Infinity : baseUtterance + priorCount - 1;
          const post = optimistic({
            localId: "pending",
            text,
            afterOrder: sequence,
            afterUtteranceNumber,
          });
          // 同序同文的历史副本不得吞掉仍在途的新发言。
          expect(reclaimDeliveredOptimisticMessages([post], priorItems, roomId)).toEqual([post]);
          const delivered = message({
            id: "room:pushed",
            order: sequence,
            eventSequence: sequence,
            text,
            utteranceNumber: baseUtterance + priorCount,
          });
          const items = pushArrived ? [...priorItems, delivered] : priorItems;
          const reclaimed = reclaimDeliveredOptimisticMessages([post], items, roomId);
          if (pushArrived) {
            expect(reclaimed).toEqual([]);
            const merged = mergeRoomOptimisticMessages(items, [post], roomId);
            expect(merged).toBe(items);
            expect(
              merged.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:pending"),
              ),
            ).toBe(false);
          } else {
            expect(reclaimed).toEqual([post]);
            const merged = mergeRoomOptimisticMessages(items, [post], roomId);
            expect(
              merged.filter((item) => item.type === "message" && item.text === text),
            ).toHaveLength(priorCount + 1);
            const shownIds = merged
              .filter((item) => item.type === "message")
              .map((item) => item.messageId);
            expect(new Set(shownIds).size).toBe(shownIds.length);
          }
        },
      ),
      { numRuns: 250 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 1, max: 1_000 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
        fc.constantFrom("ok", "same", "测试"),
        (sequence, baseUtterance, deliveredFlags, text) => {
          const optimisticPosts = deliveredFlags.map((_, index) => {
            const utteranceNumber = baseUtterance + index;
            const raw = optimistic({
              localId: `settled-${index}`,
              text,
              afterOrder: sequence,
              afterUtteranceNumber: utteranceNumber - 1,
            });
            const settled = settleOptimisticRoomMessage(
              [raw],
              raw.localId,
              [],
              roomId,
              utteranceNumber,
            );
            expect(settled[0]).toMatchObject({ settled: true, utteranceNumber });
            expect(
              settleOptimisticRoomMessage(settled, raw.localId, [], roomId, utteranceNumber),
            ).toBe(settled);
            return settled[0]!;
          });
          const serverMessages = optimisticPosts.flatMap((post, index) =>
            deliveredFlags[index]
              ? [
                  message({
                    id: `room:settled-${index}`,
                    order: sequence,
                    eventSequence: sequence,
                    text: post.text,
                    utteranceNumber: baseUtterance + index,
                  }),
                ]
              : [],
          );
          // 同文但编号不同的更早/更晚服务端副本都不能误吞任何已结算发言。
          const decoys = [
            message({
              id: "room:decoy-later",
              order: sequence,
              eventSequence: sequence,
              text,
              utteranceNumber: baseUtterance + deliveredFlags.length,
            }),
            ...(baseUtterance > 0
              ? [
                  message({
                    id: "room:decoy-earlier",
                    order: sequence,
                    eventSequence: sequence,
                    text,
                    utteranceNumber: baseUtterance - 1,
                  }),
                ]
              : []),
          ];
          const items = [...serverMessages, ...decoys];
          const reclaimed = reclaimDeliveredOptimisticMessages(optimisticPosts, items, roomId);
          const expected = optimisticPosts.filter((_, index) => !deliveredFlags[index]);
          expect(reclaimed).toEqual(expected);
          const merged = mergeRoomOptimisticMessages(items, optimisticPosts, roomId);
          for (const [index, post] of optimisticPosts.entries()) {
            const optimisticId = MessageId.make(`optimistic:${post.localId}`);
            expect(
              merged.some((item) => item.type === "message" && item.messageId === optimisticId),
            ).toBe(!deliveredFlags[index]);
          }
          for (const item of items) {
            if (item.type !== "message") continue;
            expect(
              merged.filter(
                (entry) => entry.type === "message" && entry.messageId === item.messageId,
              ),
            ).toHaveLength(1);
          }
          expect(
            merged.filter((item) => item.type === "message" && item.text === text),
          ).toHaveLength(serverMessages.length + decoys.length + expected.length);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ 含 notice/proposal 的满 200 条滑窗按全量条目判满并回收 settled，不足 200 条不误收", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 197, max: 198 }),
        fc.integer({ min: 1, max: 1_000 }),
        fc.integer({ min: 0, max: 2 }),
        fc.constantFrom("ok", "ship it", "测试"),
        (messageCount, minOrder, afterOrderMode, text) => {
          const serverItems: RoomTimelineItem[] = [
            ...Array.from({ length: messageCount }, (_, index) =>
              message({
                id: `room:window-${index}`,
                order: minOrder + index,
                eventSequence: index + 1,
                text: `server ${minOrder}-${index}`,
              }),
            ),
            notice(minOrder + messageCount),
            proposal({
              deliveryId: "delivery:window",
              target: red.memberId,
              order: minOrder + messageCount + 1,
            }),
          ];
          const afterOrder =
            afterOrderMode === 0 ? -Infinity : afterOrderMode === 1 ? minOrder - 1 : undefined;
          const settled = settleOptimisticRoomMessage(
            [optimistic({ localId: "settled", text, afterOrder })],
            "settled",
            [],
            roomId,
          );
          const settledPost = settled[0]!;
          expect(settledPost.settled).toBe(true);
          const inFlightPost = optimistic({
            localId: "in-flight",
            text: `in-flight ${minOrder}`,
            afterOrder,
          });
          const optimisticPosts = [settledPost, inFlightPost];
          const reclaimed = reclaimDeliveredOptimisticMessages(
            optimisticPosts,
            serverItems,
            roomId,
          );
          if (serverItems.length >= 200) {
            expect(reclaimed).toEqual([inFlightPost]);
            expect(reclaimed[0]).toBe(inFlightPost);
            const mergedDirect = mergeRoomOptimisticMessages(serverItems, optimisticPosts, roomId);
            expect(
              mergedDirect.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:settled"),
              ),
            ).toBe(false);
            expect(
              mergedDirect.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:in-flight"),
              ),
            ).toBe(true);
            expect(mergeRoomOptimisticMessages(serverItems, reclaimed, roomId)).toEqual(
              mergedDirect,
            );
          } else {
            expect(reclaimed).toBe(optimisticPosts);
            const merged = mergeRoomOptimisticMessages(serverItems, optimisticPosts, roomId);
            expect(
              merged.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:settled"),
              ),
            ).toBe(true);
            expect(
              merged.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:in-flight"),
              ),
            ).toBe(true);
          }
        },
      ),
      { numRuns: 250 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 1, max: 1_000 }),
        fc.constantFrom(199, 200),
        fc.constantFrom("ok", "ship it", "测试"),
        (sequence, baseUtterance, windowCount, text) => {
          const serverItems = Array.from({ length: windowCount }, (_, index) =>
            message({
              id: `room:same-seq-${index}`,
              order: sequence,
              eventSequence: sequence,
              text: `server ${index}`,
              utteranceNumber: baseUtterance + index,
            }),
          );
          const raw = optimistic({
            localId: "settled",
            text,
            afterOrder: sequence,
            afterUtteranceNumber: baseUtterance - 2,
          });
          const settled = settleOptimisticRoomMessage(
            [raw],
            "settled",
            [],
            roomId,
            baseUtterance - 1,
          );
          const settledPost = settled[0]!;
          expect(settledPost).toMatchObject({
            settled: true,
            utteranceNumber: baseUtterance - 1,
          });
          const inFlightPost = optimistic({
            localId: "in-flight",
            text: `in-flight ${text}`,
            afterOrder: sequence,
            afterUtteranceNumber: baseUtterance - 2,
          });
          const optimisticPosts = [settledPost, inFlightPost];
          const reclaimed = reclaimDeliveredOptimisticMessages(
            optimisticPosts,
            serverItems,
            roomId,
          );
          if (windowCount >= 200) {
            expect(reclaimed).toEqual([inFlightPost]);
            expect(reclaimed[0]).toBe(inFlightPost);
            const merged = mergeRoomOptimisticMessages(serverItems, optimisticPosts, roomId);
            expect(
              merged.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:settled"),
              ),
            ).toBe(false);
            expect(
              merged.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:in-flight"),
              ),
            ).toBe(true);
          } else {
            expect(reclaimed).toBe(optimisticPosts);
            expect(
              mergeRoomOptimisticMessages(serverItems, optimisticPosts, roomId).some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:settled"),
              ),
            ).toBe(true);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ 无人类发言的满 200 条窗口回收空房首条 settled，保护未滚出老数据且在途/不足 200 条不误收", () => {
    const botMessage = (order: number, index: number): RoomTimelineItem => ({
      type: "message",
      order,
      eventSequence: order,
      messageId: MessageId.make(`room:bot-window-${index}`),
      threadId: red.threadId,
      role: "user",
      author: { kind: "bot", botId: BotId.make("bot:red"), name: red.name },
      text: `bot ${order}-${index}`,
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    fc.assert(
      fc.property(
        fc.integer({ min: 199, max: 202 }),
        fc.integer({ min: 1, max: 1_000 }),
        fc.boolean(),
        fc.constantFrom("ok", "ship it", "测试"),
        (totalItems, minOrder, includeTransients, text) => {
          const transientCount = includeTransients ? 2 : 0;
          const botCount = totalItems - transientCount;
          const items: RoomTimelineItem[] = Array.from({ length: botCount }, (_, index) =>
            botMessage(minOrder + index, index),
          );
          if (includeTransients) {
            items.push(notice(minOrder + botCount));
            items.push(
              proposal({
                deliveryId: "delivery:bot-window",
                target: red.memberId,
                order: minOrder + botCount + 1,
              }),
            );
          }
          expect(items).toHaveLength(totalItems);

          const settled = settleOptimisticRoomMessage(
            [optimistic({ localId: "first", text, afterOrder: -Infinity })],
            "first",
            [],
            roomId,
            1,
          );
          const firstPost = settled[0]!;
          expect(firstPost).toMatchObject({ settled: true, utteranceNumber: 1 });
          const inFlightPost = optimistic({
            localId: "in-flight",
            text: `in-flight ${text}`,
            afterOrder: -Infinity,
          });
          const guardedPost = settleOptimisticRoomMessage(
            [
              optimistic({
                localId: "guarded",
                text: `guarded ${text}`,
                afterOrder: minOrder,
              }),
            ],
            "guarded",
            [],
            roomId,
            2,
          )[0]!;
          expect(guardedPost).toMatchObject({ settled: true, utteranceNumber: 2 });

          const optimisticPosts = [firstPost, inFlightPost, guardedPost];
          const reclaimed = reclaimDeliveredOptimisticMessages(optimisticPosts, items, roomId);
          if (totalItems >= 200) {
            expect(reclaimed).toEqual([inFlightPost, guardedPost]);
            expect(reclaimed[0]).toBe(inFlightPost);
            expect(reclaimed[1]).toBe(guardedPost);
            const merged = mergeRoomOptimisticMessages(items, optimisticPosts, roomId);
            expect(
              merged.some(
                (item) =>
                  item.type === "message" && item.messageId === MessageId.make("optimistic:first"),
              ),
            ).toBe(false);
            expect(
              merged.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:in-flight"),
              ),
            ).toBe(true);
            expect(
              merged.some(
                (item) =>
                  item.type === "message" &&
                  item.messageId === MessageId.make("optimistic:guarded"),
              ),
            ).toBe(true);
          } else {
            expect(reclaimed).toBe(optimisticPosts);
            const merged = mergeRoomOptimisticMessages(items, optimisticPosts, roomId);
            for (const localId of ["first", "in-flight", "guarded"]) {
              expect(
                merged.some(
                  (item) =>
                    item.type === "message" &&
                    item.messageId === MessageId.make(`optimistic:${localId}`),
                ),
              ).toBe(true);
            }
          }
        },
      ),
      { numRuns: 250 },
    );
  });
});
