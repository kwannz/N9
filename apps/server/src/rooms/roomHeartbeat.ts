// 职责：房间成员心跳的纯规则：按预设算白天时段、下一次时段、心跳投递正文、NO_REPLY 判定，提问期限的提醒与过期时点，以及成员健康度。
// 边界：纯函数，不查库、不派发；“现在”由调用方以带服务器本地时区的 DateTime 传入，时钟由 RoomService 提供。
// 不变量：错过的时段不补发（只在时段开始后的宽限窗口内算到期）；周末在 weekdaysOnly 下没有时段；健康度只由传入事实推导。
import type {
  RoomHeartbeatPreset,
  RoomMemberHealth,
  RoomMemberHeartbeat,
  RoomOpenAsk,
} from "@n9tools/contracts";
import { readN9Env } from "@n9tools/shared/n9Env";
import * as DateTime from "effect/DateTime";

const PRESET_HOURS: Record<RoomHeartbeatPreset, ReadonlyArray<number>> = {
  "every-4h": [8, 12, 16, 20],
  "every-2h": [8, 10, 12, 14, 16, 18, 20],
  "twice-daily": [9, 17],
  mornings: [9],
};

function askDeadlineOverride(raw: string | undefined): number {
  const parsed = raw === undefined ? Number.NaN : Number(raw.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 30 * 60_000;
}

/** How long after a slot starts it still fires; a server that was down longer skips the slot. */
const HEARTBEAT_SLOT_GRACE_MS = 15 * 60_000;
/** N9CODE_ROOM_ASK_DEADLINE_MS (or N9_…) overrides the 30-minute default once at startup, for testing. */
export const ROOM_ASK_DEFAULT_DEADLINE_MS = askDeadlineOverride(
  readN9Env(process.env, "ROOM_ASK_DEADLINE_MS"),
);
const ROOM_MEMBER_STALL_MS = 15 * 60_000;
const ROOM_NO_REPLY = "NO_REPLY";

const pad = (value: number) => String(value).padStart(2, "0");

const isWeekend = (date: DateTime.DateTime) => {
  const weekDay = DateTime.toParts(date).weekDay;
  return weekDay === 0 || weekDay === 6;
};

const slotStart = (day: DateTime.DateTime, hour: number) =>
  DateTime.setParts(day, { hour, minute: 0, second: 0, millisecond: 0 });

/** The slot `now` falls in, with a key unique per local day and hour, or null between slots. */
export function dueHeartbeatSlot(
  config: RoomMemberHeartbeat,
  now: DateTime.DateTime,
): { readonly key: string; readonly startsAt: DateTime.DateTime } | null {
  if (!config.enabled) return null;
  if (config.weekdaysOnly && isWeekend(now)) return null;
  const parts = DateTime.toParts(now);
  for (const hour of PRESET_HOURS[config.preset]) {
    const startsAt = slotStart(now, hour);
    const elapsed = DateTime.toEpochMillis(now) - DateTime.toEpochMillis(startsAt);
    if (elapsed >= 0 && elapsed < HEARTBEAT_SLOT_GRACE_MS) {
      return {
        key: `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(hour)}`,
        startsAt,
      };
    }
  }
  return null;
}

/** The first slot starting after `now`, looking at most eight days ahead. */
export function nextHeartbeatAt(
  config: RoomMemberHeartbeat,
  now: DateTime.DateTime,
): DateTime.DateTime | null {
  if (!config.enabled) return null;
  for (let offset = 0; offset <= 8; offset += 1) {
    const day = DateTime.add(now, { days: offset });
    if (config.weekdaysOnly && isWeekend(day)) continue;
    for (const hour of PRESET_HOURS[config.preset]) {
      const startsAt = slotStart(day, hour);
      if (DateTime.toEpochMillis(startsAt) > DateTime.toEpochMillis(now)) return startsAt;
    }
  }
  return null;
}

export function heartbeatText(input: {
  readonly roomName: string;
  readonly focus: string | undefined;
}): string {
  const focus = input.focus?.trim() ?? "";
  return [
    `[Room ${input.roomName}] Heartbeat: look around this room and its folders for anything that needs you now.`,
    ...(focus.length === 0 ? [] : [`Focus: ${focus}`]),
    "Report at most 5 concrete findings or suggestions.",
    `If nothing needs attention, end your reply with a final line containing only ${ROOM_NO_REPLY}; that reply is not posted to the room.`,
  ].join("\n");
}

/** The fixed prompt a direct wake turn carries; it never enters the public room timeline. */
export function wakeText(input: {
  readonly roomName: string;
  readonly memberName: string;
}): string {
  return [
    `[Room ${input.roomName}] Wake up, ${input.memberName}: the user woke you directly.`,
    "Review the room context, your notes, and your folders, then continue any unfinished work or report what you need.",
  ].join("\n");
}

/** A reply whose last non-empty line is exactly NO_REPLY stays out of the room timeline. */
export function isNoReply(text: string): boolean {
  const lines = text.trimEnd().split("\n");
  return lines.at(-1)?.trim() === ROOM_NO_REPLY;
}

export function askDeadlineMs(ask: Pick<RoomOpenAsk, "createdAt" | "deadlineAt">): number {
  return ask.deadlineAt === undefined
    ? Date.parse(ask.createdAt) + ROOM_ASK_DEFAULT_DEADLINE_MS
    : Date.parse(ask.deadlineAt);
}

/** How far in the future an ask must have been made to mean the clock was set back since. */
const CLOCK_SET_BACK_MS = 60 * 60_000;

/** Halfway to the deadline the askee is reminded once; at the deadline the ask expires. */
export function askDeadlineAction(
  ask: Pick<RoomOpenAsk, "createdAt" | "deadlineAt" | "nudged">,
  nowMs: number,
): "expire" | "nudge" | null {
  const deadline = askDeadlineMs(ask);
  if (nowMs >= deadline) return "expire";
  const created = Date.parse(ask.createdAt);
  // Its deadline would only come once the clock is back there, and the asker waits until then.
  if (created - nowMs > CLOCK_SET_BACK_MS) return "expire";
  if (ask.nudged !== true && nowMs >= created + (deadline - created) / 2) return "nudge";
  return null;
}

export function deriveMemberHealth(input: {
  readonly busy: boolean;
  /** An approval or question the bot cannot get past alone; unattended rooms never answer it. */
  readonly awaitingApproval: boolean;
  readonly latestRunFailed: boolean;
  readonly lastActivityMs: number | null;
  readonly nowMs: number;
}): RoomMemberHealth {
  if (input.awaitingApproval) return "waiting";
  if (input.busy) {
    return input.lastActivityMs !== null &&
      input.nowMs - input.lastActivityMs > ROOM_MEMBER_STALL_MS
      ? "stalled"
      : "working";
  }
  return input.latestRunFailed ? "crashed" : "idle";
}
