// 职责：房间群聊气泡、成员状态条与工作过程摘要的纯逻辑：5 分钟同作者合组、日期分隔判定、稳定头像配色、模型简称、成员状态与耗时格式化。
// 边界：纯函数，不依赖 React 或 RPC；供 RoomMessageBubble / RoomActiveRosterStrip / RoomLiveMemberBubbles / RoomRunTraceDisclosure 共用。
import type {
  RoomMember,
  RoomMessageAuthor,
  RoomPendingDelivery,
  RoomTimelineItem,
} from "@n9tools/contracts";
import type { RoomMemberThreadState } from "@n9tools/client-runtime/state/rooms";

const MESSAGE_GROUP_WINDOW_MS = 5 * 60 * 1000;

const AVATAR_TONES = [
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  "bg-teal-500/15 text-teal-700 dark:text-teal-300",
] as const;

export function memberAvatarTone(seed: string): string {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length]!;
}

export function memberAvatarInitial(name: string): string {
  const first = [...name.trim()][0];
  return first === undefined ? "?" : first.toLocaleUpperCase();
}

/** Compact model label for bubble headers, e.g. `anthropic/claude-sonnet-4-5` -> `sonnet-4-5`. */
export function shortModelName(model: string | null | undefined): string | null {
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  if (trimmed.length === 0) return null;
  const tail = trimmed.split("/").at(-1) ?? trimmed;
  return tail.replace(/^claude-/u, "");
}

export function timelineAuthorKey(author: RoomMessageAuthor): string {
  if (author.kind === "human") return `human:${author.name}`;
  if ("instanceId" in author && author.instanceId !== undefined) {
    return `bot:${author.instanceId}`;
  }
  if (author.botId !== undefined) return `bot:${author.botId}`;
  return `bot:${author.name}`;
}

export function localCalendarDayKey(iso: string): string | null {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  const year = parsed.getFullYear();
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  const day = String(parsed.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export interface TimelineRenderRowMeta {
  readonly item: RoomTimelineItem;
  readonly dateSeparatorDayKey: string | null;
  readonly dateSeparatorIso: string | null;
  readonly groupedWithPrevious: boolean;
}

/** Computes centered date boundaries and 5-minute same-author consecutive bubble grouping. */
export function buildTimelineRenderRows(
  items: ReadonlyArray<RoomTimelineItem>,
): ReadonlyArray<TimelineRenderRowMeta> {
  const rows: TimelineRenderRowMeta[] = [];
  let lastDayKey: string | null = null;
  let lastMessageAuthorKey: string | null = null;
  let lastMessageMs: number | null = null;

  for (const item of items) {
    const itemIso = item.type === "message" || item.type === "post" ? item.createdAt : null;
    const dayKey = itemIso === null ? null : localCalendarDayKey(itemIso);
    const dateChanged = dayKey !== null && dayKey !== lastDayKey;
    if (dayKey !== null) lastDayKey = dayKey;

    if (item.type !== "message") {
      lastMessageAuthorKey = null;
      lastMessageMs = null;
      rows.push({
        item,
        dateSeparatorDayKey: dateChanged ? dayKey : null,
        dateSeparatorIso: dateChanged ? itemIso : null,
        groupedWithPrevious: false,
      });
      continue;
    }

    const authorKey = timelineAuthorKey(item.author);
    const messageMs = Date.parse(item.createdAt);
    const groupedWithPrevious =
      !dateChanged &&
      lastMessageAuthorKey === authorKey &&
      lastMessageMs !== null &&
      Number.isFinite(messageMs) &&
      messageMs >= lastMessageMs &&
      messageMs - lastMessageMs <= MESSAGE_GROUP_WINDOW_MS;

    lastMessageAuthorKey = authorKey;
    lastMessageMs = Number.isFinite(messageMs) ? messageMs : null;
    rows.push({
      item,
      dateSeparatorDayKey: dateChanged ? dayKey : null,
      dateSeparatorIso: dateChanged ? itemIso : null,
      groupedWithPrevious,
    });
  }

  return rows;
}

export type RosterMemberLiveStatus =
  | "thinking"
  | "running_tool"
  | "waiting_approval"
  | "queued"
  | "stalled"
  | "crashed"
  | "idle";

/** Resolves a member's compact live badge status for RoomActiveRosterStrip. */
export function resolveRosterMemberStatus(input: {
  readonly member: RoomMember;
  readonly threadState: RoomMemberThreadState | null;
  readonly pending: ReadonlyArray<Pick<RoomPendingDelivery, "targetMemberId" | "status">>;
  readonly runningTool?: boolean | undefined;
}): RosterMemberLiveStatus {
  const { member, threadState, pending, runningTool } = input;
  if (member.health === "stalled") return "stalled";
  if (member.health === "crashed") return "crashed";
  if (member.health === "waiting" || threadState?.needsAttention === true) {
    return "waiting_approval";
  }
  if (threadState?.active === true || member.health === "working") {
    return runningTool === true ? "running_tool" : "thinking";
  }
  if (
    pending.some(
      (delivery) => delivery.status === "pending" && delivery.targetMemberId === member.memberId,
    )
  ) {
    return "queued";
  }
  if (threadState?.status === "failed") return "crashed";
  return "idle";
}

export function formatCompactDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/** Resolves the matching RoomMember for a timeline message author, if present. */
export function findMemberForAuthor(
  members: ReadonlyArray<RoomMember>,
  author: RoomMessageAuthor,
): RoomMember | null {
  if (author.kind === "human") {
    return members.find((member) => member.kind === "human") ?? null;
  }
  if ("instanceId" in author && author.instanceId !== undefined) {
    const byInstance = members.find(
      (member) =>
        member.instanceId === author.instanceId ||
        String(member.memberId) === String(author.instanceId),
    );
    if (byInstance !== undefined) return byInstance;
  }
  if (author.botId !== undefined) {
    const byBot = members.find(
      (member) => member.botId === author.botId || member.sourceBotId === author.botId,
    );
    if (byBot !== undefined) return byBot;
  }
  return members.find((member) => member.kind === "bot" && member.name === author.name) ?? null;
}
