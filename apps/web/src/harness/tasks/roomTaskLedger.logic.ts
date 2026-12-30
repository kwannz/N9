// 职责：房间任务账本与 Needs-you 决策卡的纯状态汇总、筛选、租约过期判定、事件排序与结构化错误提取逻辑。
// 边界：纯函数模块，无 React / DOM / WebSocket 依赖；供 Hook、组件与单测共享。
// 不变量：不依赖未校验的运行时结构；错误提取保留服务端 howToFix 与 VERSION_CONFLICT 语义。
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  ROOM_ACTIVE_TASK_STATUSES,
  ROOM_TERMINAL_TASK_STATUSES,
  RoomMemberId,
  type RoomDecision,
  type RoomTask,
  type RoomTaskEvent,
  type RoomTaskLedgerErrorCode,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import type { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";

export const HUMAN_LEDGER_MEMBER_ID = RoomMemberId.make("human:room");

export type RoomTaskFilter = "all" | "active" | "completed";

export interface RoomTaskLedgerFailure {
  readonly code: RoomTaskLedgerErrorCode | null;
  readonly message: string;
  readonly howToFix: string | null;
  readonly currentVersion: number | null;
  readonly isVersionConflict: boolean;
  readonly isArchived: boolean;
}

export interface RoomTaskLedgerSummary {
  readonly totalTasks: number;
  readonly activeTasks: number;
  readonly workingTasks: number;
  readonly waitingOwnerTasks: number;
  readonly blockedTasks: number;
  readonly doneTasks: number;
  readonly completedTasks: number;
  readonly openDecisions: number;
  readonly totalDecisions: number;
}

export interface DecisionOptionEntry {
  readonly key: string;
  readonly option: string;
  readonly optionIndex: number;
}

export function buildDecisionOptionEntries(
  decisionId: string,
  options: ReadonlyArray<string>,
): ReadonlyArray<DecisionOptionEntry> {
  return options.map((option, optionIndex) => ({
    key: `${decisionId}:opt:${optionIndex}:${option}`,
    option,
    optionIndex,
  }));
}

export async function settleAsync<T>(
  operation: () => Promise<T>,
): Promise<
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
> {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    return { ok: false, error };
  }
}

export function unexpectedRoomLedgerFailure(error: unknown): RoomTaskLedgerFailure {
  return {
    code: null,
    message: errorDisplayMessage(error, m) ?? m(msg("The task ledger request failed.")),
    howToFix: null,
    currentVersion: null,
    isVersionConflict: false,
    isArchived: false,
  };
}

export function readOnlyRoomLedgerFailure(): RoomTaskLedgerFailure {
  return {
    code: "FORBIDDEN",
    message: m(msg("This connection has read-only access to the room task ledger.")),
    howToFix: null,
    currentVersion: null,
    isVersionConflict: false,
    isArchived: false,
  };
}

const KNOWN_ERROR_CODES = new Set<RoomTaskLedgerErrorCode>([
  "NOT_FOUND",
  "ROOM_NOT_FOUND",
  "ROOM_ARCHIVED",
  "FORBIDDEN",
  "INVALID_REQUEST",
  "VERSION_CONFLICT",
  "LEASE_HELD",
  "DECISION_ALREADY_CLOSED",
  "INTERNAL",
]);

