// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小查询与命令替身隔离 WebSocket 运行时，真实渲染注册后的 harness:room-tasks 扩展面板。
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import {
  BotId,
  BotTemplateId,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RoomDecisionId,
  RoomEventId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  RoomTaskId,
  RoomTaskLedgerError,
  ThreadId,
  TrimmedNonEmptyString,
  type RoomDecision,
  type RoomMember,
  type RoomTask,
  type RoomTaskEvent,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mockState = vi.hoisted(() => ({
  archivedAt: null as string | null,
  members: [] as ReadonlyArray<RoomMember>,
  tasks: [] as Array<RoomTask>,
  decisions: [] as Array<RoomDecision>,
  events: [] as Array<RoomTaskEvent>,
  latestSeq: 1,
  failNextAnswer: false,
  failNextUpdate: false,
}));

vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: (atom: { readonly __key?: string } | null) => ({
        data:
          atom === null
            ? null
            : {
                room: { id: RoomId.make("room:1"), archivedAt: mockState.archivedAt },
                members: mockState.members,
              },
        dataUpdatedAt: 0,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: atom !== null,
        refresh: () => {},
      }),
    }) as never,
);

vi.mock(
  import("../../components/rooms/roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        get: () => ({ __key: "room-get" }),
      },
    }) as never,
);

vi.mock(
  import("../../hooks/useSettings"),
  () =>
    ({
      useClientSettings: (selector?: (settings: { readonly timestampFormat: string }) => unknown) =>
        selector?.({ timestampFormat: "24-hour" }),
    }) as never,
);

