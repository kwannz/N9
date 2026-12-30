// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小命令替身隔离 WebSocket 运行时，验证 RoomLiveTaskStrip 空态/计数/只读提示与内联答复交互。
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RoomDecisionId,
  RoomId,
  RoomTaskId,
  TrimmedNonEmptyString,
  type RoomDecision,
  type RoomTask,
} from "@n9tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mockState = vi.hoisted(() => ({
  canWrite: true,
  tasks: [] as ReadonlyArray<RoomTask>,
  decisions: [] as ReadonlyArray<RoomDecision>,
  answeredCalls: [] as Array<unknown>,
}));

vi.mock(import("./roomTaskLedgerCommands"), () => {
  const makeCmd = (key: string) => ({
    __key: key,
    permissionAtom: () => Atom.make(mockState.canWrite),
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
        (value: unknown): Promise<AsyncResult.AsyncResult<unknown, unknown>> => {
          if (command.__key === "listTasks") {
            return Promise.resolve(
              AsyncResult.success({
                roomId: RoomId.make("room:1"),
                latestSeq: 1,
                tasks: mockState.tasks,
              }),
            );
          }
          if (command.__key === "listDecisions") {
            return Promise.resolve(
              AsyncResult.success({
                roomId: RoomId.make("room:1"),
                latestSeq: 1,
                decisions: mockState.decisions,
              }),
            );
          }
          if (command.__key === "answerDecision") {
            mockState.answeredCalls.push(value);
            mockState.decisions = [];
            return Promise.resolve(
              AsyncResult.success({ decision: null, task: null, replayed: false }),
            );
          }
          return Promise.resolve(AsyncResult.success({}));
        },
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { RoomLiveTaskStrip } from "./RoomLiveTaskStrip";

const envId = EnvironmentId.make("env:1");
const roomId = RoomId.make("room:1");

function makeTask(id: string, status: RoomTask["status"]): RoomTask {
  return {
    taskId: RoomTaskId.make(id),
    roomId,
    title: TrimmedNonEmptyString.make(`Task ${id}`),
    doneMeans: TrimmedNonEmptyString.make("Verified"),
    description: null,
    ownerMemberId: null,
    status,
    blockerReason: status === "blocked" ? "Waiting on spec" : null,
    deliverableSummary: null,
    deliverableRefs: [],
    leaseOwner: null,
    leaseExpiresAt: null,
    version: PositiveInt.make(1),
    lastEventId: null,
    createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
  };
}

function makeDecision(id: string, question = "Approve rollout?"): RoomDecision {
  return {
    decisionId: RoomDecisionId.make(id),
    roomId,
    taskId: RoomTaskId.make("rtask:1"),
    askerMemberId: null,
    question: TrimmedNonEmptyString.make(question),
    options: [TrimmedNonEmptyString.make("Ship now"), TrimmedNonEmptyString.make("Hold")],
    recommendedIndex: NonNegativeInt.make(0),
    status: "open",
    answerText: null,
    selectedOptionIndex: null,
    answeredBy: null,
    answeredAt: null,
    createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
  };
}

function setup() {
  mockState.canWrite = true;
  mockState.tasks = [];
  mockState.decisions = [];
  mockState.answeredCalls = [];
}

describe("RoomLiveTaskStrip", () => {
  it("renders a lightweight empty strip and opens the tasks tab on click", async () => {
    setup();
    const onOpenPanel = vi.fn();
    await using _screen = await render(
      <RoomLiveTaskStrip
        environmentId={envId}
        roomId={roomId}
        archived={false}
        onOpenPanel={onOpenPanel}
      />,
    );

    await expect
      .element(page.getByTestId("room-live-task-strip"))
      .toHaveAttribute("data-state", "empty");
    await userEvent.click(page.getByRole("button", { name: "Tasks & Decisions" }));
    expect(onOpenPanel).toHaveBeenCalledWith("tasks");
  });

  it("displays active, blocked, and Needs-you counts and supports opening decisions or inline quick answer", async () => {
    setup();
    mockState.tasks = [makeTask("rtask:1", "working"), makeTask("rtask:2", "blocked")];
    mockState.decisions = [makeDecision("rdec:1")];
    const onOpenPanel = vi.fn();

    await using _screen = await render(
      <RoomLiveTaskStrip
        environmentId={envId}
        roomId={roomId}
        archived={false}
        onOpenPanel={onOpenPanel}
      />,
    );

    const strip = page.getByTestId("room-live-task-strip");
    await expect.element(strip).toHaveAttribute("data-state", "active");
    await expect.element(strip.getByText("Needs you 1")).toBeVisible();
    await expect.element(strip.getByText("2 active tasks")).toBeVisible();
    await expect.element(strip.getByText("Blocked 1")).toBeVisible();

    await userEvent.click(page.getByTestId("room-live-strip-decisions-trigger"));
    expect(onOpenPanel).toHaveBeenCalledWith("decisions");

    await userEvent.click(page.getByRole("button", { name: "Answer now" }));
    await expect.element(page.getByText("Approve rollout?")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Approve recommended" }));
    await expect.poll(() => mockState.answeredCalls.length).toBe(1);
  });

  it("shows neutral Closed badge for failed/canceled-only tasks and shows read-only reason when connection lacks write scope", async () => {
    setup();
    mockState.canWrite = false;
    mockState.tasks = [makeTask("rtask:1", "failed"), makeTask("rtask:2", "canceled")];
    mockState.decisions = [makeDecision("rdec:ro", "Confirm read-only notice?")];

    await using _screen = await render(
      <RoomLiveTaskStrip
        environmentId={envId}
        roomId={roomId}
        archived={false}
        onOpenPanel={() => {}}
      />,
    );

    const strip = page.getByTestId("room-live-task-strip");
    await expect.element(strip.getByText("Closed 2")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Answer now" }));
    await expect
      .element(page.getByText("This connection has read-only access to the room task ledger."))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Approve recommended" })).toBeDisabled();
  });
});
