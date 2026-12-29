// 职责：客户端房间读模型与命令，以及三端共用的零轮询签名、afterSequence 增量时间线合并。
// 边界：只通过 WebSocket RPC 契约访问环境；不复制服务端路由逻辑，也不在本地推进移交计数或纪元。
// 不变量：每个房间的读模型按 roomId 分键；任何写成功后都刷新该房间的摘要与时间线，避免显示过期的待投或暂停状态。
import {
  isSyntheticRoomHostThreadId,
  roomFolderIds,
  roomHasRealHostThread,
  WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type ProjectId,
  type Room,
  type RoomFolderAccessMode,
  type RoomId,
  type RoomMember,
  type RoomMemberInstanceId,
  type RoomOrchestrationPolicy,
  type RoomReplyPolicy,
  type RoomRouteStateSummary,
  type RoomTimelineItem,
  roomProjectBinding,
} from "@n9tools/contracts";
import { stripRoomMentionMarkdown } from "@n9tools/shared/roomMentions";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { refreshEnvironmentShell } from "./shell.ts";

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
  const memberNotes = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:rooms:member-notes",
    tag: WS_METHODS.roomsListMemberNotes,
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

  const refreshMemberNotes = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    roomId: RoomId,
    instanceId: RoomMemberInstanceId,
  ) => {
    registry.refresh(memberNotes({ environmentId, input: { roomId, instanceId } }));
  };

  return {
    bots,
    list,
    get,
    timeline,
    memberNotes,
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
    bindProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:bind-project",
      tag: WS_METHODS.roomsBindProject,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: (target, registry) =>
        Effect.sync(() => refreshEnvironmentShell(registry, target.environmentId)),
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    addFolder: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:add-folder",
      tag: WS_METHODS.roomsAddFolder,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    removeFolder: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:remove-folder",
      tag: WS_METHODS.roomsRemoveFolder,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    summon: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:summon",
      tag: WS_METHODS.roomsSummon,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: (target, registry, result) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, result.room.room.id)),
    }),
    updateMemberHeartbeat: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:update-member-heartbeat",
      tag: WS_METHODS.roomsUpdateMemberHeartbeat,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    runHeartbeatNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:run-heartbeat-now",
      tag: WS_METHODS.roomsRunHeartbeatNow,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    /** @deprecated Kept temporarily for backward compatibility with older clients. */
    wakeMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:wake-member",
      tag: WS_METHODS.roomsWakeMember,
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
    archive: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:archive",
      tag: WS_METHODS.roomsArchive,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    unarchive: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:unarchive",
      tag: WS_METHODS.roomsUnarchive,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    // A deleted room has nothing left to read, so only the list refreshes.
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:delete",
      tag: WS_METHODS.roomsDelete,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() =>
          registry.refresh(list({ environmentId: target.environmentId, input: {} })),
        ),
    }),
    acceptPending: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:accept-pending",
      tag: WS_METHODS.roomsAcceptPending,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    setFolderAccess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:set-folder-access",
      tag: WS_METHODS.roomsSetFolderAccess,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    updateOrchestration: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:update-orchestration",
      tag: WS_METHODS.roomsUpdateOrchestration,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    addBotMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:add-bot-member",
      tag: WS_METHODS.roomsAddBotMember,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    instantiateMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:instantiate-member",
      tag: WS_METHODS.roomsInstantiateMember,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    updateMemberInstance: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:update-member-instance",
      tag: WS_METHODS.roomsUpdateMemberInstance,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    previewMemberUpgrade: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:preview-member-upgrade",
      tag: WS_METHODS.roomsPreviewMemberUpgrade,
    }),
    upgradeMemberInstance: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:upgrade-member-instance",
      tag: WS_METHODS.roomsUpgradeMemberInstance,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    removeMemberInstance: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:remove-member-instance",
      tag: WS_METHODS.roomsRemoveMemberInstance,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    addMemberNote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:add-member-note",
      tag: WS_METHODS.roomsAddMemberNote,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() =>
          refreshMemberNotes(
            registry,
            target.environmentId,
            target.input.roomId,
            target.input.instanceId,
          ),
        ),
    }),
    updateMemberNote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:update-member-note",
      tag: WS_METHODS.roomsUpdateMemberNote,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() =>
          refreshMemberNotes(
            registry,
            target.environmentId,
            target.input.roomId,
            target.input.instanceId,
          ),
        ),
    }),
    removeMemberNote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:remove-member-note",
      tag: WS_METHODS.roomsRemoveMemberNote,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() =>
          refreshMemberNotes(
            registry,
            target.environmentId,
            target.input.roomId,
            target.input.instanceId,
          ),
        ),
    }),
  };
}

