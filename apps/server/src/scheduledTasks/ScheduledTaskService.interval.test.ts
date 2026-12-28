import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { RoomError, type RoomPostMessageInput, ScheduledTaskUpsertInput } from "@n9tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import F013_ScheduledTaskRoomTarget from "../persistence/ForkMigrations/F013_ScheduledTaskRoomTarget.ts";
import * as RoomService from "../rooms/RoomService.ts";

afterEach(() => vi.unstubAllEnvs());

const dependencies = Layer.mergeAll(
  NodeCrypto.layer,
  Scheduler.layer,
  ManagedPolicy.layerTest(),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: () => Effect.die("synthetic dispatch failure"),
    isNonGitProject: () => Effect.succeed(false),
  }),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
  }),
  Layer.mock(ThreadManagementService.ThreadManagementService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
);
const serviceLayer = ScheduledTaskService.layer.pipe(Layer.provide(dependencies));
const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const input = {
  commandId: "interval-duration",
  title: "Interval review",
  prompt: "Review the open pull requests.",
  enabled: true,
  projectId: "project-interval-duration",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

it.effect.each([
  {
    zone: "America/New_York",
    from: "2026-03-08T06:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-03-08T08:30:00.000Z",
  },
  {
    zone: "America/New_York",
    from: "2026-11-01T05:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-11-01T07:30:00.000Z",
  },
] as const)("persists elapsed interval $zone from $from", ({ zone, from, everyMs, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", zone);
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({ ...input, schedule: { type: "interval", everyMs } });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);

      const paused = yield* service.setEnabled({ id: created.task.id, enabled: false });
      expect(paused.task.nextRunAt).toBeNull();
      const resumed = yield* service.setEnabled({ id: created.task.id, enabled: true });
      expect(resumed.task.nextRunAt).toBe(expected);

      // Exercise completion rescheduling without starting any provider process.
      const completed = yield* service.runNow({ id: created.task.id });
      expect(completed.task.lastRunStatus).toBe("failed");
      expect(completed.threadId).toBeNull();
      expect(completed.task.runCount).toBe(1);
      expect(completed.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(
    // Keep the real scheduler parked while exercising finite service actions.
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect.each([
  { from: "2026-03-07T23:30:00.000Z", expected: "2026-03-08T13:00:00.000Z" },
  { from: "2026-10-31T23:30:00.000Z", expected: "2026-11-01T14:00:00.000Z" },
] as const)("keeps fixed-time schedules on the local calendar from $from", ({ from, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "America/New_York");
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

// Each launch takes two minutes, so a manual run can start before the run time and end after it.
const slowLaunchLayer = ScheduledTaskService.layer.pipe(
  Layer.provide(
    Layer.merge(
      dependencies,
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: () => TestClock.adjust("2 minutes").pipe(Effect.andThen(Effect.die("synthetic"))),
      }),
    ),
  ),
);

it.effect("runs a one-time schedule once and rejects past times", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.schedule).toEqual({ type: "once", runAt: "2026-11-01T08:00:00.000Z" });
      expect(created.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      // A manual run that starts before the time keeps the scheduled run, even if it ends after.
      const early = yield* service.runNow({ id: created.task.id });
      expect(early.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      const due = yield* service.runNow({ id: created.task.id });
      expect(due.task.nextRunAt).toBeNull();
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBeNull();

      yield* service.setEnabled({ id: created.task.id, enabled: false });
      const resumed = yield* service
        .setEnabled({ id: created.task.id, enabled: true })
        .pipe(Effect.flip);
      expect(resumed.message).toBe("The run time has passed. Pick a time in the future.");

      const past = yield* service
        .upsert({ ...decoded, commandId: undefined, title: "Late" })
        .pipe(Effect.flip);
      expect(past.message).toBe("The run time has passed. Pick a time in the future.");
    }).pipe(Effect.provide(slowLaunchLayer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("starts a timed run only after its gate script exits 0", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gateExit = yield* Ref.make(1);
    const gateCwds = yield* Queue.unbounded<string | undefined>();
    const launched = yield* Deferred.make<void>();
    const gatedLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Deferred.succeed(launched, undefined).pipe(Effect.andThen(Effect.die("synthetic"))),
          }),
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: ({ cwd }) =>
              Queue.offer(gateCwds, cwd).pipe(
                Effect.andThen(Ref.get(gateExit)),
                Effect.map((code) => ({ code, timedOut: false }) as never),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "test -f ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      const skipped = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("66 seconds");
      expect(yield* Queue.take(gateCwds)).toBe("/repo");
      yield* Fiber.join(skipped);
      expect(yield* Deferred.isDone(launched)).toBe(false);
      expect((yield* service.list()).tasks[0]?.lastRunStatus).toBe("never");

      yield* Ref.set(gateExit, 0);
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(launched);
    }).pipe(Effect.provide(gatedLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { worktreePath: "/worktree", expected: "/worktree" },
  { worktreePath: null, expected: "/project" },
  { worktreePath: "/cleaned-up", expected: "/project" },
])(
  "checks a bound thread's gate script in $expected when its worktree is $worktreePath",
  ({ worktreePath, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const gateCwds = yield* Queue.unbounded<string | undefined>();
      const gatedLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  projectId: input.projectId,
                  worktreePath,
                  deletedAt: null,
                  archivedAt: null,
                } as never),
              getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
            }),
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: ({ cwd }) =>
                cwd === "/cleaned-up"
                  ? Effect.fail(
                      new ProcessRunner.ProcessSpawnError({
                        command: "/bin/sh",
                        argumentCount: 2,
                        cwd,
                        cause: "ENOENT",
                      }),
                    )
                  : Queue.offer(gateCwds, cwd).pipe(
                      Effect.as({ code: 1, timedOut: false } as never),
                    ),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: input.projectId,
          title: "Project",
          workspace_root: "/project",
          scripts_json: "[]",
          created_at: "2026-11-01T08:00:00.000Z",
          updated_at: "2026-11-01T08:00:00.000Z",
        })}`;
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert(
          yield* decodeInput({
            ...input,
            threadId: "thread-gated",
            gateScript: "test -f ready",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );
        yield* TestClock.adjust("66 seconds");
        expect(yield* Queue.take(gateCwds)).toBe(expected);
      }).pipe(Effect.provide(gatedLayer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("posts a room task through the room and skips while the room cannot take it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const room = yield* Ref.make<"running" | "stopped" | "archived" | "deleted" | "legacy">(
      "running",
    );
    const posts = yield* Queue.unbounded<RoomPostMessageInput>();
    const stoppedDuringPost = yield* Ref.make(false);
    const roomLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          Layer.mock(RoomService.RoomService)({
            getRoom: (roomId) =>
              Ref.get(room).pipe(
                Effect.flatMap((state) =>
                  state === "deleted"
                    ? Effect.fail(new RoomError({ code: "not_found", message: "gone" }))
                    : Effect.succeed({
                        room: {
                          id: roomId,
                          projectId: "project-room-home",
                          projectBinding: state === "legacy" ? "legacy" : "project",
                          paused: state !== "running",
                          archivedAt: state === "archived" ? "2026-11-01T08:00:00.000Z" : null,
                        },
                      } as never),
                ),
              ),
            // A room stopped between the check and the post refuses inside its own lock.
            postHumanMessage: (post) =>
              Ref.get(stoppedDuringPost).pipe(
                Effect.flatMap((stopped) =>
                  stopped
                    ? Effect.fail(
                        new RoomError({ code: "paused", message: "The room is stopped." }),
                      )
                    : Queue.offer(posts, post).pipe(Effect.as({} as never)),
                ),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          roomId: "room-standup",
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      expect(task).toMatchObject({ roomId: "room-standup", projectId: "project-room-home" });
      expect(task.threadId).toBeNull();

      const ran = yield* service.runNow({ id: task.id });
      expect(ran.task.lastRunStatus).toBe("succeeded");
      expect(ran.threadId).toBeNull();
      expect(yield* Queue.take(posts)).toMatchObject({
        roomId: "room-standup",
        text: input.prompt,
        ifRunning: true,
      });

      yield* Ref.set(stoppedDuringPost, true);
      const raced = yield* service.runNow({ id: task.id });
      expect(raced.task).toMatchObject({
        lastRunStatus: "skipped",
        lastRunError: "The room is stopped.",
        runCount: 1,
      });
      yield* Ref.set(stoppedDuringPost, false);

      yield* Ref.set(room, "stopped");
      const skipped = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.lastRunStatus === "skipped"),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("66 seconds");
      yield* Fiber.join(skipped);
      expect((yield* service.list()).tasks[0]).toMatchObject({
        lastRunStatus: "skipped",
        lastRunError: "The room is stopped.",
        runCount: 1,
      });
      expect((yield* service.list()).tasks[0]?.nextRunAt).not.toBeNull();

      for (const [state, reason] of [
        ["archived", "The room is archived."],
        ["deleted", "The room no longer exists."],
        ["legacy", "The room is not bound to a project yet. Bind it to a project first."],
      ] as const) {
        yield* Ref.set(room, state);
        const result = yield* service.runNow({ id: task.id });
        expect(result.task).toMatchObject({ lastRunStatus: "skipped", lastRunError: reason });
      }
      expect(yield* Queue.size(posts)).toBe(0);

      yield* Ref.set(room, "legacy");
      const rejected = yield* service
        .upsert(
          yield* decodeInput({
            ...input,
            commandId: "legacy-room-target",
            title: "Legacy room target",
            roomId: "room-standup",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        )
        .pipe(Effect.flip);
      expect(rejected.message).toContain("not bound to a project yet");
    }).pipe(Effect.provide(roomLayer));
  }).pipe(
    Effect.provide(
      Layer.effectDiscard(F013_ScheduledTaskRoomTarget).pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

it.effect("saving a zero-folder legacy room task keeps its project without creating scratch", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const binding = yield* Ref.make<"project" | "legacy">("project");
    const ensureCalls = yield* Ref.make(0);
    const roomLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () => Effect.die("synthetic dispatch failure"),
            isNonGitProject: () => Effect.succeed(false),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
            ensureScratchProject: Ref.updateAndGet(ensureCalls, (count) => count + 1).pipe(
              Effect.as({ projectId: "project:scratch" as never }),
            ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RoomService.RoomService)({
            getRoom: (roomId) =>
              Ref.get(binding).pipe(
                Effect.map(
                  (value) =>
                    ({
                      room: {
                        id: roomId,
                        projectId: "__chat__",
                        isZeroFolder: true,
                        projectBinding: value,
                        paused: false,
                        archivedAt: null,
                      },
                    }) as never,
                ),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const created = yield* service.upsert(
        yield* decodeInput({
          ...input,
          commandId: "zero-project-task",
          title: "Zero project",
          projectId: "project:explicit",
          roomId: "room-zero",
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      expect(created.task).toMatchObject({
        roomId: "room-zero",
        projectId: "project:explicit",
      });
      yield* Ref.set(binding, "legacy");
      const updated = yield* service.upsert(
        yield* decodeInput({
          ...input,
          id: created.task.id,
          requireExisting: true,
          commandId: "zero-legacy-task-edit",
          title: "Zero project edited",
          projectId: "__chat__",
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      expect(updated.task).toMatchObject({
        id: created.task.id,
        title: "Zero project edited",
        roomId: "room-zero",
        projectId: "project:explicit",
      });
      expect(yield* Ref.get(ensureCalls)).toBe(0);
    }).pipe(Effect.provide(roomLayer));
  }).pipe(
    Effect.provide(
      Layer.effectDiscard(F013_ScheduledTaskRoomTarget).pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

it.effect("a server stop during a room post records the run instead of posting it again", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const posts = yield* Ref.make(0);
    const posting = yield* Deferred.make<void>();
    const roomLayer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          dependencies,
          Layer.mock(RoomService.RoomService)({
            getRoom: (id) =>
              Effect.succeed({
                room: {
                  id,
                  projectId: "project-room-home",
                  projectBinding: "project",
                  paused: false,
                  archivedAt: null,
                },
              } as never),
            postHumanMessage: () =>
              Ref.update(posts, (count) => count + 1).pipe(
                Effect.andThen(Deferred.succeed(posting, undefined)),
                Effect.andThen(Effect.never),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* decodeInput({
          ...input,
          roomId: "room-standup",
          schedule: { type: "once", runAt: "2026-11-01T08:01:00.000Z" },
        }),
      );
      yield* TestClock.adjust("66 seconds");
      yield* Deferred.await(posting);
    }).pipe(Effect.provide(roomLayer));
    const [row] = yield* sql<{
      last_run_status: string;
    }>`SELECT last_run_status FROM scheduled_tasks`;
    expect(row?.last_run_status).toBe("failed");

    yield* TestClock.adjust("1 minute").pipe(Effect.provide(roomLayer));
    expect(yield* Ref.get(posts)).toBe(1);

    // A crash leaves an interval post running; recovery cannot tell if it went out.
    yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', enabled = 1,
      schedule_json = '{"type":"interval","everyMs":3600000}', next_run_at = last_run_at`;
    yield* TestClock.adjust("1 minute").pipe(Effect.provide(roomLayer));
    expect(yield* Ref.get(posts)).toBe(1);
  }).pipe(
    Effect.provide(
      Layer.effectDiscard(F013_ScheduledTaskRoomTarget).pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

// The server starts while the machine's clock is hours ahead, and is corrected before a restart.
it.effect.each([
  {
    schedule: { type: "interval", everyMs: 1_800_000 },
    ahead: "2026-07-01T14:00:00.000Z",
    next: "2026-07-01T06:30:00.000Z",
  },
  {
    schedule: { type: "fixed_time", timeOfDay: "09:00" },
    ahead: "2026-07-01T14:00:00.000Z",
    next: "2026-07-01T09:00:00.000Z",
  },
  // The 09:00 slot already ran on the wrong clock, so it does not run twice.
  {
    schedule: { type: "fixed_time", timeOfDay: "09:00" },
    ahead: "2026-07-01T08:59:58.000Z",
    next: "2026-07-02T09:00:00.000Z",
  },
] as const)("a corrected clock does not hold back a $schedule.type task", (row) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "UTC");
    yield* TestClock.setTime(Date.parse(row.ahead));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const finished = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.runCount === 1),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow;
      const { task } = yield* service.upsert(yield* decodeInput({ ...input, ...row }));
      if (row.ahead < "2026-07-01T09") {
        yield* TestClock.adjust("6 seconds");
        yield* Fiber.join(finished);
      } else expect(Date.parse(task.nextRunAt!)).toBeGreaterThan(Date.parse(row.next));
    }).pipe(Effect.provide(serviceLayer));

    yield* TestClock.setTime(Date.parse("2026-07-01T06:00:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* TestClock.adjust("6 seconds");
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(row.next);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// 01:30 happens twice on this night: at 05:30Z, and again at 06:30Z once clocks go back at 06:00Z.
it.effect("a fixed-time task runs once through the repeated hour of a fall-back night", () =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "America/New_York");
    yield* TestClock.setTime(Date.parse("2026-11-01T05:29:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* decodeInput({ ...input, schedule: { type: "fixed_time", timeOfDay: "01:30" } }),
      );
      const runs = new Set<string>();
      for (let second = 0; second < 130 * 60; second += 5) {
        yield* TestClock.adjust("5 seconds");
        const [task] = (yield* service.list()).tasks;
        if (task?.lastRunAt) runs.add(task.lastRunAt);
      }
      expect([...runs]).toEqual(["2026-11-01T05:30:00.000Z"]);
      const [task] = (yield* service.list()).tasks;
      expect(task).toMatchObject({ runCount: 1, nextRunAt: "2026-11-02T06:30:00.000Z" });
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
