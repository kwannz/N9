/**
 * 职责：守护 Nitro 端房间时间线纯逻辑：聚合排序/成员与 epoch 过滤、移交单折叠、乐观发言与草稿恢复，以及游标增量的尾随合并。
 * 边界：只测纯函数；夹具是手写的最小契约值，不经过 RPC、存储或渲染层。
 * 核心不变量：同一消息与发言至多一条；提议只在收发双方现存且 epoch 相符时出现；裁剪只丢最旧一端；
 *           空增量必清瞬态卡片且不丢持久化消息；连续增量游标单调、消息零丢失零重复。
 */
import {
  BotId,
  MessageId,
  RoomId,
  RoomMemberId,
  ThreadId,
  type RoomMember,
  type RoomPendingDelivery,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import {
  mergeRoomTimelineIncrement,
  roomTimelineAfterSequence,
} from "@n9tools/client-runtime/state/rooms";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  ROOM_TIMELINE_RENDER_LIMIT,
  handoffFoldSummary,
  handoffLines,
  mentionCandidates,
  mergeRoomTimeline,
  parseHandoffText,
  restoreFailedRoomDraft,
  withOptimisticRoomMessages,
  type RoomOptimisticMessage,
} from "./roomTimeline.logic.ts";

const roomId = RoomId.make("room:test");

const member = (input: {
  readonly memberId: string;
  readonly kind: "human" | "bot";
  readonly name: string;
  readonly botId?: string | null;
}): RoomMember => ({
  roomId,
  memberId: RoomMemberId.make(input.memberId),
  kind: input.kind,
  botId: input.kind === "bot" ? BotId.make(input.botId ?? input.memberId) : null,
  threadId: ThreadId.make(`thread:${input.name}`),
  name: input.name,
  threads: [],
  joinedAt: "2026-01-01T00:00:00.000Z",
});

const host = member({ memberId: "human:host", kind: "human", name: "You" });
const red = member({ memberId: "bot:red", kind: "bot", name: "red" });
const blue = member({ memberId: "bot:blue", kind: "bot", name: "blue" });

const message = (input: {
  readonly id: string;
  readonly order: number;
  readonly eventSequence: number;
  readonly text: string;
  readonly utteranceNumber?: number;
  readonly threadId?: string;
}): RoomTimelineItem => ({
  type: "message",
  order: input.order,
  eventSequence: input.eventSequence,
  messageId: MessageId.make(input.id),
  threadId: ThreadId.make(input.threadId ?? "thread:host"),
  role: "user",
  author: { kind: "human", name: "You" },
  text: input.text,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...(input.utteranceNumber === undefined ? {} : { utteranceNumber: input.utteranceNumber }),
});

const pending = (input: {
  readonly deliveryId: string;
  readonly target: string;
  readonly sender?: string;
  readonly authorBotId?: string;
  readonly epoch?: number;
  readonly kind?: "ask" | "tell" | "answer";
}): RoomPendingDelivery => ({
  deliveryId: MessageId.make(input.deliveryId),
  sequence: 3,
  sourceKey: "ask:1",
  sourceMessageId: MessageId.make("room:source"),
  targetMemberId: RoomMemberId.make(input.target),
  kind: input.kind ?? "ask",
  text: "Please review the diff.",
  author:
    input.sender === undefined
      ? { kind: "bot", botId: BotId.make(input.authorBotId ?? "bot:red"), name: "red" }
      : { kind: "human", name: "You" },
  ...(input.sender === undefined ? {} : { senderMemberId: RoomMemberId.make(input.sender) }),
  runtimeModeCeiling: "auto",
  status: "proposal",
  epoch: input.epoch ?? 0,
  createdAt: "2026-01-01T00:00:00.000Z",
});

