// 职责：客户端房间读模型与命令，以及三端共用的零轮询签名、afterSequence 增量时间线合并。
// 边界：只通过 WebSocket RPC 契约访问环境；不复制服务端路由逻辑，也不在本地推进移交计数或纪元。
// 不变量：每个房间的读模型按 roomId 分键；任何写成功后都刷新该房间的摘要与时间线，避免显示过期的待投或暂停状态。
import {
  WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type RoomId,
  type RoomMember,
  type RoomTimelineItem,
} from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

/** One environment's rooms, bots and timelines, refreshed after every mutation. */
export function createRoomEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const bots = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:rooms:bots",
    tag: WS_METHODS.roomsListBots,
    staleTimeMs: 30_000,
  });
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:rooms:list",
    tag: WS_METHODS.roomsList,
    staleTimeMs: 5_000,
  });
  const get = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:rooms:get",
    tag: WS_METHODS.roomsGet,
    staleTimeMs: 5_000,
  });
  const timeline = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:rooms:timeline",
    tag: WS_METHODS.roomsTimeline,
    staleTimeMs: 2_000,
  });

  const refreshRoom = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    roomId: RoomId,
  ) => {
    registry.refresh(get({ environmentId, input: { roomId } }));
    registry.refresh(timeline({ environmentId, input: { roomId } }));
    registry.refresh(list({ environmentId, input: {} }));
  };

  const refreshBotList = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    registry.refresh(bots({ environmentId, input: {} }));
  };

  return {
    bots,
    list,
    get,
    timeline,
    refreshRoom,
    createBot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:create-bot",
      tag: WS_METHODS.roomsCreateBot,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshBotList(registry, target.environmentId)),
    }),
    updateBot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:update-bot",
      tag: WS_METHODS.roomsUpdateBot,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshBotList(registry, target.environmentId)),
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:create",
      tag: WS_METHODS.roomsCreate,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: (target, registry, result) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, result.room.id)),
    }),
    addMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:add-member",
      tag: WS_METHODS.roomsAddMember,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    removeMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:remove-member",
      tag: WS_METHODS.roomsRemoveMember,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    postMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:post-message",
      tag: WS_METHODS.roomsPostMessage,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:stop",
      tag: WS_METHODS.roomsStop,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    resume: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:resume",
      tag: WS_METHODS.roomsResume,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    acceptPending: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:accept-pending",
      tag: WS_METHODS.roomsAcceptPending,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
  };
}

/** One member's thread as the shell snapshot shows it; the room row only needs these fields. */
export interface RoomMemberThreadState {
  readonly memberId: string;
  readonly threadId: string;
  readonly status: OrchestrationV2ShellSnapshot["threads"][number]["status"];
  /** A queued, starting, running or waiting turn: the member thread is doing work right now. */
  readonly active: boolean;
  readonly activeRunId: string | null;
  readonly itemCount: number;
  readonly visibleItemCount: number;
  /** A runtime request or an actionable plan: the room row's affordances can change. */
  readonly needsAttention: boolean;
}

const LIVE_ROOM_THREAD_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

type RoomSnapshot = Pick<OrchestrationV2ShellSnapshot, "threads" | "archivedThreads">;
type RoomMemberRef = Pick<RoomMember, "memberId" | "threadId">;

const memberThreadState = (
  thread: OrchestrationV2ShellSnapshot["threads"][number],
  member: RoomMemberRef,
): RoomMemberThreadState => {
  return {
    memberId: member.memberId,
    threadId: member.threadId,
    status: thread.status,
    active: LIVE_ROOM_THREAD_STATUSES.has(thread.status) || thread.activeRunId !== null,
    activeRunId: thread.activeRunId,
    itemCount: thread.itemCount,
    visibleItemCount: thread.visibleItemCount,
    needsAttention: thread.pendingRuntimeRequest !== null || thread.hasActionableProposedPlan,
  };
};