export type RoomModelFailureKind =
  | "default_model_missing"
  | "provider_disabled"
  | "provider_unavailable"
  | "model_unavailable"
  | "invalid_model_options";

export const DEFAULT_MODEL_ROOM_ERROR =
  "Choose a default model in Settings before creating a room in this folder.";

const ROOM_MODEL_FAILURE_KINDS: ReadonlySet<string> = new Set<RoomModelFailureKind>([
  "default_model_missing",
  "provider_disabled",
  "provider_unavailable",
  "model_unavailable",
  "invalid_model_options",
]);

/** The structured model failure carried by a room RPC error, falling back to the legacy message. */
export function roomModelFailureKind(error: unknown): RoomModelFailureKind | null {
  if (typeof error !== "object" || error === null) return null;
  const code =
    "code" in error && typeof (error as { readonly code?: unknown }).code === "string"
      ? (error as { readonly code: string }).code
      : null;
  if (code !== null && ROOM_MODEL_FAILURE_KINDS.has(code)) {
    return code as RoomModelFailureKind;
  }
  if (
    "message" in error &&
    typeof (error as { readonly message?: unknown }).message === "string" &&
    (error as { readonly message: string }).message.trim() === DEFAULT_MODEL_ROOM_ERROR
  ) {
    return "default_model_missing";
  }
  return null;
}

/** Room folders with explicit read-only / read-write access, tolerating older servers. */
export interface RoomMountedFolderRow {
  readonly projectId: ProjectId;
  readonly access: RoomFolderAccessMode;
}

export function roomMountedFolders(
  room: Pick<Room, "projectId" | "folders" | "mountedFolders" | "isZeroFolder">,
): ReadonlyArray<RoomMountedFolderRow> {
  if (room.mountedFolders !== undefined) {
    return room.mountedFolders
      .filter(({ projectId }) => projectId !== "__chat__")
      .map(({ projectId, access }) => ({ projectId, access }));
  }
  if (room.isZeroFolder === true) return [];
  const legacy = room.folders.length > 0 ? roomFolderIds(room) : [room.projectId];
  return legacy
    .filter((projectId) => projectId !== "__chat__")
    .map((projectId) => ({ projectId, access: "read-write" as const }));
}

/** Thread ids the server reserves for member threads it has not created yet. */
export function isPendingRoomThreadId(threadId: string | null | undefined): boolean {
  return typeof threadId === "string" && threadId.startsWith("pending:");
}

/** Whether a message's thread can be opened: real, not pending and not a synthetic room host id. */
export function roomThreadOpenable(
  threadId: string | null | undefined,
  room: {
    readonly hostThreadId?: string | null | undefined;
    readonly hasHostThread?: boolean | null | undefined;
  },
  openable?: boolean | undefined,
): boolean {
  if (openable === false || typeof threadId !== "string" || threadId.length === 0) return false;
  if (isPendingRoomThreadId(threadId) || isSyntheticRoomHostThreadId(threadId)) return false;
  if (threadId === room.hostThreadId && !roomHasRealHostThread(room)) return false;
  return true;
}

const ROOM_MENTION_TRAILING = /[.,;:!?)\]}>'"，。；：！？）】》、”’…—～]/u;

/** Mirrors the server's reserved `@everyone` token rules for composer notices. */
export function textMentionsEveryone(text: string): boolean {
  const lower = stripRoomMentionMarkdown(text).toLowerCase();
  for (let index = 0; index < lower.length; index += 1) {
    if (lower[index] !== "@") continue;
    if (index > 0 && /[A-Za-z0-9._+-]/u.test(lower[index - 1]!)) continue;
    const rest = lower.slice(index + 1);
    if (!rest.startsWith("everyone")) continue;
    let cursor = index + 1 + "everyone".length;
    if (cursor >= lower.length) return true;
    const nextChar = lower[cursor]!;
    if (nextChar === "@" || /\s/u.test(nextChar)) return true;
    if (!ROOM_MENTION_TRAILING.test(nextChar)) continue;
    while (cursor < lower.length && ROOM_MENTION_TRAILING.test(lower[cursor]!)) cursor += 1;
    if (cursor >= lower.length) return true;
    const after = lower[cursor]!;
    if (after === "@" || /\s/u.test(after)) return true;
  }
  return false;
}

