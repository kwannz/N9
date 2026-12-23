/**
 * 职责：Nitro 端上下文面板纯逻辑出口，复用 client-runtime 的摘要解析与过滤，并保留扁平工作分组契约。
 * 边界：只做再导出与账本分组适配，不复制摘要解析、出处解析或成员过滤规则。
 * 核心不变量：摘要与指针规则只在 client-runtime 一处维护；分组按成员顺序且仅含当前成员的未完成项。
 */
import { roomMountedFolders, roomThreadOpenable } from "@n9tools/client-runtime/state/rooms";
import {
  type OrchestrationProjectShell,
  type ProjectId,
  type Room,
  type RoomFolderAccessMode,
  type RoomMember,
  type RoomMemberThread,
  type RoomWorkItem,
  type RoomWorkLedger,
} from "@n9tools/contracts";
import {
  groupWorkLedger as groupRuntimeWorkLedger,
  type SummaryTarget,
} from "@n9tools/client-runtime/state/room-context";

export {
  filterSummaryUnits,
  parseRoomSummary,
  resolveSummaryTarget,
  summaryUnitTarget,
  type ParsedRoomSummary,
  type SummarySection,
  type SummaryTarget,
  type SummaryUnit,
} from "@n9tools/client-runtime/state/room-context";

type RoomThreadContext = {
  readonly hostThreadId?: string | null | undefined;
  readonly hasHostThread?: boolean | null | undefined;
};

/** Whether a thread entry points at a real openable thread. */
export function roomThreadOpenableFor(
  threadId: string | null | undefined,
  room: RoomThreadContext,
  openable?: boolean | undefined,
): boolean {
  return roomThreadOpenable(threadId, room, openable);
}

/** Member threads whose thread id can be opened from a room chip. */
export function openableMemberThreads(
  member: Pick<RoomMember, "threads">,
  room: RoomThreadContext,
): ReadonlyArray<RoomMemberThread> {
  return member.threads.filter((thread) => roomThreadOpenable(thread.threadId, room));
}

/** The member's current thread if openable, else their first openable folder thread. */
export function primaryMemberThreadId(
  member: Pick<RoomMember, "threadId" | "threads">,
  room: RoomThreadContext,
): string | null {
  if (roomThreadOpenable(member.threadId, room)) return member.threadId;
  return openableMemberThreads(member, room)[0]?.threadId ?? null;
}

/** Whether a timeline message's author can be opened. */
export function timelineAuthorOpenable(
  item: { readonly threadId: string; readonly openable?: boolean | undefined },
  room: RoomThreadContext,
): boolean {
  return roomThreadOpenable(item.threadId, room, item.openable);
}

/** Whether a summary source target can be opened. */
export function summaryTargetOpenable(
  target: SummaryTarget | null,
  room: RoomThreadContext,
): boolean {
  return target !== null && roomThreadOpenable(target.threadId, room);
}

export interface WorkLedgerGroup {
  readonly memberId: string;
  readonly name: string;
  readonly items: ReadonlyArray<RoomWorkItem>;
}

export function groupWorkLedger(
  ledger: RoomWorkLedger,
  members: ReadonlyArray<Pick<RoomMember, "memberId" | "name">>,
): ReadonlyArray<WorkLedgerGroup> {
  return groupRuntimeWorkLedger(ledger, members).map((group) => ({
    memberId: group.memberId,
    name: group.name,
    items: [...group.owe, ...group.waiting, ...group.handoffs],
  }));
}

export interface RoomFolderRow {
  readonly projectId: ProjectId;
  /** Null when the project is gone from this environment's shell. */
  readonly title: string | null;
  readonly access: RoomFolderAccessMode;
}

type ProjectRef = Pick<OrchestrationProjectShell, "id" | "title">;

/** The room's mounted folders with access modes. */
export function roomFolderRows(
  room: Pick<Room, "projectId" | "folders" | "mountedFolders" | "isZeroFolder">,
  projects: ReadonlyArray<ProjectRef>,
): ReadonlyArray<RoomFolderRow> {
  return roomMountedFolders(room).map(({ projectId, access }) => ({
    projectId,
    title: projects.find((project) => project.id === projectId)?.title ?? null,
    access,
  }));
}

/** Projects a room could still add: live, unarchived, and not already one of its folders. */
export function addableRoomFolders<
  Project extends ProjectRef & { readonly archivedAt?: string | null },
>(
  room: Pick<Room, "projectId" | "folders" | "mountedFolders" | "isZeroFolder">,
  projects: ReadonlyArray<Project>,
): ReadonlyArray<Project> {
  const folders = roomMountedFolders(room).map((folder) => folder.projectId);
  return projects.filter(
    (project) => !folders.includes(project.id) && (project.archivedAt ?? null) === null,
  );
}

/** The folder a member's current thread works in. */
export function memberCurrentFolder(
  member: Pick<RoomMember, "threadId" | "threads">,
  room: Pick<Room, "projectId" | "folders" | "mountedFolders" | "isZeroFolder">,
): ProjectId {
  return (
    member.threads.find((thread) => thread.threadId === member.threadId)?.projectId ??
    roomMountedFolders(room)[0]?.projectId ??
    room.projectId
  );
}