/** The member's thread, live or archived; archived rows still hold the last message count. */
export function roomMemberThreadState(
  snapshot: RoomSnapshot | null | undefined,
  member: RoomMemberRef,
): RoomMemberThreadState | null {
  if (snapshot === null || snapshot === undefined) return null;
  const thread =
    snapshot.threads.find((candidate) => candidate.id === member.threadId) ??
    snapshot.archivedThreads.find((candidate) => candidate.id === member.threadId);
  return thread === undefined ? null : memberThreadState(thread, member);
}

/**
 * The room's refresh signature: every member thread's activity and message counts, sorted by
 * member id so member order cannot change it. Equal work state, equal signature — a poll that
 * reads the same snapshot can then skip the timeline and summary fetches.
 */
export function roomTimelineSignature(
  snapshot: RoomSnapshot | null | undefined,
  members: ReadonlyArray<RoomMemberRef>,
): string {
  // One map for every member: a room may have many members and the snapshot many threads, and
  // this runs on each poll.
  const threads = new Map<string, OrchestrationV2ShellSnapshot["threads"][number]>();
  for (const thread of snapshot?.archivedThreads ?? []) threads.set(thread.id, thread);
  for (const thread of snapshot?.threads ?? []) threads.set(thread.id, thread);
  return members
    .map((member) => {
      const thread = threads.get(member.threadId);
      const state = thread === undefined ? null : memberThreadState(thread, member);
      if (state === null) return `${member.memberId}:${member.threadId}:missing`;
      return [
        state.memberId,
        state.threadId,
        state.active ? "live" : "idle",
        state.status,
        state.activeRunId ?? "",
        state.itemCount,
        state.visibleItemCount,
        state.needsAttention ? "attention" : "",
      ].join(":");
    })
    .sort()
    .join("|");
}

/** Refresh on the first read and whenever the signature moved; an unchanged poll is a no-op. */
export function shouldRefreshRoomTimeline(previous: string | null, next: string): boolean {
  return previous === null || previous !== next;
}

const timelineTypeRank = (item: RoomTimelineItem): number =>
  item.type === "message" ? 0 : item.type === "notice" ? 1 : 2;

const timelineItemIdentity = (item: RoomTimelineItem): string =>
  item.type === "message"
    ? item.messageId
    : item.type === "proposal"
      ? item.delivery.deliveryId
      : `notice:${item.kind}`;

/** Stable order: `order` is the server cursor, identity breaks the ties a window can carry. */
const compareTimelineItems = (left: RoomTimelineItem, right: RoomTimelineItem): number =>
  left.order - right.order ||
  timelineTypeRank(left) - timelineTypeRank(right) ||
  timelineItemIdentity(left).localeCompare(timelineItemIdentity(right));

/** The `afterSequence` value that asks for what follows the newest item held here. */
export function roomTimelineAfterSequence(
  items: ReadonlyArray<RoomTimelineItem>,
): number | undefined {
  let latest: number | undefined;
  for (const item of items) {
    if (latest === undefined || item.order > latest) latest = item.order;
  }
  return latest;
}

/**
 * Merge an `afterSequence` window into the timeline already held: items keep one copy each, the
 * held copy wins so a refetch cannot rewrite a row, and the result stays sorted and cappable.
 * Merging the same window twice adds nothing, which keeps a retried fetch idempotent.
 */
export function mergeRoomTimelineIncrement(
  existing: ReadonlyArray<RoomTimelineItem>,
  increment: ReadonlyArray<RoomTimelineItem>,
  limit = 300,
): ReadonlyArray<RoomTimelineItem> {
  const merged = new Map<string, RoomTimelineItem>();
  for (const item of existing) merged.set(timelineItemIdentity(item), item);
  for (const item of increment) {
    const identity = timelineItemIdentity(item);
    if (!merged.has(identity)) merged.set(identity, item);
  }
  const items = [...merged.values()].sort(compareTimelineItems);
  const cap = Math.max(0, Math.floor(limit));
  return items.length <= cap ? items : items.slice(items.length - cap);
}