/** Whether a mentions-policy router post woke no bot member and deserves a notice. */
export function roomPostWokeNobody(input: {
  readonly routingMode: "router" | "group_engine";
  readonly replyPolicy: RoomReplyPolicy;
  readonly botMemberCount: number;
  readonly text: string;
  readonly recipients: ReadonlyArray<unknown>;
  readonly queued: ReadonlyArray<unknown>;
}): boolean {
  return (
    input.routingMode === "router" &&
    input.replyPolicy === "mentions" &&
    input.botMemberCount > 0 &&
    input.recipients.length === 0 &&
    input.queued.length === 0 &&
    !textMentionsEveryone(input.text)
  );
}

/** Policy context for the empty-recipient notice; room refreshes and resume generations do not change it. */
export function roomNoticeContextKey(input: {
  readonly roomId: RoomId;
  readonly routingMode: "router" | "group_engine";
  readonly replyPolicy: RoomReplyPolicy;
  readonly botMemberCount: number;
}): string {
  return `${input.roomId}:${input.routingMode}:${input.replyPolicy}:${input.botMemberCount}`;
}

/** Tracks the policy context a late post response belongs to. */
export interface RoomEmptyMentionNoticeState {
  readonly contextKey: string;
  readonly generation: number;
  readonly noticeKey: string | null;
}

export function initialRoomEmptyMentionNoticeState(
  contextKey: string,
): RoomEmptyMentionNoticeState {
  return { contextKey, generation: 0, noticeKey: null };
}

export function syncRoomEmptyMentionNoticeContext(
  state: RoomEmptyMentionNoticeState,
  contextKey: string,
): RoomEmptyMentionNoticeState {
  if (state.contextKey === contextKey) return state;
  return { contextKey, generation: state.generation + 1, noticeKey: null };
}

export function clearRoomEmptyMentionNotice(
  state: RoomEmptyMentionNoticeState,
): RoomEmptyMentionNoticeState {
  return state.noticeKey === null ? state : { ...state, noticeKey: null };
}

export function showRoomEmptyMentionNotice(
  state: RoomEmptyMentionNoticeState,
  input: {
    readonly wokeNobody: boolean;
    readonly sentContextKey: string;
    readonly sentGeneration: number;
  },
): RoomEmptyMentionNoticeState {
  if (
    !input.wokeNobody ||
    state.contextKey !== input.sentContextKey ||
    state.generation !== input.sentGeneration
  ) {
    return state;
  }
  return { ...state, noticeKey: state.contextKey };
}

export function roomEmptyMentionNoticeVisible(
  state: RoomEmptyMentionNoticeState,
  contextKey: string,
): boolean {
  return state.contextKey === contextKey && state.noticeKey === contextKey;
}

/** Current room orchestration policy, defaulting to router semantics for older servers. */
export function roomOrchestration(
  room: Pick<Room, "orchestration" | "replyPolicy" | "handoffLimit">,
): RoomOrchestrationPolicy {
  return (
    room.orchestration ?? {
      mode: "router",
      replyPolicy: room.replyPolicy,
      handoffLimit: room.handoffLimit,
    }
  );
}

/** Active bot members with instance metadata, excluding tombstones. */
export type RoomInstanceMember = RoomMember & {
  readonly instanceId: RoomMemberInstanceId;
};

export function roomInstanceMembers(
  members: ReadonlyArray<RoomMember>,
): ReadonlyArray<RoomInstanceMember> {
  return members.filter(
    (member): member is RoomInstanceMember =>
      member.kind === "bot" && member.instanceId !== undefined && member.status !== "removed",
  );
}

/**
 * The room list split for display: open rooms keep the server's order, archived rooms follow
 * with the most recently archived first.
 */
export function partitionArchivedRooms<
  Summary extends { readonly room: { readonly archivedAt: string | null } },
>(
  rooms: ReadonlyArray<Summary>,
): { readonly active: ReadonlyArray<Summary>; readonly archived: ReadonlyArray<Summary> } {
  const active: Summary[] = [];
  const archived: Summary[] = [];
  for (const summary of rooms) {
    if (summary.room.archivedAt === null) active.push(summary);
    else archived.push(summary);
  }
  // ISO timestamps sort as strings; the stable sort keeps server order for ties.
  archived.sort((left, right) =>
    (right.room.archivedAt ?? "").localeCompare(left.room.archivedAt ?? ""),
  );
  return { active, archived };
}

