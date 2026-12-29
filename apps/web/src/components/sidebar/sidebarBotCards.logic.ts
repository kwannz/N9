// 职责：侧栏 Bot 卡片的纯逻辑：从已在线上的 Bot 列表、房间摘要与外壳快照推导每个 Bot 的状态、活跃任务数与跳转房间。
// 边界：只读 contracts / client-runtime 已有形状，不发 RPC、不读文件；渲染与导航在 SidebarBotCard.tsx。
// 不变量：快照选择器输出是按线程 id 排序的字符串签名，等价状态得到相同签名（Object.is 去重渲染）；
// 卡片顺序 attention > working > idle，同级保持服务端 Bot 顺序；只计未归档房间。
import {
  RoomMemberId,
  type OrchestrationV2ShellSnapshot,
  type RoomSummary,
} from "@n9tools/contracts";
import { roomMemberThreadIds, roomMemberThreadState } from "@n9tools/client-runtime/state/rooms";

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
  /** Primary standalone session thread, when the Bot has started one. */
  readonly threadId: string | null;
}

type SidebarBotInput =
  | {
      readonly botId: string;
      readonly name: string;
      readonly baseline?: { readonly persona?: string };
      readonly overrides?: {
        readonly persona?:
          | { readonly mode: "inherit" }
          | { readonly mode: "override"; readonly value: string }
          | undefined;
      };
      readonly standaloneThreadId?: string | null;
    }
  | {
      readonly id: string;
      readonly name: string;
      readonly persona?: string;
      readonly standaloneThreadId?: string | null;
    };

function sidebarBotPersona(bot: SidebarBotInput): string {
  if ("baseline" in bot || "overrides" in bot || "botId" in bot) {
    const baseline = "baseline" in bot ? bot.baseline : undefined;
    const override = "overrides" in bot ? bot.overrides?.persona : undefined;
    return override !== undefined && override.mode === "override"
      ? override.value
      : (baseline?.persona ?? "");
  }
  return "persona" in bot ? (bot.persona ?? "") : "";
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

/** Every thread id a bot member or standalone bot owns across the live rooms, deduplicated. */
export function botMemberThreadIds(
  rooms: ReadonlyArray<BotRoomSummary>,
  bots?: ReadonlyArray<{ readonly standaloneThreadId?: string | null | undefined }>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const summary of rooms) {
    if (summary.room.archivedAt !== null) continue;
    for (const member of summary.members) {
      if (member.kind !== "bot") continue;
      for (const id of roomMemberThreadIds(member)) ids.add(id);
    }
  }
  for (const bot of bots ?? []) {
    if (typeof bot.standaloneThreadId === "string" && bot.standaloneThreadId.length > 0) {
      ids.add(bot.standaloneThreadId);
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
  readonly bots: ReadonlyArray<SidebarBotInput>;
  readonly rooms: ReadonlyArray<BotRoomSummary>;
  readonly live: ReadonlyMap<string, LiveThreadState>;
}): ReadonlyArray<SidebarBotCardModel> {
  const cards = input.bots.map((bot, order) => {
    const botId = "botId" in bot ? bot.botId : bot.id;
    let activeCount = 0;
    let attention = false;
    let firstRoom: string | null = null;
    let workingRoom: string | null = null;
    for (const summary of input.rooms) {
      if (summary.room.archivedAt !== null) continue;
      for (const member of summary.members) {
        if (member.kind !== "bot" || member.botId !== botId) continue;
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
    const standaloneThreadId =
      "standaloneThreadId" in bot ? (bot.standaloneThreadId ?? null) : null;
    if (standaloneThreadId !== null) {
      const standaloneState = input.live.get(standaloneThreadId);
      if (standaloneState !== undefined) {
        activeCount += 1;
        attention ||= standaloneState === "attention";
      }
    }
    const status: SidebarBotStatus = attention ? "attention" : activeCount > 0 ? "working" : "idle";
    const card: SidebarBotCardModel = {
      botId,
      name: bot.name,
      initial: botInitial(bot.name),
      description: botDescription(sidebarBotPersona(bot)),
      status,
      activeCount,
      roomId: workingRoom ?? firstRoom,
      threadId: standaloneThreadId,
    };
    return { card, order };
  });
  cards.sort(
    (left, right) =>
      STATUS_RANK[left.card.status] - STATUS_RANK[right.card.status] || left.order - right.order,
  );
  return cards.map(({ card }) => card);
}

export interface SidebarRoomRowModel {
  readonly roomId: string;
  readonly name: string;
  readonly status: SidebarBotStatus;
  readonly paused: boolean;
  readonly archived: boolean;
}

type SidebarRoomSummaryInput = Pick<RoomSummary, "members"> & {
  readonly room: Pick<RoomSummary["room"], "id" | "name" | "archivedAt">;
  readonly state: Pick<RoomSummary["state"], "paused">;
};

/** The open rooms for the sidebar: those that need the person first, then working, then the rest. */
export function sidebarRoomRows(input: {
  readonly rooms: ReadonlyArray<SidebarRoomSummaryInput>;
  readonly live: ReadonlyMap<string, LiveThreadState>;
}): ReadonlyArray<SidebarRoomRowModel> {
  return input.rooms
    .filter((summary) => summary.room.archivedAt === null)
    .map((summary) => {
      const states = [...botMemberThreadIds([summary])].map((id) => input.live.get(id));
      const status: SidebarBotStatus = states.includes("attention")
        ? "attention"
        : states.includes("working")
          ? "working"
          : "idle";
      return {
        roomId: summary.room.id,
        name: summary.room.name,
        status,
        paused: summary.state.paused,
        archived: false,
      };
    })
    .toSorted((left, right) => STATUS_RANK[left.status] - STATUS_RANK[right.status]);
}

/** Archived rooms for the collapsible Archived subsection, newest archived first. */
export function sidebarArchivedRoomRows(
  rooms: ReadonlyArray<SidebarRoomSummaryInput>,
): ReadonlyArray<SidebarRoomRowModel> {
  return rooms
    .filter((summary) => summary.room.archivedAt !== null)
    .toSorted((left, right) =>
      (right.room.archivedAt ?? "").localeCompare(left.room.archivedAt ?? ""),
    )
    .map((summary) => ({
      roomId: summary.room.id,
      name: summary.room.name,
      status: "idle" as const,
      paused: summary.state.paused,
      archived: true,
    }));
}

/** Decodes a URL path segment without throwing when a deep link carries malformed percent escapes. */
export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