function readStringProperty(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readNumberProperty(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asLedgerErrorCode(value: unknown): RoomTaskLedgerErrorCode | null {
  return typeof value === "string" && KNOWN_ERROR_CODES.has(value as RoomTaskLedgerErrorCode)
    ? (value as RoomTaskLedgerErrorCode)
    : null;
}

export function extractRoomTaskLedgerError<A, E>(
  result: AsyncResult.AsyncResult<A, E>,
): RoomTaskLedgerFailure | null {
  if (result._tag !== "Failure") return null;
  const squashed = Cause.squash(result.cause);
  if (typeof squashed === "object" && squashed !== null) {
    const record = squashed as Record<string, unknown>;
    const code = asLedgerErrorCode(record.code);
    const howToFix = readStringProperty(record, "howToFix");
    const currentVersion = readNumberProperty(record, "currentVersion");
    const rawMessage = readStringProperty(record, "message");
    const message =
      rawMessage ?? errorDisplayMessage(squashed, m) ?? m(msg("The task ledger request failed."));
    return {
      code,
      message,
      howToFix,
      currentVersion,
      isVersionConflict: code === "VERSION_CONFLICT",
      isArchived: code === "ROOM_ARCHIVED",
    };
  }
  return {
    code: null,
    message: errorDisplayMessage(squashed, m) ?? m(msg("The task ledger request failed.")),
    howToFix: null,
    currentVersion: null,
    isVersionConflict: false,
    isArchived: false,
  };
}

export function archivedRoomLedgerFailure(): RoomTaskLedgerFailure {
  return {
    code: "ROOM_ARCHIVED",
    message: m(msg("This room is archived and its task ledger is read-only.")),
    howToFix: m(msg("Restore the room before modifying tasks or answering decisions.")),
    currentVersion: null,
    isVersionConflict: false,
    isArchived: true,
  };
}

export function summarizeRoomTaskLedger(
  tasks: ReadonlyArray<RoomTask>,
  decisions: ReadonlyArray<RoomDecision>,
): RoomTaskLedgerSummary {
  let activeTasks = 0;
  let workingTasks = 0;
  let waitingOwnerTasks = 0;
  let blockedTasks = 0;
  let doneTasks = 0;
  let completedTasks = 0;
  for (const task of tasks) {
    if (ROOM_ACTIVE_TASK_STATUSES.has(task.status)) {
      activeTasks += 1;
    } else if (ROOM_TERMINAL_TASK_STATUSES.has(task.status)) {
      completedTasks += 1;
    }
    if (task.status === "working") workingTasks += 1;
    if (task.status === "waiting_owner") waitingOwnerTasks += 1;
    if (task.status === "blocked") blockedTasks += 1;
    if (task.status === "done") doneTasks += 1;
  }
  let openDecisions = 0;
  for (const decision of decisions) {
    if (decision.status === "open") openDecisions += 1;
  }
  return {
    totalTasks: tasks.length,
    activeTasks,
    workingTasks,
    waitingOwnerTasks,
    blockedTasks,
    doneTasks,
    completedTasks,
    openDecisions,
    totalDecisions: decisions.length,
  };
}

export function filterRoomTasks(
  tasks: ReadonlyArray<RoomTask>,
  filter: RoomTaskFilter,
): ReadonlyArray<RoomTask> {
  if (filter === "all") return tasks;
  if (filter === "active") {
    return tasks.filter((task) => ROOM_ACTIVE_TASK_STATUSES.has(task.status));
  }
  return tasks.filter((task) => ROOM_TERMINAL_TASK_STATUSES.has(task.status));
}

export function isTaskLeaseExpired(
  task: Pick<RoomTask, "leaseOwner" | "leaseExpiresAt">,
  nowMs: number,
): boolean {
  if (task.leaseOwner === null || task.leaseExpiresAt === null) return false;
  const expiresAtMs = Date.parse(task.leaseExpiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs;
}

export function sortRoomEventsDesc(
  events: ReadonlyArray<RoomTaskEvent>,
): ReadonlyArray<RoomTaskEvent> {
  return [...events].toSorted((left, right) => right.seq - left.seq);
}

export function extractEventSummary(event: RoomTaskEvent): string | null {
  const payload = event.payload;
  const taskRecord =
    typeof payload.task === "object" && payload.task !== null
      ? (payload.task as Record<string, unknown>)
      : null;
  const decisionRecord =
    typeof payload.decision === "object" && payload.decision !== null
      ? (payload.decision as Record<string, unknown>)
      : null;
  if (event.kind === "decision.created" || event.kind === "decision.answered") {
    const question = decisionRecord ? readStringProperty(decisionRecord, "question") : null;
    const answer = decisionRecord ? readStringProperty(decisionRecord, "answerText") : null;
    if (event.kind === "decision.answered" && answer !== null && question !== null) {
      return `${question} → ${answer}`;
    }
    return question ?? answer;
  }
  const title = taskRecord ? readStringProperty(taskRecord, "title") : null;
  const status = taskRecord ? readStringProperty(taskRecord, "status") : null;
  if (title !== null && status !== null) {
    return `${title} (${status})`;
  }
  return title;
}
