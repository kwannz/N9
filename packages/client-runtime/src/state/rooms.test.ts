// 职责：守护房间零轮询签名与 afterSequence 增量合并这两条三端共用原语的纯函数口径。
// 边界：只构造契约结构体，不发 RPC、不读时钟、不依赖 React。
// 不变量：签名只随成员线程的活跃状态与消息数变化；合并按身份去重、保持有序且幂等。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import type {
  OrchestrationV2ShellSnapshot,
  RoomMember,
  RoomTimelineItem,
} from "@t4tools/contracts";

import {
  mergeRoomTimelineIncrement,
  roomMemberThreadState,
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
    joinedAt: "2026-01-01T00:00:00.000Z",
  }) as unknown as RoomMember;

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
      { numRuns: 200 },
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
      { numRuns: 200 },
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
      { numRuns: 100 },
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
      { numRuns: 100 },
    );
  });
});

const messageItem = (order: number, id: string): RoomTimelineItem =>
  ({
    type: "message",
    order,
    eventSequence: order,
    messageId: id,
    threadId: "thread-0",
    role: "assistant",
    author: { kind: "human", name: "host" },
    text: `message ${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
  }) as unknown as RoomTimelineItem;

const noticeItem = (order: number, kind: "stopped" | "handoff_limit"): RoomTimelineItem =>
  ({
    type: "notice",
    order,
    kind,
    handoffCount: 0,
    text: kind,
  }) as unknown as RoomTimelineItem;

const proposalItem = (order: number, id: string): RoomTimelineItem =>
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
  }) as unknown as RoomTimelineItem;

const anyItem = fc.oneof(
  fc
    .tuple(fc.nat({ max: 12 }), fc.integer({ min: 0, max: 6 }))
    .map(([order, id]) => messageItem(order, `message-${id}`)),
  fc
    .tuple(fc.nat({ max: 12 }), fc.constantFrom("stopped" as const, "handoff_limit" as const))
    .map(([order, kind]) => noticeItem(order, kind)),
  fc
    .tuple(fc.nat({ max: 12 }), fc.integer({ min: 0, max: 6 }))
    .map(([order, id]) => proposalItem(order, `delivery-${id}`)),
);

const identityOf = (item: RoomTimelineItem): string =>
  item.type === "message"
    ? item.messageId
    : item.type === "proposal"
      ? item.delivery.deliveryId
      : `notice:${item.kind}`;

describe("room timeline increment merge", () => {
  it("∀ windows: merged items are unique and ordered by the server cursor", () => {
    fc.assert(
      fc.property(
        fc.array(anyItem, { maxLength: 12 }),
        fc.array(anyItem, { maxLength: 12 }),
        (existing, increment) => {
          const merged = mergeRoomTimelineIncrement(existing, increment, 1_000);
          const identities = merged.map(identityOf);
          expect(new Set(identities).size).toBe(identities.length);
          for (let index = 1; index < merged.length; index += 1) {
            expect(merged[index - 1]!.order).toBeLessThanOrEqual(merged[index]!.order);
          }
          for (const item of existing) expect(identities).toContain(identityOf(item));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("∀ windows: replaying the same increment changes nothing", () => {
    fc.assert(
      fc.property(
        fc.array(anyItem, { maxLength: 12 }),
        fc.array(anyItem, { maxLength: 12 }),
        (existing, increment) => {
          const once = mergeRoomTimelineIncrement(existing, increment, 1_000);
          expect(mergeRoomTimelineIncrement(once, increment, 1_000)).toEqual(once);
          // 乱序重放同一窗口也一样：合并只看身份，不看到达顺序。
          expect(mergeRoomTimelineIncrement(once, [...increment].reverse(), 1_000)).toEqual(once);
          expect(mergeRoomTimelineIncrement(existing, [], 1_000)).toEqual(
            mergeRoomTimelineIncrement(existing, [], 1_000),
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  it("∀ windows: an empty increment keeps the timeline and the cursor is the newest order", () => {
    fc.assert(
      fc.property(fc.array(anyItem, { maxLength: 12 }), (existing) => {
        const merged = mergeRoomTimelineIncrement(existing, [], 1_000);
        expect(new Set(merged.map(identityOf))).toEqual(new Set(existing.map(identityOf)));
        expect(mergeRoomTimelineIncrement(merged, [], 1_000)).toEqual(merged);
        const cursor = roomTimelineAfterSequence(merged);
        expect(cursor).toBe(merged.length === 0 ? undefined : merged.at(-1)!.order);
      }),
      { numRuns: 200 },
    );
  });

  it("keeps the held copy of an item and caps the window at its newest end", () => {
    const held = messageItem(5, "message-1");
    const refetched = { ...messageItem(5, "message-1"), text: "rewritten" } as RoomTimelineItem;
    expect(mergeRoomTimelineIncrement([held], [refetched])).toEqual([held]);
    const capped = mergeRoomTimelineIncrement(
      [messageItem(1, "message-1"), messageItem(2, "message-2")],
      [messageItem(3, "message-3")],
      2,
    );
    expect(capped.map(identityOf)).toEqual(["message-2", "message-3"]);
  });
});
