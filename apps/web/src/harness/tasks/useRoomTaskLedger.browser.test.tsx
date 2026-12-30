// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小命令替身隔离 WebSocket 运行时，验证 useRoomTaskLedger 作用域切换防竞态、ABA 并发写锁、写后刷新锁覆盖、异常恢复、VERSION_CONFLICT 与归档只读。
// 职责：验证 useRoomTaskLedger 的房间作用域切换防竞态、A->B->A 写锁隔离、写锁覆盖至 refresh 完成、异常恢复、VERSION_CONFLICT 提示与已归档房间只读保护。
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
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
  notified: [] as Array<{ readonly environmentId: string; readonly roomId: string }>,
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
    notifyRoomTaskLedgerChanged: (environmentId: string, roomId: string) => {
      mockState.notified.push({ environmentId, roomId });
    },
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
      <div data-testid="mutating">{String(ledger.mutating)}</div>
      <div data-testid="readonly">{String(ledger.isReadOnly)}</div>
      <div data-testid="conflict">{String(ledger.mutationError?.isVersionConflict ?? false)}</div>
      <div data-testid="error-fix">{ledger.mutationError?.howToFix ?? ""}</div>
      <div data-testid="error-msg">{ledger.mutationError?.message ?? ""}</div>
      <button
        type="button"
        onClick={() => {
          void ledger.createTask({
            title: TrimmedNonEmptyString.make("Single Task"),
            doneMeans: TrimmedNonEmptyString.make("Once"),
          });
        }}
      >
        Single create
      </button>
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
  mockState.notified = [];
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

  it("holds write lock and mutating through post-mutation refresh to prevent stale expectedVersion writes", async () => {
    setup();
    const pendingCreate = createDeferred<AsyncResult.AsyncResult<unknown, unknown>>();
    const postMutationRefresh = createDeferred<AsyncResult.AsyncResult<unknown, unknown>>();
    let listCalls = 0;
    mockState.listTasksImpl = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve(
          AsyncResult.success({ roomId: roomA, latestSeq: 0, tasks: [], events: [] }),
        );
      }
      return postMutationRefresh.promise;
    };
    mockState.createTaskImpl = () => pendingCreate.promise;

    await using _screen = await render(<Harness roomId={roomA} />);
    await userEvent.click(page.getByRole("button", { name: "Double create" }));

    expect(mockState.calls.filter((call) => call.command === "createTask")).toHaveLength(1);
    await expect.element(page.getByTestId("mutating")).toHaveTextContent("true");

    // Resolve createTask, but hold the follow-up refresh: lock and mutating must remain active.
    pendingCreate.resolve(
      AsyncResult.success({
        task: makeTask(roomA, "rtask:new", "Double Click Task"),
        event: null,
        replayed: false,
      }),
    );
    await expect.poll(() => listCalls).toBe(2);
    await expect.element(page.getByTestId("mutating")).toHaveTextContent("true");

    // Follow-up mutation click while refresh is still in flight must be blocked.
    await userEvent.click(page.getByRole("button", { name: "Single create" }));
    expect(mockState.calls.filter((call) => call.command === "createTask")).toHaveLength(1);

    // Once post-mutation refresh settles, mutating clears and lock releases.
    postMutationRefresh.resolve(
      AsyncResult.success({
        roomId: roomA,
        latestSeq: 1,
        tasks: [makeTask(roomA, "rtask:new", "Double Click Task")],
        events: [],
      }),
    );
    await expect.element(page.getByTestId("mutating")).toHaveTextContent("false");
    await expect.element(page.getByTestId("task-titles")).toHaveTextContent("Double Click Task");
  });

  it("prevents A->B->A ABA lock clobbering and notifies original room when a switched-away write commits", async () => {
    setup();
    const m1Deferred = createDeferred<AsyncResult.AsyncResult<unknown, unknown>>();
    const m2Deferred = createDeferred<AsyncResult.AsyncResult<unknown, unknown>>();
    let createCount = 0;
    mockState.createTaskImpl = () => {
      createCount += 1;
      return createCount === 1 ? m1Deferred.promise : m2Deferred.promise;
    };

    await using screen = await render(<Harness roomId={roomA} />);
    // Start M1 on Room A.
    await userEvent.click(page.getByRole("button", { name: "Single create" }));
    expect(createCount).toBe(1);

    // Switch A -> B -> A and start M2 on Room A.
    await screen.rerender(<Harness roomId={roomB} />);
    await screen.rerender(<Harness roomId={roomA} />);
    await userEvent.click(page.getByRole("button", { name: "Single create" }));
    expect(createCount).toBe(2);
    await expect.element(page.getByTestId("mutating")).toHaveTextContent("true");

    // Stale M1 completes now: must NOT clear M2's lock or mutating, and MUST still notify Room A.
    m1Deferred.resolve(
      AsyncResult.success({
        task: makeTask(roomA, "rtask:m1", "M1 Task"),
        event: null,
        replayed: false,
      }),
    );
    await expect.poll(() => mockState.notified.length).toBe(1);
    expect(mockState.notified[0]).toEqual({ environmentId: envId, roomId: roomA });
    await expect.element(page.getByTestId("mutating")).toHaveTextContent("true");

    // While M2 is still active, a 3rd create attempt must stay blocked by M2's lock.
    await userEvent.click(page.getByRole("button", { name: "Single create" }));
    expect(createCount).toBe(2);

    // Now finish M2 cleanly.
    m2Deferred.resolve(
      AsyncResult.success({
        task: makeTask(roomA, "rtask:m2", "M2 Task"),
        event: null,
        replayed: false,
      }),
    );
    await expect.element(page.getByTestId("mutating")).toHaveTextContent("false");
  });

  it("notifies original room when server write commits after switching to another room", async () => {
    setup();
    const pendingWrite = createDeferred<AsyncResult.AsyncResult<unknown, unknown>>();
    mockState.createTaskImpl = () => pendingWrite.promise;

    await using screen = await render(<Harness roomId={roomA} />);
    await userEvent.click(page.getByRole("button", { name: "Single create" }));
    await screen.rerender(<Harness roomId={roomB} />);

    pendingWrite.resolve(
      AsyncResult.success({
        task: makeTask(roomA, "rtask:a", "Committed In A"),
        event: null,
        replayed: false,
      }),
    );
    await expect.poll(() => mockState.notified.length).toBe(1);
    expect(mockState.notified[0]).toEqual({ environmentId: envId, roomId: roomA });
    await expect.element(page.getByTestId("mutating")).toHaveTextContent("false");
  });

  it("recovers mutating state cleanly when a command promise rejects unexpectedly", async () => {
    setup();
    mockState.updateTaskImpl = () => Promise.reject(new Error("Transport crashed"));

    await using _screen = await render(<Harness roomId={roomA} />);
    await userEvent.click(page.getByRole("button", { name: "Trigger conflict" }));

    await expect.element(page.getByTestId("mutating")).toHaveTextContent("false");
    await expect.element(page.getByTestId("error-msg")).toHaveTextContent("Transport crashed");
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
