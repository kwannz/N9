import type { Bot, RoomId, RuntimeMode } from "@n9tools/contracts";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { m, type MessageResolver } from "../../i18n/messages";

export type WorkbenchSelection =
  | { readonly kind: "bot"; readonly botId: string; readonly subview: "chat" | "settings" }
  | { readonly kind: "group"; readonly roomId: RoomId };

export type WorkbenchItemStatus =
  | "planned"
  | "working"
  | "waiting"
  | "needs_you"
  | "done"
  | "canceled";

export const WORKBENCH_ITEM_GROUP_IDS = [
  "needs_you",
  "working",
  "waiting",
  "planned",
  "snoozed",
  "stale",
  "closed",
] as const;

export type WorkbenchItemGroupId = (typeof WORKBENCH_ITEM_GROUP_IDS)[number];

export const WORKBENCH_ITEM_GROUPS_FOLDED_BY_DEFAULT: ReadonlySet<WorkbenchItemGroupId> = new Set([
  "planned",
  "snoozed",
  "stale",
  "closed",
]);

export const WORKBENCH_ITEM_GROUP_ROWS = 5;
export const WORKBENCH_ITEM_DEFAULT_STALE_DAYS = 7;

export interface WorkbenchItemDecisionOption {
  readonly label: string;
  readonly description?: string;
  readonly recommended?: boolean;
}

export interface WorkbenchItemDecision {
  readonly question: string;
  readonly multi?: boolean;
  readonly replies: readonly WorkbenchItemDecisionOption[];
}

export interface WorkbenchItemLink {
  readonly kind: "dispatch" | "pr" | "url" | "file" | "thread" | "context_hub";
  readonly ref: string;
  readonly label: string;
  readonly state?: "working" | "completed" | "failed" | "stopped" | "open" | "merged" | "closed";
  readonly href?: string;
}

export interface WorkbenchItem {
  readonly uid: string;
  readonly number: number;
  readonly ownerBotId: string;
  readonly ownerName: string;
  readonly roomId: RoomId | null;
  readonly title: string;
  readonly description: string | null;
  readonly doneMeans: string | null;
  readonly status: WorkbenchItemStatus;
  readonly chatTitle: string;
  readonly chatKind: "home" | "room";
  readonly question: {
    readonly eventId: string;
    readonly text: string;
    readonly gist?: string;
    readonly decisions?: readonly WorkbenchItemDecision[];
  } | null;
  readonly wait: { readonly text: string; readonly at: number } | null;
  readonly closeNote: string | null;
  readonly snoozedUntil: number | null;
  readonly links: readonly WorkbenchItemLink[];
  readonly lastEventId: string;
  readonly othersLastEventId: string;
  readonly lastActivityAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly source: "persisted" | "work_ledger" | "dispatch";
}

export interface WorkbenchNeedAsk {
  readonly key: string;
  readonly kind: "approval" | "question" | "proposal";
  readonly botId: string | null;
  readonly roomId: RoomId | null;
  readonly title: string;
  readonly detail: string;
  readonly code?: string | null;
  readonly itemNumber?: number | null;
  /** Optional navigation/inspect action when clicking the row title (never executes approval). */
  readonly onInspect?: () => void;
  readonly primaryAction?: {
    readonly actionKind: "open" | "approve";
    readonly onRun: () => void | Promise<void>;
  };
  readonly secondaryAction?: {
    readonly actionKind: "open" | "approve";
    readonly onRun: () => void | Promise<void>;
  };
}

export interface WorkbenchSidebarMemberFace {
  readonly id: string;
  readonly name: string;
  readonly avatar: string | null;
}

export type WorkbenchSidebarRowStatus = "attention" | "working" | "idle" | "paused";

