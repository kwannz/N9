// 职责：守护房间零轮询签名与 afterSequence 增量合并这两条三端共用原语的纯函数口径。
// 边界：只构造契约结构体，不发 RPC、不读时钟、不依赖 React。
// 不变量：签名只随成员线程的活跃状态与消息数变化；合并按身份去重、保持有序且幂等。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type RoomMember,
  type RoomTimelineItem,
} from "@n9tools/contracts";

import {
  DEFAULT_MODEL_ROOM_ERROR,
  isBotMemberThread,
  threadLimitsRoomBots,
  isPendingRoomThreadId,
  leadingBotSummon,
  mergeRoomTimelineIncrement,
  partitionArchivedRooms,
  roomInstanceMembers,
  roomMemberThreadState,
  roomMemberSessionState,
  roomMemberSessionThreadId,
  roomAttentionMemberCount,
  roomMountedFolders,
  roomOrchestration,
  clearRoomEmptyMentionNotice,
  initialRoomEmptyMentionNoticeState,
  roomEmptyMentionNoticeVisible,
  roomModelFailureKind,
  roomNoticeContextKey,
  roomPostWokeNobody,
  showRoomEmptyMentionNotice,
  syncRoomEmptyMentionNoticeContext,
  roomThreadOpenable,
  textMentionsEveryone,
  roomTimelineAfterSequence,
  roomTimelineSignature,
  shouldRefreshRoomTimeline,
} from "./rooms.ts";

type ThreadShell = OrchestrationV2ShellSnapshot["threads"][number];
type ThreadOverrides = {
  readonly status?: ThreadShell["status"];
  readonly activeRunId?: string | null;
  readonly itemCount?: number;
  readonly visibleItemCount?: number;
  readonly pendingRuntimeRequest?: boolean;
  readonly hasActionableProposedPlan?: boolean;
  readonly lastError?: string | null;
};

const thread = (id: string, overrides: ThreadOverrides = {}): ThreadShell =>
  ({
    id,
    status: overrides.status ?? "idle",
    activeRunId: overrides.activeRunId ?? null,
    itemCount: overrides.itemCount ?? 0,
    visibleItemCount: overrides.visibleItemCount ?? 0,
    pendingRuntimeRequest: overrides.pendingRuntimeRequest === true ? { id: "request-1" } : null,
    hasActionableProposedPlan: overrides.hasActionableProposedPlan === true,
    lastError: overrides.lastError ?? null,
  }) as unknown as ThreadShell;

const snapshot = (
  threads: ReadonlyArray<ThreadShell>,
  archivedThreads: ReadonlyArray<ThreadShell> = [],
): Pick<OrchestrationV2ShellSnapshot, "threads" | "archivedThreads"> => ({
  threads,
  archivedThreads,
});

const member = (index: number): RoomMember =>
  ({
    roomId: "room-1",
    memberId: `member-${index}`,
    kind: "bot",
    botId: `bot-${index}`,
    threadId: `thread-${index}`,
    name: `member ${index}`,
    threads: [],
    joinedAt: "2026-01-01T00:00:00.000Z",
  }) as unknown as RoomMember;

describe("room member session state", () => {
  const sessionMember = (overrides: Record<string, unknown> = {}): RoomMember =>
    ({
      roomId: "room-1",
      memberId: "rmi:member-0",
      instanceId: "rmi:member-0",
      kind: "bot",
      botId: "bot-0",
      threadId: "thread-0",
      name: "member 0",
      threads: [],
      joinedAt: "2026-01-01T00:00:00.000Z",
      ...overrides,
    }) as unknown as RoomMember;

  it("shows members without a real thread as not started", () => {
    const pending = sessionMember({ threadId: "pending:rmi:member-0" });
    expect(roomMemberSessionThreadId(pending)).toBeNull();
    expect(roomMemberSessionState(pending, snapshot([])).status).toBe("not_started");
    expect(
      roomMemberSessionThreadId(
        sessionMember({
          threadId: "pending:rmi:member-0",
          threads: [{ projectId: "project-a", threadId: "thread-real" }],
        }),
      ),
    ).toBe("thread-real");
  });

  it("derives attention, working, stalled, failed, completed and idle", () => {
    const attention = sessionMember({ threadId: "thread-0" });
    expect(
      roomMemberSessionState(
        attention,
        snapshot([thread("thread-0", { pendingRuntimeRequest: true })]),
      ).status,
    ).toBe("needs_attention");

    const working = sessionMember({ threadId: "thread-0" });
    expect(
      roomMemberSessionState(working, snapshot([thread("thread-0", { status: "running" })])).status,
    ).toBe("working");

    const stalled = sessionMember({ threadId: "thread-0", health: "stalled" });
    expect(roomMemberSessionState(stalled, null).status).toBe("stalled");

    const failed = sessionMember({
      threadId: "thread-0",
      health: "crashed",
    });
    expect(roomMemberSessionState(failed, null).threadState).toBeNull();
    expect(
      roomMemberSessionState(
        failed,
        snapshot([thread("thread-0", { status: "failed", lastError: "boom" })]),
      ).status,
    ).toBe("failed");

    const completed = sessionMember({
      threadId: "thread-0",
      threads: [{ projectId: "project-a", threadId: "thread-0" }],
    });
    expect(
      roomMemberSessionState(completed, snapshot([thread("thread-0", { status: "completed" })]))
        .status,
    ).toBe("completed");

    expect(roomMemberSessionState(sessionMember(), null).status).toBe("idle");
  });

  it("lets stalled and crashed health win over a live active thread", () => {
    const live = snapshot([thread("thread-0", { status: "running", activeRunId: "run-1" })]);
    expect(roomMemberSessionState(sessionMember({ health: "stalled" }), live).status).toBe(
      "stalled",
    );
    expect(roomMemberSessionState(sessionMember({ health: "crashed" }), live).status).toBe(
      "failed",
    );
  });

  it("counts attention and failed bot members only", () => {
    const human: RoomMember = {
      ...sessionMember({ memberId: "human:room" }),
      kind: "human",
    } as RoomMember;
    expect(
      roomAttentionMemberCount(
        [
          human,
          sessionMember({ memberId: "rmi:a", health: "waiting" }),
          sessionMember({ memberId: "rmi:b", health: "crashed" }),
          sessionMember({ memberId: "rmi:c", health: "idle" }),
        ],
        null,
      ),
    ).toBe(2);
  });
});

