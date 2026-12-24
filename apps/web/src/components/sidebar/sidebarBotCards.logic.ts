// 职责：侧栏 Bot 卡片的纯逻辑：从已在线上的 Bot 列表、房间摘要与外壳快照推导每个 Bot 的状态、活跃任务数与跳转房间。
// 边界：只读 contracts / client-runtime 已有形状，不发 RPC、不读文件；渲染与导航在 SidebarBotCard.tsx。
// 不变量：快照选择器输出是按线程 id 排序的字符串签名，等价状态得到相同签名；卡片按 attention > working > idle
// 排列，同级保持服务端顺序，只计未归档房间；arrangeSidebarBots 的 first 总是标题下实际画出的第一行，天空图按它裁切。
import {
  RoomMemberId,
  type OrchestrationV2ShellSnapshot,
  type RoomBot,
  type RoomSummary,
} from "@n9tools/contracts";
import { roomMemberThreadIds, roomMemberThreadState } from "@n9tools/client-runtime/state/rooms";

import {
  arrangeByGroup,
  sortBots,
  type ArrangedGroup,
  type SidebarSections,
} from "./sidebarSections.logic";

export type SidebarBotStatus = "attention" | "working" | "idle";

export interface SidebarBotCardModel {
  readonly botId: string;
  readonly name: string;
  readonly initial: string;
  readonly description: string;
  readonly status: SidebarBotStatus;
  /** Member threads of this bot doing work right now (or waiting on the person). */
  readonly activeCount: number;
  /** The room a click opens: where it works now, else its first live room; null when in none. */
  readonly roomId: string | null;
}

type LiveThreadState = Exclude<SidebarBotStatus, "idle">;
type SnapshotThreads = Pick<OrchestrationV2ShellSnapshot, "threads">;
type BotRoomSummary = Pick<RoomSummary, "members"> & {
  readonly room: Pick<RoomSummary["room"], "id" | "archivedAt">;
};

/** `roomMemberThreadState` needs a member id; the sidebar only reads the thread's state. */
const PROBE_MEMBER_ID = RoomMemberId.make("sidebar-bot-card");

const STATUS_RANK: Record<SidebarBotStatus, number> = { attention: 0, working: 1, idle: 2 };

