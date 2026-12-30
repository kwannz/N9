// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小命令替身隔离 WebSocket 运行时，验证 useRoomTaskLedger 作用域切换防竞态、并发写锁、VERSION_CONFLICT 与归档只读。
// 职责：验证 useRoomTaskLedger 的房间作用域切换防竞态、写锁防同帧双发、VERSION_CONFLICT 提示与已归档房间只读保护。
import {
  EnvironmentId,
  IsoDateTime,
  PositiveInt,
  RoomId,
  RoomTaskId,
  RoomTaskLedgerError,
  TrimmedNonEmptyString,
  type RoomTask,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const mockState = vi.hoisted(() => ({
  canWrite: true,
  listTasksImpl: (_input: unknown): Promise<AsyncResult.AsyncResult<unknown, unknown>> =>
    Promise.resolve(AsyncResult.success({ roomId: "room:a", latestSeq: 0, tasks: [], events: [] })),
  listDecisionsImpl: (_input: unknown): Promise<AsyncResult.AsyncResult<unknown, unknown>> =>
    Promise.resolve(AsyncResult.success({ roomId: "room:a", latestSeq: 0, decisions: [] })),
  createTaskImpl: (_input: unknown): Promise<AsyncResult.AsyncResult<unknown, unknown>> =>
    Promise.resolve(AsyncResult.success({ task: null, event: null, replayed: false })),
  updateTaskImpl: (_input: unknown): Promise<AsyncResult.AsyncResult<unknown, unknown>> =>
    Promise.resolve(AsyncResult.success({ task: null, event: null, replayed: false })),
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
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
          mockState.calls.push({ command: command.__key, value });
          if (command.__key === "listTasks") return mockState.listTasksImpl(value);
          if (command.__key === "listDecisions") return mockState.listDecisionsImpl(value);
          if (command.__key === "createTask") return mockState.createTaskImpl(value);
          if (command.__key === "updateTask") return mockState.updateTaskImpl(value);
          return Promise.resolve(AsyncResult.success({}));
        },
    }) as never,
);

import { render } from "../../../test/render";
import { useRoomTaskLedger } from "./useRoomTaskLedger";

const envId = EnvironmentId.make("env:1");
const roomA = RoomId.make("room:a");
const roomB = RoomId.make("room:b");

function makeTask(roomId: RoomId, id: string, title: string, version = 1): RoomTask {
  return {
    taskId: RoomTaskId.make(id),
    roomId,
    title: TrimmedNonEmptyString.make(title),
    doneMeans: TrimmedNonEmptyString.make("Done"),
    description: null,
    ownerMemberId: null,
    status: "planned",
    blockerReason: null,
    deliverableSummary: null,
    deliverableRefs: [],
    leaseOwner: null,
    leaseExpiresAt: null,
    version: PositiveInt.make(version),
    lastEventId: null,
    createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
  };
}

function Harness(props: { readonly roomId: RoomId; readonly archived?: boolean }) {
  const ledger = useRoomTaskLedger({
    environmentId: envId,
    roomId: props.roomId,
    archived: props.archived,
  });
  return (
    <div>
      <div data-testid="task-titles">{ledger.tasks.map((task) => task.title).join(",")}</div>
      <div data-testid="readonly">{String(ledger.isReadOnly)}</div>
      <div data-testid="conflict">{String(ledger.mutationError?.isVersionConflict ?? false)}</div>
      <div data-testid="error-fix">{ledger.mutationError?.howToFix ?? ""}</div>
      <button
        type="button"
        onClick={() => {
          void ledger.createTask({
            title: TrimmedNonEmptyString.make("Double Click Task"),
            doneMeans: TrimmedNonEmptyString.make("Once"),
          });
          void ledger.createTask({
            title: TrimmedNonEmptyString.make("Double Click Task"),
            doneMeans: TrimmedNonEmptyString.make("Once"),
          });
        }}
      >
        Double create
      </button>
      <button
        type="button"
        onClick={() => {
          void ledger.updateTask({
            taskId: RoomTaskId.make("rtask:1"),
            expectedVersion: PositiveInt.make(1),
            status: "working",
          });
        }}
      >
        Trigger conflict
      </button>
    </div>
  );
}