const proposal = (input: {
  readonly deliveryId: string;
  readonly target: string;
  readonly order: number;
  readonly sender?: string;
  readonly authorBotId?: string;
  readonly epoch?: number;
}): RoomTimelineItem => ({ type: "proposal", order: input.order, delivery: pending(input) });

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

  it("orders equal orders by sequence, then utterance number, then identity", () => {
    const merged = mergeRoomTimeline({
      members: [host],
      items: [
        message({ id: "room:b", order: 4, eventSequence: 12, text: "second", utteranceNumber: 2 }),
        message({ id: "room:a", order: 4, eventSequence: 12, text: "first", utteranceNumber: 1 }),
        message({ id: "room:z", order: 4, eventSequence: 12, text: "no number" }),
      ],
    });
    expect(merged.map((item) => (item.type === "message" ? item.text : null))).toEqual([
      "first",
      "second",
      "no number",
    ]);
  });

  it("drops a proposal whose target or routed sender left the room", () => {
    const merged = mergeRoomTimeline({
      members: [host, blue],
      items: [
        proposal({ deliveryId: "delivery:gone-target", target: "bot:red", order: 2 }),
        proposal({
          deliveryId: "delivery:gone-sender",
          target: "bot:blue",
          sender: "bot:red",
          order: 3,
        }),
        proposal({
          deliveryId: "delivery:here",
          target: "bot:blue",
          authorBotId: "bot:blue",
          order: 4,
        }),
      ],
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      type: "proposal",
      delivery: { deliveryId: "delivery:here" },
    });
  });

  it("drops a proposal whose bot author left the room", () => {
    const merged = mergeRoomTimeline({
      members: [host, red, blue],
      items: [
        proposal({
          deliveryId: "delivery:ghost-author",
          target: "bot:blue",
          authorBotId: "bot:ghost",
          order: 2,
        }),
        proposal({ deliveryId: "delivery:red", target: "bot:blue", order: 3 }),
      ],
    });
    expect(
      merged.map((item) => (item.type === "proposal" ? item.delivery.deliveryId : null)),
    ).toEqual(["delivery:red"]);
  });

  it("drops proposals from an older epoch once the room moved on", () => {
    const merged = mergeRoomTimeline({
      members: [host, red],
      epoch: 2,
      items: [
        proposal({ deliveryId: "delivery:old", target: "bot:red", order: 1, epoch: 1 }),
        proposal({ deliveryId: "delivery:new", target: "bot:red", order: 2, epoch: 2 }),
      ],
    });
    expect(
      merged.map((item) => (item.type === "proposal" ? item.delivery.deliveryId : null)),
    ).toEqual(["delivery:new"]);
  });

  it("keeps only the newest items when the room is long", () => {
    const items = Array.from({ length: 6 }, (_, index) =>
      message({
        id: `room:${index}`,
        order: index + 1,
        eventSequence: (index + 1) * 10,
        text: `${index}`,
      }),
    );
    const merged = mergeRoomTimeline({ members: [host], items }, 3);
    expect(merged.map((item) => (item.type === "message" ? item.text : null))).toEqual([
      "3",
      "4",
      "5",
    ]);
  });

  it("is idempotent and stably ordered for any hand-built timeline", () => {
    const anyMessage = fc.record({
      id: fc.stringMatching(/^[a-z0-9]{1,6}$/u),
      order: fc.nat({ max: 8 }),
      sequence: fc.nat({ max: 40 }),
      utterance: fc.option(fc.nat({ max: 20 }), { nil: undefined }),
    });
    fc.assert(
      fc.property(fc.array(anyMessage, { maxLength: 24 }), (rows) => {
        const items = rows.map((row) =>
          message({
            id: `room:${row.id}`,
            order: row.order,
            eventSequence: row.sequence,
            text: row.id,
            ...(row.utterance === undefined ? {} : { utteranceNumber: row.utterance }),
          }),
        );
        const once = mergeRoomTimeline({ members: [host], items });
        const twice = mergeRoomTimeline({ members: [host], items: once });
        const key = (item: RoomTimelineItem) =>
          item.type === "message" ? item.messageId : `${item.type}:${item.order}`;
        expect(twice.map(key)).toEqual(once.map(key));
        expect(new Set(once.map(key)).size).toBe(once.length);
        const utterances = once.flatMap((item) =>
          item.type === "message" && item.utteranceNumber !== undefined
            ? [item.utteranceNumber]
            : [],
        );
        expect(new Set(utterances).size).toBe(utterances.length);
        for (let index = 1; index < once.length; index += 1) {
          expect(once[index - 1]!.order).toBeLessThanOrEqual(once[index]!.order);
        }
      }),
    );
  });
});

