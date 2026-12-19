/**
 * 职责：Nitro 端上下文面板纯逻辑出口，复用 client-runtime 的摘要解析与过滤，并保留扁平工作分组契约。
 * 边界：只做再导出与账本分组适配，不复制摘要解析、出处解析或成员过滤规则。
 * 核心不变量：摘要与指针规则只在 client-runtime 一处维护；分组按成员顺序且仅含当前成员的未完成项。
 */
import { roomMountedFolders } from "@n9tools/client-runtime/state/rooms";
import {
  type OrchestrationProjectShell,
  type ProjectId,
  type Room,
  type RoomFolderAccessMode,
  type RoomMember,
  type RoomWorkItem,
  type RoomWorkLedger,
} from "@n9tools/contracts";
import { groupWorkLedger as groupRuntimeWorkLedger } from "@n9tools/client-runtime/state/room-context";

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