/**
 * Non-path trailing punctuation (e.g. `,`, `，`, `:`, `：`) ends a mention outright;
 * `.` checks the following character like server `isValidMentionTail` so `@leo.ts` stays a filename.
 */
function endsRoomMention(rest: string): boolean {
  const first = rest[0];
  if (first === undefined || !ROOM_MENTION_TRAILING.test(first)) return false;
  if (first !== ".") return true;
  let cursor = 0;
  while (cursor < rest.length && ROOM_MENTION_TRAILING.test(rest[cursor]!)) cursor += 1;
  return cursor === rest.length || !/[A-Za-z0-9_/\\+-]/u.test(rest[cursor]!);
}

/**
 * The bots a composer message summons: the text must open with `@Name` of a known bot (case- and
 * Unicode-normalization-insensitive, longest name wins). Returns null for ordinary messages, so a
 * thread only talks to bots when the person clearly addressed one.
 */
export function leadingBotSummon<Bot extends { readonly name: string }>(
  text: string,
  bots: ReadonlyArray<Bot>,
): Bot | null {
  const trimmed = text.trimStart().normalize("NFC");
  if (!trimmed.startsWith("@")) return null;
  const rest = trimmed.slice(1).toLowerCase();
  let best: Bot | null = null;
  for (const bot of bots) {
    const name = bot.name.normalize("NFC").toLowerCase();
    if (!rest.startsWith(name)) continue;
    const next = rest.charAt(name.length);
    if (next !== "" && !/\s/u.test(next) && !endsRoomMention(rest.slice(name.length))) continue;
    if (best === null || name.length > best.name.length) best = bot;
  }
  return best;
}

/** Every thread a member owns: its current thread plus one per folder it has worked in. */
export function roomMemberThreadIds(
  member: Pick<RoomMember, "threadId"> & { readonly threads?: RoomMember["threads"] },
): ReadonlyArray<RoomMember["threadId"]> {
  const ids = [member.threadId];
  for (const thread of member.threads ?? []) {
    if (!ids.includes(thread.threadId)) ids.push(thread.threadId);
  }
  return ids;
}

/**
 * Whether the thread belongs to a bot member of any room. The server refuses summons from such a
 * thread, so a message there that opens with a bot's name is an ordinary turn for that bot.
 */
export function isBotMemberThread(
  rooms: ReadonlyArray<{ readonly members: ReadonlyArray<RoomMember> }>,
  threadId: RoomMember["threadId"],
): boolean {
  return rooms.some((summary) =>
    summary.members.some(
      (member) => member.kind === "bot" && roomMemberThreadIds(member).includes(threadId),
    ),
  );
}

/** Whether the thread's permission mode caps the bots of a room it hosts. */
export function threadLimitsRoomBots(
  rooms: ReadonlyArray<{
    readonly room: Pick<Room, "hostThreadId" | "archivedAt" | "projectBinding">;
  }>,
  threadId: string,
): boolean {
  return rooms.some(
    ({ room }) =>
      room.hostThreadId === threadId &&
      room.archivedAt === null &&
      roomProjectBinding(room) === "project",
  );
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
  /** A runtime approval request is waiting for a person. */
  readonly pendingApproval: boolean;
  /** The thread's latest provider error, when one was recorded. */
  readonly lastError: string | null;
}

const LIVE_ROOM_THREAD_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

export type RoomTimelineSignatureState = Pick<
  RoomRouteStateSummary,
  "epoch" | "paused" | "stopReason" | "handoffCount"
>;

type RoomSnapshot = Pick<OrchestrationV2ShellSnapshot, "threads" | "archivedThreads"> & {
  readonly state?: RoomTimelineSignatureState | null;
};
type RoomMemberRef = Pick<RoomMember, "memberId" | "threadId"> & {
  readonly threads?: RoomMember["threads"];
};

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
    pendingApproval: thread.pendingRuntimeRequest != null,
    lastError: thread.lastError ?? null,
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
 * The thread a member session opens, or null when the member has not started work yet
 * (`pending:*` synthetic ids and members without a current thread).
 */
export function roomMemberSessionThreadId(
  member: Pick<RoomMember, "threadId"> & { readonly threads?: RoomMember["threads"] },
): RoomMember["threadId"] | null {
  if (!isPendingRoomThreadId(member.threadId)) return member.threadId;
  for (const thread of member.threads ?? []) {
    if (!isPendingRoomThreadId(thread.threadId)) return thread.threadId;
  }
  return null;
}