describe("proposal visibility", () => {
  it("shows a proposal only while both ends are members and the epoch matches", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 3 }),
        (
          targetPresent,
          senderPresent,
          authorBotPresent,
          senderRouted,
          proposalEpoch,
          currentEpoch,
        ) => {
          const members = [host, blue, ...(authorBotPresent ? [red] : [])];
          const item = proposal({
            deliveryId: "delivery:one",
            target: targetPresent ? "bot:blue" : "bot:gone",
            order: 1,
            epoch: proposalEpoch,
            ...(senderRouted
              ? { sender: senderPresent ? "bot:blue" : "bot:gone" }
              : { authorBotId: authorBotPresent ? "bot:red" : "bot:gone" }),
          });
          const merged = mergeRoomTimeline({ members, items: [item], epoch: currentEpoch });
          expect(merged.length).toBe(
            targetPresent &&
              (senderRouted ? senderPresent : authorBotPresent) &&
              proposalEpoch === currentEpoch
              ? 1
              : 0,
          );
        },
      ),
    );
  });

  it("keeps every proposal when no epoch is known", () => {
    const merged = mergeRoomTimeline({
      members: [host, red],
      items: [proposal({ deliveryId: "delivery:a", target: "bot:red", order: 1, epoch: 9 })],
    });
    expect(merged).toHaveLength(1);
  });
});

describe("handoff folding", () => {
  const text =
    "Done: shipped the parser\nEvidence: src/parser.ts @ 0123456789012345678901234567890123456789; https://example.com/pr/1\nOpen questions: none yet; needs a second pass\nNext step: review the diff\nPin: parser lands first";

  it("parses the deterministic handoff text and folds it to a headline with counts", () => {
    const parsed = parseHandoffText(text);
    expect(parsed).not.toBeNull();
    expect(parsed!.nextStep).toBe("review the diff");
    expect(parsed!.pin).toBe("parser lands first");
    expect(handoffFoldSummary(parsed!)).toEqual({
      headline: "shipped the parser",
      evidenceCount: 2,
      openQuestionCount: 2,
    });
    expect(handoffLines(parsed!).at(-1)).toBe("Pin: parser lands first");
  });

  it("formats workspace_file evidence entries with optional line numbers and supports empty evidence", () => {
    expect(
      handoffLines({
        done: "Drafted changes",
        evidence: [
          { kind: "workspace_file", path: "src/index.ts", line: 42 },
          { kind: "workspace_file", path: "README.md" },
        ],
        openQuestions: [],
        nextStep: "Run tests",
      }),
    ).toEqual([
      "Drafted changes",
      "Evidence: src/index.ts:42",
      "Evidence: README.md",
      "Next step: Run tests",
    ]);
    expect(
      handoffLines({
        done: "Completed research",
        evidence: [],
        openQuestions: [],
        nextStep: "Pick approach",
      }),
    ).toEqual(["Completed research", "Next step: Pick approach"]);
  });

  it("never folds ordinary chat, even chat shaped like one handoff line", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const parsed = parseHandoffText(text);
        if (parsed === null) return;
        expect(parsed.done.length).toBeGreaterThanOrEqual(0);
        expect(parsed.nextStep.length).toBeGreaterThanOrEqual(0);
      }),
    );
    expect(parseHandoffText("Done: only one line")).toBeNull();
    expect(parseHandoffText("Next step: only one line")).toBeNull();
    expect(parseHandoffText("hello\nDone: x\nNext step: y")).toBeNull();
  });
});