describe("room member thread state", () => {
  it("reads activity and counts from the live thread, then the archived one", () => {
    const live = snapshot([thread("thread-0", { status: "running", itemCount: 4 })]);
    expect(roomMemberThreadState(live, member(0))).toMatchObject({
      active: true,
      status: "running",
      itemCount: 4,
    });
    const archivedOnly = snapshot([], [thread("thread-0", { itemCount: 9 })]);
    expect(roomMemberThreadState(archivedOnly, member(0))?.itemCount).toBe(9);
    expect(roomMemberThreadState(archivedOnly, member(1))).toBeNull();
    expect(roomMemberThreadState(null, member(0))).toBeNull();
  });

  it("treats an attached run as active even while the shell status reads idle", () => {
    const busy = snapshot([thread("thread-0", { activeRunId: "run-1", status: "completed" })]);
    expect(roomMemberThreadState(busy, member(0))?.active).toBe(true);
    const attention = snapshot([thread("thread-0", { hasActionableProposedPlan: true })]);
    expect(roomMemberThreadState(attention, member(0))?.needsAttention).toBe(true);
  });
});

const members = fc
  .integer({ min: 1, max: 4 })
  .map((count) => Array.from({ length: count }, (_, index) => member(index)));

interface ThreadState {
  readonly status: ThreadShell["status"];
  readonly needsAttention: boolean;
  readonly itemCount: number;
  readonly visibleItemCount: number;
  readonly activeRunId: string | null;
}

const threadStates: fc.Arbitrary<ThreadState> = fc
  .tuple(
    fc.constantFrom<ThreadShell["status"]>(
      "idle",
      "queued",
      "starting",
      "running",
      "waiting",
      "completed",
      "failed",
    ),
    fc.boolean(),
    fc.nat({ max: 40 }),
    fc.nat({ max: 40 }),
    fc.boolean(),
  )
  .map(([status, attention, itemCount, visibleItemCount, activeRun]) => ({
    status,
    needsAttention: attention,
    itemCount,
    visibleItemCount,
    activeRunId: activeRun ? "run-1" : null,
  }));

const snapshotOf = (roomMembers: ReadonlyArray<RoomMember>, states: ReadonlyArray<ThreadState>) =>
  snapshot(
    roomMembers.map((entry, index) => {
      const state = states[index] ?? states[0]!;
      return thread(entry.threadId, {
        status: state.status,
        activeRunId: state.activeRunId,
        itemCount: state.itemCount,
        visibleItemCount: state.visibleItemCount,
        hasActionableProposedPlan: state.needsAttention,
      });
    }),
  );