/** The member navigation status shown beside a room member entry. */
export type RoomMemberWorkStatus =
  | "not_started"
  | "needs_attention"
  | "working"
  | "stalled"
  | "failed"
  | "completed"
  | "idle";

export interface RoomMemberSessionState {
  readonly status: RoomMemberWorkStatus;
  readonly threadId: RoomMember["threadId"] | null;
  readonly threadState: RoomMemberThreadState | null;
  readonly lastActivityAt: string | null;
  readonly nextHeartbeatAt: string | null;
  /** Pending runtime approvals on the member session thread. */
  readonly pendingApprovalCount: number;
}

/** Derives a member's session state from the shell snapshot, falling back to server health. */
export function roomMemberSessionState(
  member: RoomMember,
  snapshot: RoomSnapshot | null | undefined,
): RoomMemberSessionState {
  const threadId = roomMemberSessionThreadId(member);
  const threadState =
    threadId === null ? null : roomMemberThreadState(snapshot, { ...member, threadId });
  const health = member.health;
  const status: RoomMemberWorkStatus =
    health === "stalled"
      ? "stalled"
      : health === "crashed"
        ? "failed"
        : threadState?.needsAttention === true || health === "waiting"
          ? "needs_attention"
          : threadState?.active === true || health === "working"
            ? "working"
            : threadState?.status === "failed"
              ? "failed"
              : threadState?.status === "completed"
                ? "completed"
                : threadId === null
                  ? "not_started"
                  : "idle";
  return {
    status,
    threadId,
    threadState,
    lastActivityAt: member.lastActivityAt ?? null,
    nextHeartbeatAt: member.nextHeartbeatAt ?? null,
    pendingApprovalCount: threadState?.pendingApproval === true ? 1 : 0,
  };
}

/** The number of active bot members whose session needs a person. */
export function roomAttentionMemberCount(
  members: ReadonlyArray<RoomMember>,
  snapshot: RoomSnapshot | null | undefined,
): number {
  let count = 0;
  for (const member of roomInstanceMembers(members)) {
    const state = roomMemberSessionState(member, snapshot);
    if (state.status === "needs_attention" || state.status === "failed") count += 1;
  }
  return count;
}

/**
 * The room's refresh signature: the room route state plus every member thread's activity and
 * message counts, sorted by member id so member order cannot change it. Equal work state, equal
 * signature — a poll that reads the same snapshot can then skip the timeline and summary fetches.
 */
export function roomTimelineSignature(
  snapshot: RoomSnapshot | null | undefined,
  members: ReadonlyArray<RoomMemberRef>,
  state: RoomTimelineSignatureState | null | undefined = snapshot?.state,
): string {
  // One map for every member: a room may have many members and the snapshot many threads, and
  // this runs on each poll.
  const threads = new Map<string, OrchestrationV2ShellSnapshot["threads"][number]>();
  for (const thread of snapshot?.archivedThreads ?? []) threads.set(thread.id, thread);
  for (const thread of snapshot?.threads ?? []) threads.set(thread.id, thread);
  const stateSignature =
    state == null
      ? ""
      : [
          state.epoch,
          state.paused ? "paused" : "active",
          state.stopReason ?? "",
          state.handoffCount,
        ].join(":");
  // A member working in several folders owns several threads; activity in any of them counts.
  const memberSignature = members
    .flatMap((member) =>
      roomMemberThreadIds(member).map((threadId) => ({ memberId: member.memberId, threadId })),
    )
    .map((member) => {
      const thread = threads.get(member.threadId);
      const threadState = thread === undefined ? null : memberThreadState(thread, member);
      if (threadState === null) return `${member.memberId}:${member.threadId}:missing`;
      return [
        threadState.memberId,
        threadState.threadId,
        threadState.active ? "live" : "idle",
        threadState.status,
        threadState.activeRunId ?? "",
        threadState.itemCount,
        threadState.visibleItemCount,
        threadState.needsAttention ? "attention" : "",
      ].join(":");
    })
    .sort()
    .join("|");
  return `${stateSignature}|${memberSignature}`;
}

/** Refresh on the first read and whenever the signature moved; an unchanged poll is a no-op. */
export function shouldRefreshRoomTimeline(previous: string | null, next: string): boolean {
  return previous === null || previous !== next;
}

/**
 * One key per timeline item. The stop notices are a single transient row each; an expired ask is a
 * durable notice at its own event sequence, so a room can hold many of them.
 */