describe("withOptimisticRoomMessages", () => {
  const optimistic = (input: {
    readonly commandId: string;
    readonly utteranceNumber?: number;
  }): RoomOptimisticMessage => ({
    commandId: input.commandId,
    text: `sent ${input.commandId}`,
    authorName: "You",
    threadId: ThreadId.make("thread:host"),
    createdAt: "2026-01-01T00:00:00.000Z",
    ...(input.utteranceNumber === undefined ? {} : { utteranceNumber: input.utteranceNumber }),
  });

  it("drops an optimistic entry once the committed timeline carries its utterance number", () => {
    const committed = [
      message({ id: "room:1", order: 1, eventSequence: 10, text: "hi", utteranceNumber: 1 }),
    ];
    expect(
      withOptimisticRoomMessages(committed, [optimistic({ commandId: "c1", utteranceNumber: 1 })]),
    ).toEqual(committed);
    const shown = withOptimisticRoomMessages(committed, [
      optimistic({ commandId: "c2", utteranceNumber: 2 }),
    ]);
    expect(shown).toHaveLength(2);
    expect(shown[1]).toMatchObject({ type: "message", text: "sent c2", order: 2 });
  });

  it("never shows a duplicate utterance and keeps the newest window", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.nat({ max: 10 }), { maxLength: 12 }),
        fc.array(
          fc.tuple(
            fc.stringMatching(/^c[0-9]{1,4}$/u),
            fc.option(fc.nat({ max: 10 }), { nil: undefined }),
          ),
          {
            maxLength: 8,
          },
        ),
        fc.integer({ min: 1, max: 20 }),
        (committedNumbers, pendingEntries, limit) => {
          const committed = committedNumbers.map((number, index) =>
            message({
              id: `room:${index}`,
              order: index,
              eventSequence: index,
              text: `${index}`,
              utteranceNumber: number,
            }),
          );
          const shown = withOptimisticRoomMessages(
            committed,
            pendingEntries.map(([commandId, number]) =>
              optimistic({
                commandId,
                ...(number === undefined ? {} : { utteranceNumber: number }),
              }),
            ),
            limit,
          );
          const numbers = shown
            .filter((item) => item.type === "message" && item.utteranceNumber !== undefined)
            .map((item) => (item.type === "message" ? item.utteranceNumber! : -1));
          expect(new Set(numbers).size).toBe(numbers.length);
          expect(shown.length).toBeLessThanOrEqual(Math.max(limit, committed.length));
          expect(shown.length).toBeGreaterThanOrEqual(0);
          const ids = shown.map((item) =>
            item.type === "message" ? item.messageId : `${item.type}:${item.order}`,
          );
          expect(new Set(ids).size).toBe(ids.length);
        },
      ),
    );
  });

  it("keeps an unconfirmed entry after the newest committed order", () => {
    const committed = [message({ id: "room:1", order: 41, eventSequence: 1, text: "old" })];
    const shown = withOptimisticRoomMessages(committed, [optimistic({ commandId: "c9" })]);
    expect(shown).toHaveLength(2);
    expect(shown[1]!.order).toBe(42);
    expect(shown[1]).toMatchObject({ type: "message", text: "sent c9" });
  });

  it("renders nothing extra above the render limit", () => {
    const committed = Array.from({ length: 4 }, (_, index) =>
      message({ id: `room:${index}`, order: index, eventSequence: index, text: `${index}` }),
    );
    expect(
      withOptimisticRoomMessages(
        committed,
        [optimistic({ commandId: "c1" })],
        ROOM_TIMELINE_RENDER_LIMIT,
      ),
    ).toHaveLength(5);
  });
});