vi.mock(import("../tasks/roomTaskLedgerCommands"), () => {
  const makeCmd = (key: string) => ({
    __key: key,
    permissionAtom: () => Atom.make(true),
  });
  return {
    roomTaskLedgerCommands: {
      listTasks: makeCmd("listTasks"),
      createTask: makeCmd("createTask"),
      updateTask: makeCmd("updateTask"),
      claimTask: makeCmd("claimTask"),
      listDecisions: makeCmd("listDecisions"),
      createDecision: makeCmd("createDecision"),
      answerDecision: makeCmd("answerDecision"),
    },
    subscribeRoomTaskLedgerChanged: () => () => {},
    notifyRoomTaskLedgerChanged: () => {},
  } as never;
});

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        (command: { readonly __key: string }) =>
        (raw: unknown): Promise<AsyncResult.AsyncResult<unknown, unknown>> => {
          const target = raw as { readonly input: Record<string, unknown> };
          if (command.__key === "listTasks") {
            return Promise.resolve(
              AsyncResult.success({
                roomId: RoomId.make("room:1"),
                latestSeq: mockState.latestSeq,
                tasks: [...mockState.tasks],
                events: [...mockState.events],
              }),
            );
          }
          if (command.__key === "listDecisions") {
            return Promise.resolve(
              AsyncResult.success({
                roomId: RoomId.make("room:1"),
                latestSeq: mockState.latestSeq,
                decisions: [...mockState.decisions],
              }),
            );
          }
          if (command.__key === "createTask") {
            mockState.latestSeq += 1;
            const created: RoomTask = {
              taskId: RoomTaskId.make(`rtask:${mockState.tasks.length + 1}`),
              roomId: RoomId.make("room:1"),
              title: TrimmedNonEmptyString.make(String(target.input.title)),
              doneMeans: TrimmedNonEmptyString.make(String(target.input.doneMeans)),
              description:
                typeof target.input.description === "string" ? target.input.description : null,
              ownerMemberId: null,
              status: "planned",
              blockerReason: null,
              deliverableSummary: null,
              deliverableRefs: [],
              leaseOwner: null,
              leaseExpiresAt: null,
              version: PositiveInt.make(1),
              lastEventId: RoomEventId.make(`revt:${mockState.latestSeq}`),
              createdAt: IsoDateTime.make("2026-01-01T00:10:00.000Z"),
              updatedAt: IsoDateTime.make("2026-01-01T00:10:00.000Z"),
            };
            mockState.tasks = [...mockState.tasks, created];
            mockState.events = [
              ...mockState.events,
              {
                eventId: RoomEventId.make(`revt:${mockState.latestSeq}`),
                roomId: RoomId.make("room:1"),
                taskId: created.taskId,
                seq: PositiveInt.make(mockState.latestSeq),
                kind: "task.created",
                actor: { kind: "human", name: TrimmedNonEmptyString.make("Owner") },
                payload: { task: { title: created.title, status: created.status } },
                idempotencyKey: null,
                createdAt: IsoDateTime.make("2026-01-01T00:10:00.000Z"),
              },
            ];
            return Promise.resolve(
              AsyncResult.success({ task: created, event: null, replayed: false }),
            );
          }
          if (command.__key === "updateTask") {
            if (mockState.failNextUpdate) {
              mockState.failNextUpdate = false;
              return Promise.resolve(
                AsyncResult.failure(
                  Cause.fail(
                    new RoomTaskLedgerError({
                      code: "LEASE_HELD",
                      message: "Task lease is held by another member.",
                      howToFix: "Wait for lease expiry or ask the owner to release it.",
                    }),
                  ),
                ),
              );
            }
            const taskId = String(target.input.taskId);
            mockState.tasks = mockState.tasks.map((task) =>
              task.taskId === taskId
                ? {
                    ...task,
                    status: (target.input.status as RoomTask["status"] | undefined) ?? task.status,
                    leaseOwner: target.input.releaseLease === true ? null : task.leaseOwner,
                    leaseExpiresAt: target.input.releaseLease === true ? null : task.leaseExpiresAt,
                    version: PositiveInt.make(task.version + 1),
                  }
                : task,
            );
            return Promise.resolve(
              AsyncResult.success({ task: null, event: null, replayed: false }),
            );
          }
          if (command.__key === "claimTask") {
            const taskId = String(target.input.taskId);
            const memberId = RoomMemberId.make(String(target.input.memberId));
            mockState.tasks = mockState.tasks.map((task) =>
              task.taskId === taskId
                ? {
                    ...task,
                    ownerMemberId: memberId,
                    leaseOwner: memberId,
                    leaseExpiresAt: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
                    status: task.status === "planned" ? "working" : task.status,
                    version: PositiveInt.make(task.version + 1),
                  }
                : task,
            );
            return Promise.resolve(
              AsyncResult.success({ task: null, event: null, replayed: false }),
            );
          }
          if (command.__key === "answerDecision") {
            if (mockState.failNextAnswer) {
              mockState.failNextAnswer = false;
              return Promise.resolve(
                AsyncResult.failure(
                  Cause.fail(
                    new RoomTaskLedgerError({
                      code: "DECISION_ALREADY_CLOSED",
                      message: "Decision is already closed.",
                      howToFix: "Refresh decisions before answering.",
                    }),
                  ),
                ),
              );
            }
            const decisionId = String(target.input.decisionId);
            let linkedTaskId: RoomTaskId | null = null;
            mockState.decisions = mockState.decisions.map((decision) => {
              if (decision.decisionId !== decisionId) return decision;
              linkedTaskId = decision.taskId;
              return {
                ...decision,
                status: "answered",
                selectedOptionIndex:
                  typeof target.input.selectedOptionIndex === "number"
                    ? NonNegativeInt.make(target.input.selectedOptionIndex)
                    : null,
                answerText:
                  typeof target.input.answerText === "string"
                    ? target.input.answerText
                    : (decision.options[0] ?? "Approved"),
                answeredBy: { kind: "human", name: TrimmedNonEmptyString.make("Owner") },
                answeredAt: IsoDateTime.make("2026-01-01T00:12:00.000Z"),
              };
            });
            if (linkedTaskId !== null) {
              mockState.tasks = mockState.tasks.map((task) =>
                task.taskId === linkedTaskId && task.status === "waiting_owner"
                  ? { ...task, status: "working", version: PositiveInt.make(task.version + 1) }
                  : task,
              );
            }
            return Promise.resolve(
              AsyncResult.success({ decision: null, task: null, replayed: false }),
            );
          }
          return Promise.resolve(AsyncResult.success({}));
        },
    }) as never,
);

import "~/index.css";
import { RightPanelExtensionHost } from "../../extensions/rightPanelRegistry";
import { registerDefaultHarnessExtensions } from "../index";
import { ROOM_TASK_LEDGER_EXTENSION_ID, roomTaskLedgerSurfaceId } from "./RoomTaskLedgerPanel";
import { render } from "../../../test/render";

const envId = EnvironmentId.make("env:1");
const roomId = RoomId.make("room:1");
const threadRef = scopeThreadRef(envId, ThreadId.make("thread:1"));