describe("room timeline signature", () => {
  it("∀ member order: the signature ignores the order members arrive in", () => {
    fc.assert(
      fc.property(
        members,
        fc.array(threadStates, { minLength: 4, maxLength: 4 }),
        (order, states) => {
          const first = snapshotOf(order, states);
          expect(roomTimelineSignature(first, [...order].reverse())).toBe(
            roomTimelineSignature(first, order),
          );
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ tracked field: changing one member's activity or count changes the signature", () => {
    fc.assert(
      fc.property(
        members,
        fc.array(threadStates, { minLength: 4, maxLength: 4 }),
        (order, states) => {
          const before = roomTimelineSignature(snapshotOf(order, states), order);
          const changed = [...states];
          changed[0] = {
            ...changed[0]!,
            itemCount: changed[0]!.itemCount + 1,
          };
          expect(roomTimelineSignature(snapshotOf(order, changed), order)).not.toBe(before);
          const renamed = [...states];
          renamed[0] = {
            ...renamed[0]!,
            status: renamed[0]!.status === "running" ? "idle" : "running",
          };
          expect(roomTimelineSignature(snapshotOf(order, renamed), order)).not.toBe(before);
          const attention = [...states];
          attention[0] = { ...attention[0]!, needsAttention: !attention[0]!.needsAttention };
          expect(roomTimelineSignature(snapshotOf(order, attention), order)).not.toBe(before);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ member: a thread archived or live reads the same, so archiving cannot fake a change", () => {
    fc.assert(
      fc.property(
        members,
        fc.array(threadStates, { minLength: 4, maxLength: 4 }),
        (order, states) => {
          const live = snapshotOf(order, states);
          const archived = snapshot([], live.threads);
          expect(roomTimelineSignature(archived, order)).toBe(roomTimelineSignature(live, order));
          // 缺席的成员线程在签名里标记出来，而不是静默当作 0 条消息。
          expect(roomTimelineSignature(snapshot([]), order)).toContain(":missing");
        },
      ),
      { numRuns: 250 },
    );
  });

  it("tracks route state epoch, paused, stopReason and handoffCount in the signature", () => {
    const base = { epoch: 1, paused: false, stopReason: null, handoffCount: 0 } as const;
    const signature = roomTimelineSignature(snapshot([]), [], base);
    expect(roomTimelineSignature(snapshot([]), [], { ...base })).toBe(signature);
    expect(roomTimelineSignature(snapshot([]), [], { ...base, epoch: 2 })).not.toBe(signature);
    expect(roomTimelineSignature(snapshot([]), [], { ...base, paused: true })).not.toBe(signature);
    expect(roomTimelineSignature(snapshot([]), [], { ...base, stopReason: "user" })).not.toBe(
      signature,
    );
    expect(roomTimelineSignature(snapshot([]), [], { ...base, handoffCount: 1 })).not.toBe(
      signature,
    );
    expect(roomTimelineSignature({ ...snapshot([]), state: base }, [])).toBe(signature);
  });

  it("∀ route state: changing any tracked field moves the signature", () => {
    const routeState = fc.record({
      epoch: fc.nat({ max: 100 }),
      paused: fc.boolean(),
      stopReason: fc.constantFrom(
        null as null | "user" | "handoff_limit",
        "user" as const,
        "handoff_limit" as const,
      ),
      handoffCount: fc.nat({ max: 50 }),
    });
    const nextStopReason = (value: "user" | "handoff_limit" | null) =>
      value === null ? "user" : value === "user" ? "handoff_limit" : null;
    fc.assert(
      fc.property(routeState, (state) => {
        const base = roomTimelineSignature(snapshot([]), [], state);
        expect(roomTimelineSignature(snapshot([]), [], { ...state })).toBe(base);
        expect(
          roomTimelineSignature(snapshot([]), [], { ...state, epoch: state.epoch + 1 }),
        ).not.toBe(base);
        expect(
          roomTimelineSignature(snapshot([]), [], { ...state, paused: !state.paused }),
        ).not.toBe(base);
        expect(
          roomTimelineSignature(snapshot([]), [], {
            ...state,
            stopReason: nextStopReason(state.stopReason),
          }),
        ).not.toBe(base);
        expect(
          roomTimelineSignature(snapshot([]), [], {
            ...state,
            handoffCount: state.handoffCount + 1,
          }),
        ).not.toBe(base);
      }),
      { numRuns: 250 },
    );
  });

  it("∀ snapshot: an unchanged snapshot never asks for a refresh", () => {
    fc.assert(
      fc.property(
        members,
        fc.array(threadStates, { minLength: 4, maxLength: 4 }),
        (order, states) => {
          const first = roomTimelineSignature(snapshotOf(order, states), order);
          expect(shouldRefreshRoomTimeline(null, first)).toBe(true);
          expect(shouldRefreshRoomTimeline(first, first)).toBe(false);
          expect(shouldRefreshRoomTimeline(first, `${first}!`)).toBe(true);
        },
      ),
      { numRuns: 250 },
    );
  });
});

type MessageItem = Extract<RoomTimelineItem, { type: "message" }>;
type TransientItem = Exclude<RoomTimelineItem, { type: "message" }>;

const messageItem = (
  eventSequence: number,
  id: string,
  options: {
    readonly order?: number;
    readonly text?: string;
    readonly utteranceNumber?: number;
  } = {},
): MessageItem =>
  ({
    type: "message",
    order: options.order ?? eventSequence,
    eventSequence,
    messageId: id,
    threadId: "thread-0",
    role: "assistant",
    author: { kind: "human", name: "host" },
    text: options.text ?? `message ${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...(options.utteranceNumber === undefined ? {} : { utteranceNumber: options.utteranceNumber }),
  }) as unknown as MessageItem;

const compareMessageItems = (left: MessageItem, right: MessageItem): number =>
  left.order - right.order ||
  left.eventSequence - right.eventSequence ||
  (left.utteranceNumber ?? Number.MAX_SAFE_INTEGER) -
    (right.utteranceNumber ?? Number.MAX_SAFE_INTEGER) ||
  left.messageId.localeCompare(right.messageId);

// 服务端给瞬态条目的合成 order：maxMessageOrder + 1 …；这里刻意用很大的值，证明它不被当游标。
const noticeItem = (order: number, kind: "stopped" | "handoff_limit"): TransientItem =>
  ({
    type: "notice",
    order,
    kind,
    handoffCount: 0,
    text: kind,
  }) as unknown as TransientItem;

const proposalItem = (order: number, id: string): TransientItem =>
  ({
    type: "proposal",
    order,
    delivery: {
      deliveryId: id,
      sequence: order,
      sourceKey: "source",
      sourceMessageId: `message-${id}`,
      targetMemberId: "member-0",
      kind: "tell",
      text: `proposal ${id}`,
      author: { kind: "human", name: "host" },
      runtimeModeCeiling: null,
      status: "proposal",
      epoch: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  }) as unknown as TransientItem;

const identityOf = (item: RoomTimelineItem): string =>
  item.type === "message" || item.type === "post"
    ? item.messageId
    : item.type === "proposal"
      ? item.delivery.deliveryId
      : `notice:${item.kind}`;

const isTransient = (item: RoomTimelineItem): boolean => item.type !== "message";

const anyMessage: fc.Arbitrary<MessageItem> = fc
  .tuple(
    fc.nat({ max: 12 }),
    fc.integer({ min: 0, max: 6 }),
    fc.option(fc.nat({ max: 20 }), { nil: undefined }),
  )
  .map(([sequence, id, utteranceNumber]) =>
    messageItem(
      sequence,
      `message-${id}`,
      utteranceNumber === undefined ? {} : { utteranceNumber },
    ),
  );

/** 任意旧时间线：持久化消息可能夹着上一轮的瞬态残留。 */
const anyExistingItem: fc.Arbitrary<RoomTimelineItem> = fc.oneof(
  anyMessage as fc.Arbitrary<RoomTimelineItem>,
  fc
    .tuple(fc.nat({ max: 40 }), fc.constantFrom("stopped" as const, "handoff_limit" as const))
    .map(([order, kind]) => noticeItem(order, kind)),
  fc
    .tuple(fc.nat({ max: 40 }), fc.integer({ min: 0, max: 6 }))
    .map(([order, id]) => proposalItem(order, `delivery-${id}`)),
);

/** 当前时刻的活跃尾部：至多一条暂停通知 + 若干待确认提议，顺序由服务端决定。 */
const activeTail: fc.Arbitrary<ReadonlyArray<TransientItem>> = fc
  .tuple(
    fc.option(fc.constantFrom("stopped" as const, "handoff_limit" as const), { nil: undefined }),
    fc.uniqueArray(fc.integer({ min: 0, max: 3 }), { maxLength: 2 }),
    fc.nat({ max: 40 }),
  )
  .map(([kind, proposalIds, baseOrder]) => [
    ...(kind === undefined ? [] : [noticeItem(baseOrder + 1, kind)]),
    ...proposalIds.map((id, index) => proposalItem(baseOrder + 2 + index, `delivery-${id}`)),
  ]);

const incrementWindow = fc.record({
  messages: fc.array(anyMessage, { maxLength: 8 }),
  tail: activeTail,
});

describe("room timeline cursor", () => {
  it("∀ window: the cursor is the newest message sequence, never a synthetic tail order", () => {
    fc.assert(
      fc.property(
        fc.array(anyExistingItem, { maxLength: 10 }),
        fc.array(activeTail, { maxLength: 1 }),
        (items, tails) => {
          // 尾部合成 order 一律高于所有消息，读 order 会得到错误游标。
          const window = [...items, ...(tails[0] ?? [])];
          const sequences = items.flatMap((item) =>
            item.type === "message" ? [item.eventSequence] : [],
          );
          // 旧残留与本轮尾部的合成 order 都进不了游标：只有消息的 eventSequence 算数。
          expect(roomTimelineAfterSequence(window)).toBe(
            sequences.length === 0 ? undefined : Math.max(...sequences),
          );
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ merge: the merged window's cursor only tracks its messages", () => {
    fc.assert(
      fc.property(
        fc.array(anyExistingItem, { maxLength: 8 }),
        incrementWindow,
        (existing, increment) => {
          const merged = mergeRoomTimelineIncrement(
            existing,
            [...increment.messages, ...increment.tail],
            1_000,
          );
          const messages = merged.filter((item) => item.type === "message");
          expect(roomTimelineAfterSequence(merged)).toBe(
            messages.length === 0
              ? undefined
              : Math.max(...messages.map((item) => item.eventSequence)),
          );
        },
      ),
      { numRuns: 250 },
    );
  });

  it("reads only messages even when a message's order disagrees with its sequence", () => {
    expect(
      roomTimelineAfterSequence([
        messageItem(3, "message-1", { order: 9 }),
        messageItem(7, "message-2", { order: 2 }),
        noticeItem(100, "stopped"),
      ]),
    ).toBe(7);
    expect(roomTimelineAfterSequence([noticeItem(5, "stopped")])).toBeUndefined();
    expect(roomTimelineAfterSequence([])).toBeUndefined();
  });
});

describe("room timeline increment merge", () => {
  const window = (increment: {
    messages: ReadonlyArray<MessageItem>;
    tail: ReadonlyArray<TransientItem>;
  }) => [...increment.messages, ...increment.tail];

  it("∀ window: messages stay unique, sorted by the server order, and the increment wins", () => {
    fc.assert(
      fc.property(
        fc.array(anyExistingItem, { maxLength: 8 }),
        incrementWindow,
        (existing, increment) => {
          const merged = mergeRoomTimelineIncrement(existing, window(increment), 1_000);
          const messages = merged.filter((item) => item.type === "message");
          expect(new Set(messages.map((item) => item.messageId)).size).toBe(messages.length);
          for (let index = 1; index < messages.length; index += 1) {
            const previous = messages[index - 1]!;
            const current = messages[index]!;
            expect(compareMessageItems(previous, current)).toBeLessThanOrEqual(0);
          }
          // 同一 messageId 的新副本覆盖旧文本，而不是锁死第一份；重复 id 以最后一次为准。
          const byId = new Map(messages.map((item) => [item.messageId, item]));
          const expected = new Map(increment.messages.map((item) => [item.messageId, item]));
          for (const [messageId, item] of expected) {
            expect(byId.get(messageId)).toEqual(item);
          }
          // 旧消息仍在（上限允许时），丢失的只有旧瞬态残留。
          for (const item of existing) {
            if (item.type === "message") expect(byId.has(item.messageId)).toBe(true);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ window: the active tail ends the window, after every message and with larger orders", () => {
    fc.assert(
      fc.property(
        fc.array(anyExistingItem, { maxLength: 8 }),
        incrementWindow,
        (existing, increment) => {
          const merged = mergeRoomTimelineIncrement(existing, window(increment), 1_000);
          const lastMessage = merged.findLastIndex((item) => item.type === "message");
          const tail = merged.filter(isTransient);
          expect(merged.slice(lastMessage + 1)).toEqual(tail);
          const maxMessageOrder = merged
            .flatMap((item) => (item.type === "message" ? [item.order] : []))
            .reduce((max, order) => Math.max(max, order), 0);
          const expected = increment.tail.filter(
            (item, index) =>
              increment.tail.findIndex((other) => identityOf(other) === identityOf(item)) === index,
          );
          expect(tail.map(identityOf)).toEqual(expected.map(identityOf));
          tail.forEach((item, index) => {
            expect(item.order).toBe(maxMessageOrder + index + 1);
            expect(item.order).toBeGreaterThan(maxMessageOrder);
          });
          // 相对顺序与内容都来自 increment，而不是上一轮残留的 order。
          expect(tail).toEqual(
            expected.map((item, index) => ({ ...item, order: maxMessageOrder + index + 1 })),
          );
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ window: replaying the same increment is idempotent, edited messages included", () => {
    fc.assert(
      fc.property(
        fc.array(anyExistingItem, { maxLength: 8 }),
        incrementWindow,
        (existing, increment) => {
          const items = window(increment);
          const once = mergeRoomTimelineIncrement(existing, items, 100);
          expect(mergeRoomTimelineIncrement(once, items, 100)).toEqual(once);
          // 同一 messageId 的更新重放后仍是新文本。
          const finalCopies = new Map(increment.messages.map((item) => [item.messageId, item]));
          for (const item of once) {
            if (item.type !== "message") continue;
            const latest = finalCopies.get(item.messageId);
            if (latest !== undefined) expect(item.text).toBe(latest.text);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ window: a resumed room loses its notice and an accepted proposal disappears", () => {
    fc.assert(
      fc.property(
        fc.array(anyMessage, { maxLength: 6 }),
        fc.array(anyMessage, { maxLength: 4 }),
        (held, fresh) => {
          const paused = mergeRoomTimelineIncrement(
            held,
            [...fresh, noticeItem(99, "stopped"), proposalItem(100, "delivery-1")],
            1_000,
          );
          expect(paused.filter(isTransient).map(identityOf)).toEqual([
            "notice:stopped",
            "delivery-1",
          ]);
          // 下一次响应：已 Resume 且提议已处理，活跃尾部为空 ⇒ 两个瞬态条目都消失。
          const resumed = mergeRoomTimelineIncrement(paused, fresh, 1_000);
          expect(resumed.filter(isTransient)).toEqual([]);
          // 只有消息留下来，且重复合并不再复活它们。
          expect(mergeRoomTimelineIncrement(resumed, [], 1_000)).toEqual(resumed);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ window: an empty increment keeps messages and drops the old transient tail", () => {
    fc.assert(
      fc.property(fc.array(anyExistingItem, { maxLength: 10 }), (existing) => {
        const merged = mergeRoomTimelineIncrement(existing, [], 1_000);
        expect(merged.every((item) => item.type === "message")).toBe(true);
        expect(new Set(merged.map(identityOf))).toEqual(
          new Set(existing.filter((item) => item.type === "message").map(identityOf)),
        );
        expect(mergeRoomTimelineIncrement(merged, [], 1_000)).toEqual(merged);
      }),
      { numRuns: 250 },
    );
  });

  it("∀ limit: trimming only drops older messages and never the active tail", () => {
    fc.assert(
      fc.property(
        fc.array(anyMessage, { maxLength: 10 }),
        fc.array(anyMessage, { maxLength: 6 }),
        activeTail,
        fc.nat({ max: 12 }),
        (held, fresh, tail, limit) => {
          const merged = mergeRoomTimelineIncrement(held, [...fresh, ...tail], limit);
          const messages = merged.filter((item) => item.type === "message");
          const keptTail = merged.filter(isTransient);
          // 活跃尾部无论 limit 多小都完整保留，并且仍排在消息之后。
          expect(keptTail.map(identityOf)).toEqual(
            tail
              .filter(
                (item, index) =>
                  tail.findIndex((other) => identityOf(other) === identityOf(item)) === index,
              )
              .map(identityOf),
          );
          const history = new Map(
            held.filter((item) => item.type === "message").map((item) => [item.messageId, item]),
          );
          for (const item of fresh) history.set(item.messageId, item);
          const ordered = [...history.values()].sort(compareMessageItems);
          if (limit >= keptTail.length) {
            expect(messages).toEqual(
              ordered.slice(Math.max(0, ordered.length - (limit - keptTail.length))),
            );
            expect(messages.length).toBe(Math.min(ordered.length, limit - keptTail.length));
          } else {
            // limit 小于尾部本身：只保留尾部，仍不截丢。
            expect(messages).toEqual([]);
          }
          if (messages.length > 0) {
            expect(messages.at(-1)!.order).toBeLessThan(
              keptTail[0]?.order ?? Number.POSITIVE_INFINITY,
            );
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("places a tail on an empty room at the server's first synthetic order", () => {
    const tailOnly = mergeRoomTimelineIncrement(
      [],
      [noticeItem(7, "stopped"), proposalItem(9, "delivery-1")],
    );
    expect(tailOnly.map((item) => [identityOf(item), item.order])).toEqual([
      ["notice:stopped", 1],
      ["delivery-1", 2],
    ]);
  });

  it("keeps every expired-ask notice as history across cursor pages", () => {
    const expired = (order: number): RoomTimelineItem => ({
      type: "notice",
      order,
      kind: "ask_expired",
      handoffCount: 0,
      text: "expired",
    });
    const window = mergeRoomTimelineIncrement(
      [],
      [messageItem(1, "message-1"), expired(2), messageItem(3, "message-3"), expired(4)],
    );
    // 下一页只带游标之后的新消息；早先的过期通知不在页里，也不能被当成瞬态丢掉。
    const next = mergeRoomTimelineIncrement(window, [messageItem(5, "message-5")]);
    expect(next.map((item) => [item.type, item.order])).toEqual([
      ["message", 1],
      ["notice", 2],
      ["message", 3],
      ["notice", 4],
      ["message", 5],
    ]);
  });

  it("keeps the newest messages when the limit has no room for older ones", () => {
    const merged = mergeRoomTimelineIncrement(
      [messageItem(1, "message-1"), messageItem(2, "message-2")],
      [messageItem(3, "message-3"), noticeItem(5, "stopped")],
      2,
    );
    // limit 2 与活跃尾部 1 条：只留最新 1 条消息 + 尾部。
    expect(merged.map(identityOf)).toEqual(["message-3", "notice:stopped"]);
  });

  it("∀ same-sequence human utterances: utteranceNumber order beats random messageId order", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 600 }), { minLength: 2, maxLength: 8 }),
        fc.array(fc.stringMatching(/^[a-f0-9]{4}$/u), { minLength: 1, maxLength: 8 }),
        (utterances, suffixes) => {
          const items = utterances.map((utteranceNumber, index) =>
            messageItem(9, `message-${suffixes[index % suffixes.length]}-${index}`, {
              utteranceNumber,
            }),
          );
          const merged = mergeRoomTimelineIncrement([], items, 1_000);
          const messages = merged.filter((item): item is MessageItem => item.type === "message");
          expect(messages.map((item) => item.utteranceNumber)).toEqual(
            [...utterances].sort((left, right) => left - right),
          );
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ cursor overlap: replaying boundary messages is idempotent and stays sorted", () => {
    const overlapCase = fc
      .tuple(
        fc.array(fc.integer({ min: 0, max: 40 }), { minLength: 1, maxLength: 8 }),
        fc.array(fc.integer({ min: 41, max: 80 }), { maxLength: 4 }),
        fc.nat({ max: 7 }),
        fc.boolean(),
      )
      .map(([existingNumbers, freshNumbers, overlapCount, reverseIds]) => {
        const existing = existingNumbers.map((utteranceNumber, index) =>
          messageItem(
            5,
            `existing-${reverseIds ? String(99 - index).padStart(2, "0") : String(index).padStart(2, "0")}`,
            { utteranceNumber },
          ),
        );
        const overlap = existing.slice(
          0,
          Math.min(existing.length, overlapCount % (existing.length + 1)),
        );
        const fresh = freshNumbers.map((utteranceNumber, index) =>
          messageItem(5, `fresh-${String(index).padStart(2, "0")}`, { utteranceNumber }),
        );
        return { existing, increment: [...overlap, ...fresh] };
      });
    fc.assert(
      fc.property(overlapCase, ({ existing, increment }) => {
        const once = mergeRoomTimelineIncrement(existing, increment, 1_000);
        const twice = mergeRoomTimelineIncrement(once, increment, 1_000);
        expect(twice).toEqual(once);
        const messages = once.filter((item): item is MessageItem => item.type === "message");
        expect(new Set(messages.map((item) => item.messageId)).size).toBe(messages.length);
        for (let index = 1; index < messages.length; index += 1) {
          expect(compareMessageItems(messages[index - 1]!, messages[index]!)).toBeLessThanOrEqual(
            0,
          );
        }
        for (const item of existing) {
          expect(messages.some((candidate) => candidate.messageId === item.messageId)).toBe(true);
        }
        const incrementById = new Map(increment.map((item) => [item.messageId, item]));
        for (const message of messages) {
          const latest = incrementById.get(message.messageId);
          if (latest !== undefined) expect(message).toEqual(latest);
        }
      }),
      { numRuns: 250 },
    );
  });
});

describe("bot summons and multi-folder members", () => {
  const bots = [
    { name: "Red" },
    { name: "Red-Team" },
    { name: "审查员" },
    { name: "src" },
    { name: "scope" },
  ];

  it("summons only when the message opens with a known bot's name", () => {
    expect(leadingBotSummon("@red fix the build", bots)?.name).toBe("Red");
    expect(leadingBotSummon("  @Red-Team look", bots)?.name).toBe("Red-Team");
    expect(leadingBotSummon("@审查员", bots)?.name).toBe("审查员");
    expect(leadingBotSummon("@red, fix the build", bots)?.name).toBe("Red");
    expect(leadingBotSummon("@审查员，看一下", bots)?.name).toBe("审查员");
    expect(leadingBotSummon("@审查员，check PR 123", bots)?.name).toBe("审查员");
    expect(leadingBotSummon("@审查员：PR #42", bots)?.name).toBe("审查员");
    expect(leadingBotSummon("@Red,fix", bots)?.name).toBe("Red");
    expect(leadingBotSummon("@Red:look", bots)?.name).toBe("Red");
    expect(leadingBotSummon("@red.", bots)?.name).toBe("Red");
    expect(leadingBotSummon("@red.ts explain", bots)).toBeNull();
    expect(leadingBotSummon("@redder hi", bots)).toBeNull();
    expect(leadingBotSummon("ask @red later", bots)).toBeNull();
    expect(leadingBotSummon("user@red.com", bots)).toBeNull();
    expect(leadingBotSummon("@src/index.ts explain", bots)).toBeNull();
    expect(leadingBotSummon("@scope/pkg explain", bots)).toBeNull();
  });

  it("knows a bot's own thread in any of its folders, where summoning is refused", () => {
    const bot = {
      ...member(0),
      kind: "bot",
      threads: [
        { projectId: "project-a", threadId: "thread-0" },
        { projectId: "project-b", threadId: "thread-9" },
      ],
    } as unknown as RoomMember;
    const human = { ...member(1), kind: "human" } as unknown as RoomMember;
    const rooms = [{ members: [human, bot] }];
    expect(isBotMemberThread(rooms, bot.threadId)).toBe(true);
    expect(isBotMemberThread(rooms, "thread-9" as RoomMember["threadId"])).toBe(true);
    expect(isBotMemberThread(rooms, human.threadId)).toBe(false);
    expect(isBotMemberThread([], bot.threadId)).toBe(false);
  });

  it("moves the signature when any of a member's folder threads changes", () => {
    const multi = {
      ...member(0),
      threads: [
        { projectId: "project-a", threadId: "thread-0" },
        { projectId: "project-b", threadId: "thread-9" },
      ],
    } as unknown as RoomMember;
    const before = roomTimelineSignature(
      snapshot([thread("thread-0"), thread("thread-9", { itemCount: 1 })]),
      [multi],
    );
    const after = roomTimelineSignature(
      snapshot([thread("thread-0"), thread("thread-9", { itemCount: 2 })]),
      [multi],
    );
    expect(after).not.toBe(before);
  });
});

describe("archived room partition", () => {
  const summary = (id: string, archivedAt: string | null) => ({ id, room: { archivedAt } });

  it("keeps open rooms in server order and lists the most recently archived first", () => {
    const { active, archived } = partitionArchivedRooms([
      summary("a", null),
      summary("b", "2026-01-01T00:00:00.000Z"),
      summary("c", null),
      summary("d", "2026-03-01T00:00:00.000Z"),
      summary("e", "2026-02-01T00:00:00.000Z"),
    ]);
    expect(active.map((entry) => entry.id)).toEqual(["a", "c"]);
    expect(archived.map((entry) => entry.id)).toEqual(["d", "e", "b"]);
  });
});

describe("phase 2 folder and orchestration helpers", () => {
  const home = "project:home" as never;
  const api = "project:api" as never;
  const gone = "project:gone" as never;
  const mounted = (projectId: never, access: "read-only" | "read-write") => ({
    projectId,
    access,
    mountedAt: "2026-01-01T00:00:00.000Z",
    sortOrder: 0,
  });

  it("normalizes explicit mountedFolders and hides the compat chat id", () => {
    expect(
      roomMountedFolders({
        projectId: home,
        folders: [home, api],
        mountedFolders: [mounted(home, "read-only"), mounted(api, "read-write")],
        isZeroFolder: false,
      }),
    ).toEqual([
      { projectId: home, access: "read-only" },
      { projectId: api, access: "read-write" },
    ]);
    expect(
      roomMountedFolders({
        projectId: home,
        folders: [home],
        mountedFolders: [mounted(home, "read-write"), mounted("__chat__" as never, "read-write")],
        isZeroFolder: false,
      }),
    ).toEqual([{ projectId: home, access: "read-write" }]);
    expect(
      roomMountedFolders({
        projectId: "__chat__" as never,
        folders: [],
        mountedFolders: [],
        isZeroFolder: true,
      }),
    ).toEqual([]);
    expect(roomMountedFolders({ projectId: home, folders: [gone, home] })).toEqual([
      { projectId: home, access: "read-write" },
      { projectId: gone, access: "read-write" },
    ]);
  });

  it("reads orchestration with router fallback and group_engine policy", () => {
    expect(roomOrchestration({ replyPolicy: "mentions", handoffLimit: 8 })).toEqual({
      mode: "router",
      replyPolicy: "mentions",
      handoffLimit: 8,
    });
    const group = {
      mode: "group_engine" as const,
      engineMode: "moderated" as const,
      moderatorInstanceId: "rmi:mod" as never,
      maxTurnsPerRound: 5,
    };
    expect(roomOrchestration({ orchestration: group, replyPolicy: "all", handoffLimit: 8 })).toBe(
      group,
    );
  });

  it("keeps only active instance members", () => {
    const base = {
      roomId: "room-1",
      threadId: "thread-1",
      name: "red",
      kind: "bot" as const,
      botId: null,
      threads: [],
      joinedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(
      roomInstanceMembers([
        { ...base, botId: "tpl:a", instanceId: "rmi:a", status: "active" } as never,
        { ...base, memberId: "bot:human", kind: "human" } as never,
        { ...base, botId: "tpl:b", instanceId: "rmi:b", status: "removed" } as never,
      ]).map((member) => member.instanceId),
    ).toEqual(["rmi:a"]);
  });

  it("filters compat chat ids", () => {
    expect(isPendingRoomThreadId("pending:rmi:1")).toBe(true);
    expect(isPendingRoomThreadId("thread:1")).toBe(false);
  });
});

describe("room thread openability and mention notices", () => {
  it("keeps synthetic host threads closed and real threads open", () => {
    const room = { hostThreadId: "room-host:room-1" as never, hasHostThread: false };
    expect(roomThreadOpenable("room-host:room-1", room)).toBe(false);
    expect(roomThreadOpenable("pending:rmi:red", room)).toBe(false);
    expect(roomThreadOpenable("thread:real", { hostThreadId: "thread:real" as never })).toBe(true);
    expect(
      roomThreadOpenable("thread:real", {
        hostThreadId: "thread:real" as never,
        hasHostThread: true,
      }),
    ).toBe(true);
  });

  it("recognizes reserved @everyone tokens", () => {
    expect(textMentionsEveryone("@everyone hello")).toBe(true);
    expect(textMentionsEveryone("@Everyone， hello")).toBe(true);
    expect(textMentionsEveryone("`@everyone`")).toBe(false);
    expect(textMentionsEveryone("@everyone.com")).toBe(false);
    expect(textMentionsEveryone("mail a@everyone.com")).toBe(false);
    expect(textMentionsEveryone("> @everyone")).toBe(false);
    expect(textMentionsEveryone("~~~\n@everyone\n~~~")).toBe(false);
    expect(textMentionsEveryone("`` @everyone ``")).toBe(false);
    expect(textMentionsEveryone("> quoted\n@everyone")).toBe(true);
    expect(
      roomNoticeContextKey({
        roomId: "room:1" as never,
        routingMode: "router",
        replyPolicy: "mentions",
        botMemberCount: 2,
      }),
    ).toBe("room:1:router:mentions:2");
  });

  it("keeps a notice through same-context sends, clears on A→B→A, and drops late old-context sends", () => {
    let state = initialRoomEmptyMentionNoticeState("A");
    const sent = state;
    state = showRoomEmptyMentionNotice(state, {
      wokeNobody: true,
      sentContextKey: sent.contextKey,
      sentGeneration: sent.generation,
    });
    expect(roomEmptyMentionNoticeVisible(state, "A")).toBe(true);
    state = clearRoomEmptyMentionNotice(state);
    expect(roomEmptyMentionNoticeVisible(state, "A")).toBe(false);
    state = showRoomEmptyMentionNotice(state, {
      wokeNobody: true,
      sentContextKey: sent.contextKey,
      sentGeneration: sent.generation,
    });
    state = syncRoomEmptyMentionNoticeContext(state, "B");
    expect(state.noticeKey).toBeNull();
    expect(roomEmptyMentionNoticeVisible(state, "B")).toBe(false);
    state = syncRoomEmptyMentionNoticeContext(state, "A");
    expect(state.generation).toBe(2);
    expect(roomEmptyMentionNoticeVisible(state, "A")).toBe(false);
    const late = showRoomEmptyMentionNotice(state, {
      wokeNobody: true,
      sentContextKey: sent.contextKey,
      sentGeneration: sent.generation,
    });
    expect(late).toBe(state);
  });

  it("only warns when a router mentions-policy post with bots woke nobody", () => {
    expect(
      roomPostWokeNobody({
        routingMode: "router",
        replyPolicy: "mentions",
        botMemberCount: 2,
        text: "hello",
        recipients: [],
        queued: [],
      }),
    ).toBe(true);
    expect(
      roomPostWokeNobody({
        routingMode: "router",
        replyPolicy: "mentions",
        botMemberCount: 2,
        text: "@everyone hello",
        recipients: [],
        queued: [],
      }),
    ).toBe(false);
    expect(
      roomPostWokeNobody({
        routingMode: "router",
        replyPolicy: "mentions",
        botMemberCount: 0,
        text: "hello",
        recipients: [],
        queued: [],
      }),
    ).toBe(false);
    expect(
      roomPostWokeNobody({
        routingMode: "group_engine",
        replyPolicy: "mentions",
        botMemberCount: 2,
        text: "hello",
        recipients: [],
        queued: [],
      }),
    ).toBe(false);
  });
});

describe("roomModelFailureKind", () => {
  it("reads structured model failure codes and legacy messages", () => {
    expect(roomModelFailureKind({ code: "provider_disabled" })).toBe("provider_disabled");
    expect(roomModelFailureKind({ code: "invalid_model_options" })).toBe("invalid_model_options");
    expect(roomModelFailureKind({ message: DEFAULT_MODEL_ROOM_ERROR })).toBe(
      "default_model_missing",
    );
    expect(roomModelFailureKind({ code: "forbidden", message: "nope" })).toBeNull();
    expect(roomModelFailureKind(null)).toBeNull();
  });
});

it("finds the threads whose permission mode limits a room's bots", () => {
  const summary = (
    hostThreadId: string,
    room: { readonly archivedAt?: string; readonly projectBinding?: "project" | "legacy" } = {},
  ) => ({
    room: {
      hostThreadId: ThreadId.make(hostThreadId),
      archivedAt: room.archivedAt ?? null,
      projectBinding: room.projectBinding ?? ("project" as const),
    },
  });
  const rooms = [
    summary("thread-host"),
    summary("thread-archived", { archivedAt: "2026-01-01T00:00:00.000Z" }),
    summary("thread-legacy", { projectBinding: "legacy" }),
  ];
  expect(threadLimitsRoomBots(rooms, "thread-host")).toBe(true);
  expect(threadLimitsRoomBots(rooms, "thread-archived")).toBe(false);
  expect(threadLimitsRoomBots(rooms, "thread-legacy")).toBe(false);
  expect(threadLimitsRoomBots(rooms, "thread-other")).toBe(false);
});
