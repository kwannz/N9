// 职责：房间上下文面板纯逻辑的 Web 出口，直接复用 client-runtime 的解析与统计实现。
// 边界：只做再导出与面板本地校验，不复制任何摘要解析或上下文块统计逻辑。
// 不变量：摘要结构、出处指针与上下文块统计的解析规则只在 client-runtime 一处维护。
import { roomMountedFolders } from "@n9tools/client-runtime/state/rooms";
import type {
  ProjectId,
  Room,
  RoomFolderAccessMode,
  RoomMember,
  RoomMemberRotation,
} from "@n9tools/contracts";

export {
  BOT_NOTE_MAX_CHARS,
  filterSummaryUnits,
  groupWorkLedger,
  handoffSummaryBody,
  noteAddRejection,
  parseOmittedSummaryPointers,
  parseRoomSummary,
  resolveSummaryTarget,
  roomContextBlockMetrics,
  summaryUnitTarget,
  type HandoffSummaryBody,
  type NoteAddRejection,
  type ParsedRoomSummary,
  type RoomContextBlockMetrics,
  type RoomContextBlockState,
  type SummarySection,
  type SummaryTarget,
  type SummaryUnit,
  type WorkLedgerGroup,
} from "@n9tools/client-runtime/state/room-context";

export function filterMemberRotations(
  rotations: ReadonlyArray<RoomMemberRotation>,
  members: ReadonlyArray<Pick<RoomMember, "memberId">>,
): ReadonlyArray<RoomMemberRotation> {
  const memberIds = new Set(members.map((member) => member.memberId));
  return rotations.filter((rotation) => memberIds.has(rotation.memberId));
}

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

export type RoomPinTextRejection = "empty" | "too_long";

export function roomPinTextRejection(
  text: string,
  maxTextBytes: number,
): RoomPinTextRejection | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "empty";
  return utf8ByteLength(trimmed) > maxTextBytes ? "too_long" : null;
}

interface FolderProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly archivedAt?: string | null | undefined;
}

export interface RoomFolderRow {
  readonly projectId: ProjectId;
  /** Null when the project is gone from this environment. */
  readonly title: string | null;
  readonly access: RoomFolderAccessMode;
}

/** The room's mounted folders with their access modes, titled from the shell snapshot. */
export function roomFolderRows(
  room: Pick<Room, "projectId" | "folders" | "mountedFolders" | "isZeroFolder">,
  projects: ReadonlyArray<FolderProject>,
): ReadonlyArray<RoomFolderRow> {
  const titles = new Map(projects.map((project) => [project.id, project.title]));
  return roomMountedFolders(room).map(({ projectId, access }) => ({
    projectId,
    title: titles.get(projectId) ?? null,
    access,
  }));
}

/** Projects a person can still add to the room: live, not archived, not already a folder. */
export function addableRoomFolders<Project extends FolderProject>(
  room: Pick<Room, "projectId" | "folders" | "mountedFolders" | "isZeroFolder">,
  projects: ReadonlyArray<Project>,
): ReadonlyArray<Project> {
  const folders = new Set(roomMountedFolders(room).map((folder) => folder.projectId));
  return projects.filter(
    (project) => !folders.has(project.id) && (project.archivedAt ?? null) === null,
  );
}

/** The folder a member's current thread works in; members from older servers work at home. */
export function roomMemberCurrentFolder(
  member: Pick<RoomMember, "threadId" | "threads">,
  room: Pick<Room, "projectId" | "folders" | "mountedFolders" | "isZeroFolder">,
): ProjectId {
  return (
    member.threads.find((thread) => thread.threadId === member.threadId)?.projectId ??
    roomMountedFolders(room)[0]?.projectId ??
    room.projectId
  );
}