export function roomTimelineItemIdentity(item: RoomTimelineItem): string {
  if (item.type === "message" || item.type === "post") return item.messageId;
  if (item.type === "proposal") return item.delivery.deliveryId;
  return item.kind === "ask_expired" ? `notice:ask_expired:${item.order}` : `notice:${item.kind}`;
}

type RoomTimelineMessage = Extract<RoomTimelineItem, { type: "message" }>;
type RoomTimelinePost = Extract<RoomTimelineItem, { type: "post" }>;
type RoomTimelineDurable =
  | RoomTimelineMessage
  | RoomTimelinePost
  | Extract<RoomTimelineItem, { type: "notice" }>;
type RoomTimelineTransient = Exclude<RoomTimelineItem, { type: "message" | "post" }>;

const isDurable = (item: RoomTimelineItem): item is RoomTimelineDurable =>
  item.type === "message" ||
  item.type === "post" ||
  (item.type === "notice" && item.kind === "ask_expired");

/**
 * The `afterSequence` cursor: the newest persisted message's `eventSequence`, or undefined when the
 * window holds only transient items. The server gives a paused notice and each waiting proposal a
 * synthetic `order` past the newest message (`maxMessageOrder + 1 …`), so reading `order` here would
 * skip messages that land between the real cursor and those made-up numbers.
 */
export function roomTimelineAfterSequence(
  items: ReadonlyArray<RoomTimelineItem>,
): number | undefined {
  let latest: number | undefined;
  for (const item of items) {
    if (item.type !== "message" && item.type !== "post") continue;
    if (latest === undefined || item.eventSequence > latest) latest = item.eventSequence;
  }
  return latest;
}

const durableSequence = (item: RoomTimelineDurable): number =>
  item.type === "notice" ? item.order : item.eventSequence;
const durableUtterance = (item: RoomTimelineDurable): number =>
  item.type === "message"
    ? (item.utteranceNumber ?? Number.MAX_SAFE_INTEGER)
    : Number.MAX_SAFE_INTEGER;

/** Server order: `order`, messages before notices, sequence, utterance number, then the id tiebreak. */
const compareDurable = (left: RoomTimelineDurable, right: RoomTimelineDurable): number =>
  left.order - right.order ||
  left.type.localeCompare(right.type) ||
  durableSequence(left) - durableSequence(right) ||
  durableUtterance(left) - durableUtterance(right) ||
  roomTimelineItemIdentity(left).localeCompare(roomTimelineItemIdentity(right));

/** Re-ordering the active tail never invents fields: each item keeps everything but its order. */
const placeTransient = (item: RoomTimelineTransient, order: number): RoomTimelineItem =>
  item.type === "notice"
    ? { type: "notice", order, kind: item.kind, handoffCount: item.handoffCount, text: item.text }
    : { type: "proposal", order, delivery: item.delivery };

/**
 * Messages are the durable history: upserted by `messageId` (the window wins, so an edit lands),
 * sorted, and trimmed from the old end. The paused notice and waiting proposals are transient: the
 * held ones are dropped and the window's re-ordered past the newest message. Replaying a window is
 * idempotent, and the active tail is never trimmed — a limit below its size returns it alone.
 */
export function mergeRoomTimelineIncrement(
  existing: ReadonlyArray<RoomTimelineItem>,
  increment: ReadonlyArray<RoomTimelineItem>,
  limit = 300,
): ReadonlyArray<RoomTimelineItem> {
  const history = new Map<string, RoomTimelineDurable>();
  for (const item of existing) {
    if (isDurable(item)) history.set(roomTimelineItemIdentity(item), item);
  }
  for (const item of increment) {
    if (isDurable(item)) history.set(roomTimelineItemIdentity(item), item);
  }
  const messages = [...history.values()].sort(compareDurable);

  const tail: RoomTimelineTransient[] = [];
  const seenTransient = new Set<string>();
  for (const item of increment) {
    if (isDurable(item)) continue;
    const identity = roomTimelineItemIdentity(item);
    if (seenTransient.has(identity)) continue;
    seenTransient.add(identity);
    tail.push(item);
  }
  // Same start as the server's `maxOrder`, so a tail on an empty room begins at order 1.
  const maxMessageOrder = messages.reduce((max, item) => Math.max(max, item.order), 0);
  const placedTail = tail.map((item, index) => placeTransient(item, maxMessageOrder + index + 1));

  const cap = Math.max(0, Math.floor(limit));
  const keepMessages = Math.max(0, cap - placedTail.length);
  return [...messages.slice(Math.max(0, messages.length - keepMessages)), ...placedTail];
}