function setup() {
  registerDefaultHarnessExtensions();
  mockState.archivedAt = null;
  mockState.latestSeq = 2;
  mockState.failNextAnswer = false;
  mockState.failNextUpdate = false;
  mockState.members = [
    {
      roomId,
      memberId: RoomMemberId.make("rmi:coder"),
      kind: "bot",
      botId: BotId.make("bot:coder"),
      instanceId: RoomMemberInstanceId.make("rmi:coder"),
      templateId: BotTemplateId.make("tpl:coder"),
      pinnedVersion: 1,
      status: "active",
      folderAccess: { kind: "all_mounted" },
      threadId: ThreadId.make("thread:coder"),
      threads: [],
      name: "Coder",
      joinedAt: "2026-01-01T00:00:00.000Z",
    } as RoomMember,
  ];
  mockState.tasks = [
    {
      taskId: RoomTaskId.make("rtask:1"),
      roomId,
      title: TrimmedNonEmptyString.make("Wire task ledger UI"),
      doneMeans: TrimmedNonEmptyString.make("All browser tests pass"),
      description: null,
      ownerMemberId: RoomMemberId.make("rmi:coder"),
      status: "waiting_owner",
      blockerReason: null,
      deliverableSummary: null,
      deliverableRefs: [],
      leaseOwner: RoomMemberId.make("rmi:coder"),
      leaseExpiresAt: IsoDateTime.make("2026-01-01T00:05:00.000Z"),
      version: PositiveInt.make(1),
      lastEventId: RoomEventId.make("revt:1"),
      createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    },
    {
      taskId: RoomTaskId.make("rtask:2"),
      roomId,
      title: TrimmedNonEmptyString.make("Ship backend kernel"),
      doneMeans: TrimmedNonEmptyString.make("H033 green"),
      description: null,
      ownerMemberId: RoomMemberId.make("rmi:coder"),
      status: "done",
      blockerReason: null,
      deliverableSummary: "Merged in Phase 2A",
      deliverableRefs: [],
      leaseOwner: null,
      leaseExpiresAt: null,
      version: PositiveInt.make(2),
      lastEventId: RoomEventId.make("revt:2"),
      createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      updatedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
    },
  ];
  mockState.decisions = [
    {
      decisionId: RoomDecisionId.make("rdec:1"),
      roomId,
      taskId: RoomTaskId.make("rtask:1"),
      askerMemberId: RoomMemberId.make("rmi:coder"),
      question: TrimmedNonEmptyString.make("Include inline answer on single decision?"),
      options: [
        TrimmedNonEmptyString.make("Yes, expand inline"),
        TrimmedNonEmptyString.make("Panel only"),
      ],
      recommendedIndex: NonNegativeInt.make(0),
      status: "open",
      answerText: null,
      selectedOptionIndex: null,
      answeredBy: null,
      answeredAt: null,
      createdAt: IsoDateTime.make("2026-01-01T00:02:00.000Z"),
      updatedAt: IsoDateTime.make("2026-01-01T00:02:00.000Z"),
    },
  ];
  mockState.events = [
    {
      eventId: RoomEventId.make("revt:1"),
      roomId,
      taskId: RoomTaskId.make("rtask:1"),
      seq: PositiveInt.make(1),
      kind: "task.created",
      actor: { kind: "human", name: TrimmedNonEmptyString.make("Owner") },
      payload: { task: { title: "Wire task ledger UI", status: "planned" } },
      idempotencyKey: null,
      createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    },
    {
      eventId: RoomEventId.make("revt:2"),
      roomId,
      taskId: RoomTaskId.make("rtask:1"),
      seq: PositiveInt.make(2),
      kind: "decision.created",
      actor: {
        kind: "bot",
        memberId: RoomMemberId.make("rmi:coder"),
        name: TrimmedNonEmptyString.make("Coder"),
      },
      payload: { decision: { question: "Include inline answer on single decision?" } },
      idempotencyKey: null,
      createdAt: IsoDateTime.make("2026-01-01T00:02:00.000Z"),
    },
  ];
}