export interface WorkbenchSidebarRowModel {
  readonly key: string;
  readonly kind: "bot" | "group";
  readonly id: string;
  readonly name: string;
  readonly avatar: string | null;
  readonly memberAvatars?: readonly WorkbenchSidebarMemberFace[];
  readonly status: WorkbenchSidebarRowStatus;
  readonly needsYouCount: number;
  readonly unread: boolean;
  readonly previewLine: string;
  readonly ageAt: number | null;
}

export interface WorkbenchItemFilter {
  readonly botIds: readonly string[] | null;
  readonly needsYou: boolean;
}

export const WORKBENCH_ITEM_NO_FILTER: WorkbenchItemFilter = {
  botIds: null,
  needsYou: false,
};

export type WorkbenchItemGroups = Record<WorkbenchItemGroupId, WorkbenchItem[]>;

const MS_PER_DAY = 24 * 60 * 60 * 1_000;
const MINUTE_TICK_MS = 60_000;

let sharedMinuteNow = Math.floor(Date.now() / MINUTE_TICK_MS) * MINUTE_TICK_MS;
const minuteListeners = new Set<() => void>();
let minuteInterval: ReturnType<typeof setInterval> | null = null;

function subscribeMinuteNow(listener: () => void): () => void {
  minuteListeners.add(listener);
  if (minuteInterval === null) {
    minuteInterval = setInterval(() => {
      sharedMinuteNow = Date.now();
      for (const notify of minuteListeners) notify();
    }, MINUTE_TICK_MS);
  }
  return () => {
    minuteListeners.delete(listener);
    if (minuteListeners.size === 0 && minuteInterval !== null) {
      clearInterval(minuteInterval);
      minuteInterval = null;
    }
  };
}

function getMinuteNowSnapshot(): number {
  return sharedMinuteNow;
}

/** Shared 60s clock so relative timestamps and stale thresholds advance on long-lived tabs. */
export function useLiveMinuteNow(overrideNow?: number): number {
  const liveNow = useSyncExternalStore(
    subscribeMinuteNow,
    getMinuteNowSnapshot,
    getMinuteNowSnapshot,
  );
  return overrideNow ?? liveNow;
}

export function isWorkbenchItemFilterOn(filter: WorkbenchItemFilter): boolean {
  return filter.botIds !== null || filter.needsYou;
}

function isWorkbenchItemSnoozed(
  item: Pick<WorkbenchItem, "status" | "snoozedUntil">,
  now: number,
): boolean {
  if (item.status === "done" || item.status === "canceled") return false;
  return item.snoozedUntil !== null && item.snoozedUntil > now;
}

function isWorkbenchItemStale(
  item: Pick<WorkbenchItem, "status" | "lastActivityAt">,
  staleDays: number | null,
  now: number,
): boolean {
  if (staleDays === null) return false;
  if (item.status === "done" || item.status === "canceled") return false;
  return now - item.lastActivityAt >= staleDays * MS_PER_DAY;
}

export function workbenchItemGroupOf(
  item: WorkbenchItem,
  staleDays: number | null,
  now: number,
): WorkbenchItemGroupId {
  if (item.status === "done" || item.status === "canceled") return "closed";
  if (isWorkbenchItemSnoozed(item, now)) return "snoozed";
  return isWorkbenchItemStale(item, staleDays, now) ? "stale" : item.status;
}

export function filterWorkbenchItems(
  items: readonly WorkbenchItem[],
  filter: WorkbenchItemFilter,
  options?: { readonly staleDays?: number | null; readonly now?: number },
): WorkbenchItem[] {
  const staleDays =
    options?.staleDays === undefined ? WORKBENCH_ITEM_DEFAULT_STALE_DAYS : options.staleDays;
  const now = options?.now;
  return items.filter((item) => {
    if (filter.botIds !== null && !filter.botIds.includes(item.ownerBotId)) return false;
    if (!filter.needsYou) return true;
    if (now !== undefined) {
      return workbenchItemGroupOf(item, staleDays, now) === "needs_you";
    }
    return item.status === "needs_you";
  });
}