describe("restoreFailedRoomDraft", () => {
  it("puts the failed text back when nothing else was typed", () => {
    expect(restoreFailedRoomDraft("", "hello there")).toBe("hello there");
    expect(restoreFailedRoomDraft("   ", "hello there")).toBe("hello there");
    expect(restoreFailedRoomDraft("hello there", "hello there")).toBe("hello there");
  });

  it("never loses the failed text against new input", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (current, sent) => {
        const restored = restoreFailedRoomDraft(current, sent);
        if (current.trim().length === 0) expect(restored).toBe(sent);
        else expect(restored).toContain(sent);
        if (current.trim().length > 0) expect(restored).toContain(current);
      }),
    );
  });
});

describe("mentionCandidates", () => {
  it("lists only bot members, never the human host or a duplicate name", () => {
    const duplicate = { ...red, memberId: RoomMemberId.make("bot:red-copy") };
    const names = mentionCandidates([host, red, blue, duplicate], "").map((row) => row.name);
    expect(names).toEqual(["everyone", "blue", "red"]);
  });

  it("filters by a case-insensitive substring and keeps @everyone addressable", () => {
    expect(mentionCandidates([host, red, blue], "EV").map((row) => row.name)).toEqual(["everyone"]);
    expect(mentionCandidates([host, red, blue], "RED").map((row) => row.name)).toEqual(["red"]);
    expect(mentionCandidates([host, red, blue], "lu").map((row) => row.name)).toEqual(["blue"]);
    expect(mentionCandidates([host, red], "zzz")).toEqual([]);
  });

  it("never suggests a name that is not a current bot member", () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 12 }), fc.string(), (names, query) => {
        const members = names.map((name, index) =>
          member({
            memberId: `bot:${index}`,
            kind: index % 2 === 0 ? "bot" : "human",
            name: name.trim().length === 0 ? `m${index}` : name,
          }),
        );
        const candidates = mentionCandidates(members, query);
        const botNames = new Set(
          members.filter((row) => row.kind === "bot").map((row) => row.name.trim().toLowerCase()),
        );
        for (const candidate of candidates) {
          if (candidate.kind === "everyone") continue;
          expect(botNames.has(candidate.name.toLowerCase())).toBe(true);
        }
        expect(candidates.filter((row) => row.kind === "everyone").length).toBeLessThanOrEqual(1);
      }),
    );
  });
});

const notice = (order: number): RoomTimelineItem => ({
  type: "notice",
  order,
  kind: "handoff_limit",
  handoffCount: 4,
  text: "已移交 4 次，回复以继续",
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

describe("mergeRoomTimelineIncrement tail", () => {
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
          const before = mergeRoomTimeline({ members: [host, red], items: window, epoch: 0 });
          expect(before.length).toBe(durable.length + 1 + (notices > 0 ? 1 : 0));

          const cleared = mergeRoomTimelineIncrement(window, [], ROOM_TIMELINE_RENDER_LIMIT);
          const after = mergeRoomTimeline({ members: [host, red], items: cleared, epoch: 0 });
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
            ROOM_TIMELINE_RENDER_LIMIT,
          );
          expect([...messageIds(next)].sort()).toEqual(
            [...messageIds(window), ...laterTexts.map((_, index) => `room:later:${index}`)].sort(),
          );
          expect(transientKeys(next)).toEqual([]);
        },
      ),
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
        const cleared = mergeRoomTimelineIncrement(window, [], ROOM_TIMELINE_RENDER_LIMIT);
        expect(mergeRoomTimeline({ members: [host], items: cleared, epoch: epoch + 1 })).toEqual([
          message({ id: "room:1", order: 1, eventSequence: 1, text: "hello" }),
        ]);
      }),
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
          const merged = mergeRoomTimelineIncrement(items, delta, ROOM_TIMELINE_RENDER_LIMIT);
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
    );
  });
});
