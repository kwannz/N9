import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RoomDecisionId,
  RoomEventId,
  RoomId,
  RoomMemberId,
  RoomTaskId,
  RoomTaskLedgerError,
  TrimmedNonEmptyString,
  type RoomDecision,
  type RoomTask,
  type RoomTaskEvent,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  archivedRoomLedgerFailure,
  buildDecisionOptionEntries,
  extractEventSummary,
  extractRoomTaskLedgerError,
  filterRoomTasks,
  isTaskLeaseExpired,
  settleAsync,
  sortRoomEventsDesc,
  summarizeRoomTaskLedger,
} from "./roomTaskLedger.logic";

const roomId = RoomId.make("room:1");

function makeTask(id: string, overrides: Partial<RoomTask> = {}): RoomTask {
  return {
    taskId: RoomTaskId.make(id),
    roomId,
    title: TrimmedNonEmptyString.make(`Task ${id}`),
    doneMeans: TrimmedNonEmptyString.make("Tests pass"),
    description: null,
    ownerMemberId: null,
    status: "planned",
    blockerReason: null,
    deliverableSummary: null,
    deliverableRefs: [],
    leaseOwner: null,
    leaseExpiresAt: null,
    version: PositiveInt.make(1),
    lastEventId: null,
    createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function makeDecision(id: string, overrides: Partial<RoomDecision> = {}): RoomDecision {
  return {
    decisionId: RoomDecisionId.make(id),
    roomId,
    taskId: null,
    askerMemberId: null,
    question: TrimmedNonEmptyString.make(`Decision ${id}?`),
    options: [TrimmedNonEmptyString.make("Option A"), TrimmedNonEmptyString.make("Option B")],
    recommendedIndex: NonNegativeInt.make(0),
    status: "open",
    answerText: null,
    selectedOptionIndex: null,
    answeredBy: null,
    answeredAt: null,
    createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

describe("roomTaskLedger.logic", () => {
  it("extracts RoomTaskLedgerError details including VERSION_CONFLICT and howToFix", () => {
    const error = new RoomTaskLedgerError({
      code: "VERSION_CONFLICT",
      message: "Task version conflict",
      howToFix: "Refresh and retry with version 3.",
      currentVersion: PositiveInt.make(3),
    });
    const extracted = extractRoomTaskLedgerError(AsyncResult.failure(Cause.fail(error)));
    expect(extracted).toEqual({
      code: "VERSION_CONFLICT",
      message: "Task version conflict",
      howToFix: "Refresh and retry with version 3.",
      currentVersion: 3,
      isVersionConflict: true,
      isArchived: false,
    });
    expect(extractRoomTaskLedgerError(AsyncResult.success({ ok: true }))).toBeNull();
  });

  it("produces an archived read-only failure", () => {
    const failure = archivedRoomLedgerFailure();
    expect(failure.code).toBe("ROOM_ARCHIVED");
    expect(failure.isArchived).toBe(true);
    expect(failure.howToFix).toBeTruthy();
  });

  it("summarizes and filters active vs completed tasks and open decisions", () => {
    const tasks = [
      makeTask("rtask:1", { status: "working" }),
      makeTask("rtask:2", { status: "blocked" }),
      makeTask("rtask:3", { status: "waiting_owner" }),
      makeTask("rtask:4", { status: "done" }),
      makeTask("rtask:5", { status: "canceled" }),
    ];
    const decisions = [
      makeDecision("rdec:1", { status: "open" }),
      makeDecision("rdec:2", { status: "answered" }),
    ];

    expect(summarizeRoomTaskLedger(tasks, decisions)).toEqual({
      totalTasks: 5,
      activeTasks: 3,
      workingTasks: 1,
      waitingOwnerTasks: 1,
      blockedTasks: 1,
      doneTasks: 1,
      completedTasks: 2,
      openDecisions: 1,
      totalDecisions: 2,
    });
    expect(filterRoomTasks(tasks, "all")).toHaveLength(5);
    expect(filterRoomTasks(tasks, "active").map((t) => t.taskId)).toEqual([
      "rtask:1",
      "rtask:2",
      "rtask:3",
    ]);
    expect(filterRoomTasks(tasks, "completed").map((t) => t.taskId)).toEqual([
      "rtask:4",
      "rtask:5",
    ]);
  });

  it("detects expired leases and sorts events newest-first", () => {
    const nowMs = Date.parse("2026-01-01T00:15:00.000Z");
    expect(
      isTaskLeaseExpired(
        {
          leaseOwner: RoomMemberId.make("rmi:bot"),
          leaseExpiresAt: IsoDateTime.make("2026-01-01T00:10:00.000Z"),
        },
        nowMs,
      ),
    ).toBe(true);
    expect(
      isTaskLeaseExpired(
        {
          leaseOwner: RoomMemberId.make("rmi:bot"),
          leaseExpiresAt: IsoDateTime.make("2026-01-01T00:30:00.000Z"),
        },
        nowMs,
      ),
    ).toBe(false);

    const events: ReadonlyArray<RoomTaskEvent> = [
      {
        eventId: RoomEventId.make("revt:1"),
        roomId,
        taskId: RoomTaskId.make("rtask:1"),
        seq: PositiveInt.make(1),
        kind: "task.created",
        actor: { kind: "human", name: TrimmedNonEmptyString.make("You") },
        payload: { task: { title: "Ship UI", status: "planned" } },
        idempotencyKey: null,
        createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      },
      {
        eventId: RoomEventId.make("revt:2"),
        roomId,
        taskId: RoomTaskId.make("rtask:1"),
        seq: PositiveInt.make(2),
        kind: "decision.answered",
        actor: { kind: "human", name: TrimmedNonEmptyString.make("You") },
        payload: { decision: { question: "Use SQLite?", answerText: "Yes" } },
        idempotencyKey: null,
        createdAt: IsoDateTime.make("2026-01-01T00:05:00.000Z"),
      },
    ];
    const sorted = sortRoomEventsDesc(events);
    expect(sorted.map((event) => event.seq)).toEqual([2, 1]);
    expect(extractEventSummary(sorted[0]!)).toBe("Use SQLite? → Yes");
    expect(extractEventSummary(sorted[1]!)).toBe("Ship UI (planned)");
  });

  it("assigns distinct keys for duplicate option text and settles rejected promises safely", async () => {
    const entries = buildDecisionOptionEntries("rdec:dup", ["Repeat", "Repeat"]);
    expect(entries.map((entry) => entry.key)).toEqual([
      "rdec:dup:opt:0:Repeat",
      "rdec:dup:opt:1:Repeat",
    ]);
    expect(entries.map((entry) => entry.optionIndex)).toEqual([0, 1]);

    const ok = await settleAsync(async () => 42);
    expect(ok).toEqual({ ok: true, value: 42 });
    const failed = await settleAsync(async () => Promise.reject(new Error("boom")));
    expect(failed.ok).toBe(false);
  });
});