describe("RoomTaskLedgerPanel", () => {
  it("renders a graceful empty state when roomId param is missing", async () => {
    setup();
    await using _screen = await render(
      <RightPanelExtensionHost
        surface={{
          id: "ext:harness:room-tasks:empty",
          kind: "extension",
          extensionId: ROOM_TASK_LEDGER_EXTENSION_ID,
          title: "Tasks & Decisions",
          params: {},
        }}
        threadRef={threadRef}
        environmentId={envId}
        visible
        onClose={() => {}}
      />,
    );

    await expect.element(page.getByTestId("room-task-ledger-empty-params")).toBeVisible();
    await expect.element(page.getByText("No room selected.")).toBeVisible();
  });

  it("creates tasks, filters by status, answers decisions to resume waiting_owner tasks, and renders events", async () => {
    setup();
    await using _screen = await render(
      <RightPanelExtensionHost
        surface={{
          id: roomTaskLedgerSurfaceId(roomId),
          kind: "extension",
          extensionId: ROOM_TASK_LEDGER_EXTENSION_ID,
          title: "Tasks & Decisions",
          params: { environmentId: envId, roomId, focus: "decisions" },
        }}
        threadRef={threadRef}
        environmentId={envId}
        visible
        onClose={() => {}}
      />,
    );

    await expect.element(page.getByTestId("room-task-ledger-panel")).toBeVisible();
    await expect
      .element(page.getByTestId("room-task-item-rtask:1"))
      .toHaveAttribute("data-task-status", "waiting_owner");
    await expect.element(page.getByTestId("room-task-event-revt:2")).toBeVisible();
    await expect.element(page.getByText("Merged in Phase 2A")).toBeVisible();

    // Answer the open decision card and verify linked task resumes to working.
    await userEvent.click(page.getByRole("button", { name: "Approve recommended" }));
    await expect
      .element(page.getByTestId("room-task-item-rtask:1"))
      .toHaveAttribute("data-task-status", "working");
    await expect.element(page.getByText("No pending decisions.")).toBeVisible();

    // Create a new task via the inline form.
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    await userEvent.type(page.getByLabelText("Task title"), "Verify i18n keys");
    await userEvent.type(page.getByLabelText("Done means"), "i18n:check passes");
    await userEvent.click(page.getByRole("button", { name: "Create task" }));
    await expect.element(page.getByText("Verify i18n keys")).toBeVisible();

    // Filter tasks to Completed only.
    await userEvent.click(page.getByTestId("room-task-filter-completed"));
    await expect.element(page.getByTestId("room-task-item-rtask:2")).toBeVisible();
    expect(page.getByTestId("room-task-item-rtask:1").elements()).toHaveLength(0);

    // Filter back to Active and release/claim lease, then complete rtask:1.
    await userEvent.click(page.getByTestId("room-task-filter-active"));
    const firstTask = page.getByTestId("room-task-item-rtask:1");
    await userEvent.click(firstTask.getByRole("button", { name: "Release lease" }));
    await expect.element(firstTask.getByRole("button", { name: "Claim" })).toBeVisible();
    await userEvent.click(firstTask.getByRole("button", { name: "Claim" }));
    await expect.element(firstTask.getByText("Owner: You")).toBeVisible();
    await userEvent.click(firstTask.getByRole("button", { name: "Complete" }));
    await expect.element(page.getByTestId("room-task-item-rtask:1")).not.toBeInTheDocument();
  });

  it("disables all write actions when archived and unlocks automatically once the room is restored", async () => {
    setup();
    mockState.archivedAt = "2026-01-02T00:00:00.000Z";
    const renderPanel = (extraParams: Record<string, string> = { archived: "true" }) => (
      <RightPanelExtensionHost
        surface={{
          id: roomTaskLedgerSurfaceId(roomId),
          kind: "extension",
          extensionId: ROOM_TASK_LEDGER_EXTENSION_ID,
          title: "Tasks & Decisions",
          params: { environmentId: envId, roomId, ...extraParams },
        }}
        threadRef={threadRef}
        environmentId={envId}
        visible
        onClose={() => {}}
      />
    );
    await using screen = await render(renderPanel({ archived: "true" }));

    await expect.element(page.getByTestId("room-task-ledger-readonly-banner")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "New task" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Approve recommended" })).toBeDisabled();

    // Even with stale persisted params.archived="true", live roomQuery.data.room.archivedAt === null unlocks writes.
    mockState.archivedAt = null;
    await screen.rerender(renderPanel({ archived: "true" }));
    expect(page.getByTestId("room-task-ledger-readonly-banner").elements()).toHaveLength(0);
    await expect.element(page.getByRole("button", { name: "New task" })).toBeEnabled();
    await expect.element(page.getByRole("button", { name: "Approve recommended" })).toBeEnabled();

    // Explicit params.readOnly="true" still keeps the panel read-only.
    await screen.rerender(renderPanel({ readOnly: "true" }));
    await expect.element(page.getByTestId("room-task-ledger-readonly-banner")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "New task" })).toBeDisabled();
  });

  it("shows decision errors only inside the card and clears task mutation errors on Refresh or Dismiss", async () => {
    setup();
    mockState.failNextAnswer = true;
    mockState.failNextUpdate = true;

    await using _screen = await render(
      <RightPanelExtensionHost
        surface={{
          id: roomTaskLedgerSurfaceId(roomId),
          kind: "extension",
          extensionId: ROOM_TASK_LEDGER_EXTENSION_ID,
          title: "Tasks & Decisions",
          params: { environmentId: envId, roomId },
        }}
        threadRef={threadRef}
        environmentId={envId}
        visible
        onClose={() => {}}
      />,
    );

    // Decision answer failure must appear only inside RoomDecisionCard (not duplicated in top panel error banner).
    await userEvent.click(page.getByRole("button", { name: "Approve recommended" }));
    await expect.element(page.getByText("Decision is already closed.")).toBeVisible();
    expect(page.getByTestId("room-task-ledger-error").elements()).toHaveLength(0);

    // Task update failure appears in top panel error banner and can be cleared by Refresh.
    const firstTask = page.getByTestId("room-task-item-rtask:1");
    await userEvent.click(firstTask.getByRole("button", { name: "Complete" }));
    await expect.element(page.getByTestId("room-task-ledger-error")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Refresh task ledger" }));
    expect(page.getByTestId("room-task-ledger-error").elements()).toHaveLength(0);
  });
});