export function groupWorkbenchItems(
  items: readonly WorkbenchItem[],
  staleDays: number | null,
  now: number,
): WorkbenchItemGroups {
  const groups: WorkbenchItemGroups = {
    needs_you: [],
    working: [],
    waiting: [],
    planned: [],
    snoozed: [],
    stale: [],
    closed: [],
  };
  for (const item of items) {
    groups[workbenchItemGroupOf(item, staleDays, now)].push(item);
  }
  for (const groupId of WORKBENCH_ITEM_GROUP_IDS) {
    const rows = groups[groupId];
    if (groupId === "snoozed") {
      rows.sort((a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0) || b.number - a.number);
    } else {
      rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.number - a.number);
    }
  }
  return groups;
}

export function workbenchItemsNeedingOwner(
  items: readonly WorkbenchItem[],
  staleDays: number | null,
  now: number,
): number {
  let count = 0;
  for (const item of items) {
    if (workbenchItemGroupOf(item, staleDays, now) === "needs_you") {
      count += 1;
    }
  }
  return count;
}

const SIDEBAR_STATUS_RANK: Record<WorkbenchSidebarRowStatus, number> = {
  attention: 0,
  working: 1,
  idle: 2,
  paused: 3,
};

export function sortWorkbenchSidebarRows(
  rows: readonly WorkbenchSidebarRowModel[],
): WorkbenchSidebarRowModel[] {
  return rows
    .map((row, index) => ({ row, index }))
    .toSorted(
      (left, right) =>
        SIDEBAR_STATUS_RANK[left.row.status] - SIDEBAR_STATUS_RANK[right.row.status] ||
        (right.row.ageAt ?? 0) - (left.row.ageAt ?? 0) ||
        left.index - right.index,
    )
    .map((entry) => entry.row);
}

export function formatShortRelativeAge(
  timestampMs: number | null,
  now: number,
  resolve: MessageResolver = m,
): string | null {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return null;
  const diffSec = Math.max(0, Math.floor((now - timestampMs) / 1_000));
  if (diffSec < 60)
    return resolve(msg({ context: "compact relative time, less than a minute" })`now`);
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60)
    return resolve(msg({ context: "compact relative minutes" })`${{ count: diffMin }}m`);
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24)
    return resolve(msg({ context: "compact relative hours" })`${{ count: diffHours }}h`);
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30)
    return resolve(msg({ context: "compact relative days" })`${{ count: diffDays }}d`);
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12)
    return resolve(msg({ context: "compact relative months" })`${{ count: diffMonths }}mo`);
  return resolve(
    msg({ context: "compact relative years" })`${{ count: Math.floor(diffMonths / 12) }}y`,
  );
}

export function resolveBotEffectivePersona(bot: Pick<Bot, "baseline" | "overrides">): string {
  const override = bot.overrides.persona;
  if (override !== undefined && override.mode === "override") {
    return override.value;
  }
  return bot.baseline.persona;
}

export function resolveBotEffectiveAvatar(bot: Pick<Bot, "baseline" | "overrides">): string | null {
  const override = bot.overrides.avatar;
  if (override !== undefined && override.mode === "override") {
    return override.value ?? null;
  }
  return bot.baseline.avatar ?? null;
}

export function resolveBotEffectiveRuntimeMode(
  bot: Pick<Bot, "baseline" | "overrides">,
): RuntimeMode {
  const override = bot.overrides.runtimeModeLimit;
  if (override !== undefined && override.mode === "override") {
    return override.value;
  }
  return bot.baseline.runtimeModeLimit;
}

export function resolveBotEffectiveModelLabel(bot: Pick<Bot, "baseline" | "overrides">): string {
  const override = bot.overrides.defaultModel;
  const selection =
    override !== undefined && override.mode === "override"
      ? override.value
      : bot.baseline.defaultModel;
  return selection.model;
}
