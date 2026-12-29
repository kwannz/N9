import type {
  RoomMember,
  RoomMemberId,
  RoomSummary,
  RoomWorkLedger,
  ThreadId,
} from "@n9tools/contracts";

const SUMMARY_CHARS = 200;

const memberThreadIds = (member: RoomMember) => [
  member.threadId,
  ...member.threads.map((thread) => thread.threadId),
];

/** The caller's room by id, else by unique case-insensitive name, among rooms the thread is in. */
export function findCallerRoom(
  rooms: ReadonlyArray<RoomSummary>,
  threadId: ThreadId,
  ref: string,
):
  | { readonly kind: "found"; readonly room: RoomSummary; readonly self: RoomMember }
  | { readonly kind: "not_found" | "conflict" } {
  const joined = rooms.flatMap((room) => {
    const self = room.members.find((member) => memberThreadIds(member).includes(threadId));
    return self === undefined ? [] : [{ room, self }];
  });
  const byId = joined.find((entry) => entry.room.room.id === ref);
  if (byId !== undefined) return { kind: "found", ...byId };
  const wanted = ref.trim().toLowerCase();
  const byName = joined.filter((entry) => entry.room.room.name.toLowerCase() === wanted);
  if (byName.length > 1) return { kind: "conflict" };
  const [match] = byName;
  return match === undefined ? { kind: "not_found" } : { kind: "found", ...match };
}

const clip = (text: string) =>
  text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS - 1)}…` : text;

export function roomMembersView(
  summary: RoomSummary,
  ledger: RoomWorkLedger,
  selfId: RoomMemberId,
) {
  const nameOf = new Map(summary.members.map((member) => [member.memberId, member.name]));
  return {
    roomId: summary.room.id,
    roomName: summary.room.name,
    paused: summary.state.paused,
    archived: summary.room.archivedAt !== null,
    members: summary.members.map((member) => {
      const work = ledger.items
        .filter((item) => item.memberId === member.memberId)
        .map((item) => ({
          kind: item.kind,
          with: nameOf.get(item.counterpartMemberId) ?? item.counterpartMemberId,
          summary: clip(item.summary),
          since: item.createdAt,
        }));
      return {
        name: member.name,
        role: member.kind === "human" ? ("host" as const) : ("bot" as const),
        you: member.memberId === selfId,
        folder:
          summary.room.isZeroFolder === true || (summary.room.projectId as string) === "__chat__"
            ? null
            : (member.threads.find((thread) => thread.threadId === member.threadId)?.projectId ??
              summary.room.projectId),
        ...(member.health === undefined ? {} : { health: member.health }),
        ...(member.lastActivityAt == null ? {} : { lastActivityAt: member.lastActivityAt }),
        work,
      };
    }),
  };
}