function setup() {
  mockState.canWrite = true;
  mockState.calls = [];
  mockState.listTasksImpl = () =>
    Promise.resolve(AsyncResult.success({ roomId: roomA, latestSeq: 0, tasks: [], events: [] }));
  mockState.listDecisionsImpl = () =>
    Promise.resolve(AsyncResult.success({ roomId: roomA, latestSeq: 0, decisions: [] }));
  mockState.createTaskImpl = () =>
    Promise.resolve(
      AsyncResult.success({
        task: makeTask(roomA, "rtask:new", "Double Click Task"),
        event: null,
        replayed: false,
      }),
    );
  mockState.updateTaskImpl = () =>
    Promise.resolve(AsyncResult.success({ task: null, event: null, replayed: false }));
}

describe("useRoomTaskLedger", () => {
  it("isolates room state on scope switch and ignores stale responses from the previous room", async () => {
    setup();
    const roomADeferred = createDeferred<AsyncResult.AsyncResult<unknown, unknown>>();
    mockState.listTasksImpl = (raw) => {
      const target = raw as { readonly input: { readonly roomId: RoomId } };
      if (target.input.roomId === roomA) return roomADeferred.promise;
      return Promise.resolve(
        AsyncResult.success({
          roomId: roomB,
          latestSeq: 2,
          tasks: [makeTask(roomB, "rtask:b", "Room B Task")],
          events: [],
        }),
      );
    };

    await using screen = await render(<Harness roomId={roomA} />);
    await screen.rerender(<Harness roomId={roomB} />);

    await expect.element(page.getByTestId("task-titles")).toHaveTextContent("Room B Task");

    // Late response from Room A must be ignored and never overwrite Room B.
    roomADeferred.resolve(
      AsyncResult.success({
        roomId: roomA,
        latestSeq: 1,
        tasks: [makeTask(roomA, "rtask:a", "Stale Room A Task")],
        events: [],
      }),
    );
    await expect.element(page.getByTestId("task-titles")).toHaveTextContent("Room B Task");
  });

  it("blocks same-frame duplicate mutations via write lock", async () => {
    setup();
    const pendingCreate = createDeferred<AsyncResult.AsyncResult<unknown, unknown>>();
    mockState.createTaskImpl = () => pendingCreate.promise;

    await using _screen = await render(<Harness roomId={roomA} />);
    await userEvent.click(page.getByRole("button", { name: "Double create" }));

    expect(mockState.calls.filter((call) => call.command === "createTask")).toHaveLength(1);
    pendingCreate.resolve(
      AsyncResult.success({
        task: makeTask(roomA, "rtask:new", "Double Click Task"),
        event: null,
        replayed: false,
      }),
    );
    await expect
      .poll(() => mockState.calls.filter((call) => call.command === "listTasks").length)
      .toBeGreaterThanOrEqual(2);
  });

  it("surfaces VERSION_CONFLICT with howToFix and blocks mutations on archived rooms", async () => {
    setup();
    mockState.updateTaskImpl = () =>
      Promise.resolve(
        AsyncResult.failure(
          Cause.fail(
            new RoomTaskLedgerError({
              code: "VERSION_CONFLICT",
              message: "Version mismatch",
              howToFix: "Refresh and retry with version 2.",
              currentVersion: PositiveInt.make(2),
            }),
          ),
        ),
      );

    await using screen = await render(<Harness roomId={roomA} archived={false} />);
    await userEvent.click(page.getByRole("button", { name: "Trigger conflict" }));
    await expect.element(page.getByTestId("conflict")).toHaveTextContent("true");
    await expect
      .element(page.getByTestId("error-fix"))
      .toHaveTextContent("Refresh and retry with version 2.");

    mockState.calls = [];
    await screen.rerender(<Harness roomId={roomA} archived />);
    await expect.element(page.getByTestId("readonly")).toHaveTextContent("true");
    await userEvent.click(page.getByRole("button", { name: "Double create" }));
    expect(mockState.calls.filter((call) => call.command === "createTask")).toHaveLength(0);
    await expect
      .element(page.getByTestId("error-fix"))
      .toHaveTextContent("Restore the room before modifying tasks or answering decisions.");
  });
});