/** The first prose line of a SOUL.md persona, markdown marks stripped; "" when it has none. */
export function botDescription(persona: string): string {
  for (const raw of persona.split("\n")) {
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/, "")
      .replace(/[*_`]/g, "")
      .trim();
    // A heading is usually just the bot's own name: skip it, the card already shows the name.
    // A rule such as `---` (no letter or digit) is decoration, not a description.
    if (!/[\p{L}\p{N}]/u.test(line) || /^\s*#/.test(raw)) continue;
    return line;
  }
  return "";
}

function botInitial(name: string): string {
  const first = [...name.trim()][0];
  return first === undefined ? "?" : first.toLocaleUpperCase();
}

/** Every thread id a bot member owns across the live rooms, deduplicated. */
export function botMemberThreadIds(rooms: ReadonlyArray<BotRoomSummary>): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const summary of rooms) {
    if (summary.room.archivedAt !== null) continue;
    for (const member of summary.members) {
      if (member.kind !== "bot") continue;
      for (const id of roomMemberThreadIds(member)) ids.add(id);
    }
  }
  return ids;
}

/**
 * The live state of the watched threads as one string, sorted by thread id: `id=working;id=attention`.
 * Idle threads are left out, so a snapshot change that touches no watched thread's work yields the
 * same string and the sidebar does not re-render.
 */
export function liveThreadSignature(
  snapshot: SnapshotThreads | null | undefined,
  watched: ReadonlySet<string>,
): string {
  if (snapshot === null || snapshot === undefined || watched.size === 0) return "";
  const parts: string[] = [];
  for (const thread of snapshot.threads) {
    if (!watched.has(thread.id)) continue;
    // Reuse the rooms view's definition of "active" and "needs attention" on a one-thread snapshot.
    const state = roomMemberThreadState(
      { threads: [thread], archivedThreads: [] },
      { memberId: PROBE_MEMBER_ID, threadId: thread.id },
    );
    if (state === null) continue;
    if (state.needsAttention) parts.push(`${thread.id}=attention`);
    else if (state.active) parts.push(`${thread.id}=working`);
  }
  return parts.sort().join(";");
}

export function parseLiveThreadSignature(signature: string): ReadonlyMap<string, LiveThreadState> {
  const live = new Map<string, LiveThreadState>();
  if (signature.length === 0) return live;
  for (const part of signature.split(";")) {
    const at = part.lastIndexOf("=");
    const state = part.slice(at + 1);
    if (at > 0 && (state === "working" || state === "attention"))
      live.set(part.slice(0, at), state);
  }
  return live;
}

export function sidebarBotCards(input: {
  readonly bots: ReadonlyArray<Pick<RoomBot, "id" | "name" | "persona">>;
  readonly rooms: ReadonlyArray<BotRoomSummary>;
  readonly live: ReadonlyMap<string, LiveThreadState>;
}): ReadonlyArray<SidebarBotCardModel> {
  const cards = input.bots.map((bot, order) => {
    let activeCount = 0;
    let attention = false;
    let firstRoom: string | null = null;
    let workingRoom: string | null = null;
    for (const summary of input.rooms) {
      if (summary.room.archivedAt !== null) continue;
      for (const member of summary.members) {
        if (member.kind !== "bot" || member.botId !== bot.id) continue;
        firstRoom ??= summary.room.id;
        for (const threadId of roomMemberThreadIds(member)) {
          const state = input.live.get(threadId);
          if (state === undefined) continue;
          activeCount += 1;
          attention ||= state === "attention";
          workingRoom ??= summary.room.id;
        }
      }
    }
    const status: SidebarBotStatus = attention ? "attention" : activeCount > 0 ? "working" : "idle";
    const card: SidebarBotCardModel = {
      botId: bot.id,
      name: bot.name,
      initial: botInitial(bot.name),
      description: botDescription(bot.persona),
      status,
      activeCount,
      roomId: workingRoom ?? firstRoom,
    };
    return { card, order };
  });
  cards.sort(
    (left, right) =>
      STATUS_RANK[left.card.status] - STATUS_RANK[right.card.status] || left.order - right.order,
  );
  return cards.map(({ card }) => card);
}

/** The sidebar shows this many ungrouped bots; the rest are one click away on the N9 Bots page. */
const SIDEBAR_BOT_LIMIT = 3;

export interface SidebarBotList {
  /** What is drawn first under the header; "header" while the section is collapsed. */
  readonly first: "header" | "empty" | "group" | "bot";
  readonly groups: ReadonlyArray<ArrangedGroup<SidebarBotCardModel>>;
  readonly rest: ReadonlyArray<SidebarBotCardModel>;
  /** Ungrouped bots past the limit, behind the "All bots" row. */
  readonly hidden: ReadonlyArray<SidebarBotCardModel>;
}

/** The Bots section as drawn. A group whose bots are all gone keeps its place in storage only. */
export function arrangeSidebarBots(input: {
  readonly cards: ReadonlyArray<SidebarBotCardModel>;
  readonly sections: SidebarSections;
  readonly openRoomId: string | null;
}): SidebarBotList {
  const { cards, sections, openRoomId } = input;
  const sorted = sortBots(cards, sections.botSort);
  const isOpen = (card: SidebarBotCardModel) => openRoomId !== null && card.roomId === openRoomId;
  if (sections.collapsed.includes("bots"))
    return { first: "header", groups: [], rest: sorted.filter(isOpen), hidden: [] };
  const arranged = arrangeByGroup(sorted, sections.botGroups, (card) => [card.botId], isOpen);
  const groups = arranged.groups.filter(({ items }) => items.length > 0);
  const rest = sections.botShowAll ? arranged.rest : arranged.rest.slice(0, SIDEBAR_BOT_LIMIT);
  return {
    first: cards.length === 0 ? "empty" : groups.length > 0 ? "group" : "bot",
    groups,
    rest,
    hidden: arranged.rest.slice(rest.length),
  };
}
