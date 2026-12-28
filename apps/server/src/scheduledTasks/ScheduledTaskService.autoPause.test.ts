// 职责：验证定时任务连续失败自动暂停：计数、清零、恢复、重启与写到一半被杀后的结果。
// 边界：内存 SQLite 跑真实迁移，线程与派发全部用替身；不启动任何真实代理。
// 不变量：暂停恰好发生在连续失败达到次数的那一次；非任务自身的结局不计数；每次运行只计一次。
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const projectId = ProjectId.make("project:failing");
const threadId = ThreadId.make("thread:failing");
const taskId = ScheduledTaskId.make("task:failing");

/** How a run ends; `refused` never starts, the rest are the ended turn. */
type Ending =
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "refused"
  | "signedOut"
  | "outOfCredit"
  | "limitWithReset"
  | "limitWithoutReset";

const failures: Partial<Record<Ending, object>> = {
  failed: { class: "provider_error", code: null, message: "The build broke." },
  signedOut: { class: "provider_error", code: "api_error_401", message: "Signed out." },
  outOfCredit: { class: "provider_error", code: "api_error_402", message: "Out of credit." },
  limitWithReset: {
    class: "usage_limit",
    code: null,
    message: "Limit reached.",
    resetAt: "2026-07-02T00:00:00.000Z",
  },
  limitWithoutReset: { class: "usage_limit", code: null, message: "No allowance left." },
};
const runStatus = (ending: Ending) =>
  ending === "completed" || ending === "interrupted" || ending === "cancelled" ? ending : "failed";

const makeWorld = Effect.gen(function* () {
  const next = yield* Ref.make<Ending>("completed");
  /** Message id to how its run ends; absent while the run is still going. */
  const ended = yield* Ref.make<ReadonlyMap<string, Ending>>(new Map());
  const sent = yield* Ref.make<ReadonlyArray<string>>([]);
  const layer = ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ManagedPolicy.layerTest(),
        Layer.succeed(ThreadLaunchService.ThreadLaunchService, {} as never),
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          sendToThread: ({ messageId }) =>
            Effect.gen(function* () {
              if ((yield* Ref.get(next)) === "refused") {
                return yield* Effect.die(new Error("The provider is disabled."));
              }
              yield* Ref.update(sent, (all) => [...all, messageId]);
              return {} as never;
            }),
          getThreadShell: () =>
            Effect.succeed({ projectId, archivedAt: null, deletedAt: null } as never),
          getThreadRecords: () =>
            Effect.succeed({ runs: [], messages: [], providerThreads: [] } as never),
          getProjectThreadRecords: (_thread, _kinds, filter) =>
            Effect.map(Ref.get(ended), (endings) => {
              const messageId = filter?.scheduledRunMessageId ?? filter?.messageIds?.[0] ?? "";
              const failure = failures[endings.get(messageId) ?? "completed"];
              return {
                runs: [{ id: messageId, userMessageId: messageId }],
                messages: [{ id: messageId, runId: messageId }],
                turnItems:
                  failure === undefined
                    ? []
                    : [
                        {
                          type: "error",
                          status: "failed",
                          runId: messageId,
                          nodeId: "node:root",
                          failure,
                        },
                      ],
              } as never;
            }),
          waitForThread: ({ runId }) =>
            Effect.gen(function* () {
              const ending = (yield* Ref.get(ended)).get(String(runId));
              if (ending === undefined) return yield* Effect.never;
              return {
                threadId,
                run: { id: runId, status: runStatus(ending), rootNodeId: "node:root" },
                timedOut: false,
              } as never;
            }),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]> as never),
        Layer.succeed(SecretRequests.SecretRequests, {} as never),
        Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        } as never),
        NodeCrypto.layer,
        Scheduler.layer,
      ),
    ),
  );
  type Service = ScheduledTaskService.ScheduledTaskService["Service"];
  /** One server lifetime: building the layer again over the same database is a restart. */
  const server = <A, E, R>(use: (service: Service) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      // Fibers of the service record the outcomes of turns that ended while it was down.
      yield* TestClock.adjust("1 millis");
      return yield* use(service);
    }).pipe(Effect.provide(layer));
  const task = (enabled = true) =>
    ({
      id: taskId,
      title: "Nightly build",
      prompt: "Build it",
      enabled,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
    }) as const;
  /** Runs once and records how the turn ended, unless `leaveRunning`. */
  const run = (service: Service, ending: Ending, leaveRunning = false) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      yield* Ref.set(next, ending);
      const before = (yield* Ref.get(sent)).length;
      if (!leaveRunning) {
        // The turn may end before the run is recorded; the wait then finds it over at once.
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const messageId = `scheduled-task-message:${taskId}:${now}:manual`;
        yield* Ref.update(ended, (all) => new Map(all).set(messageId, ending));
      }
      yield* service.runNow({ id: taskId });
      yield* TestClock.adjust("1 millis");
      return (yield* Ref.get(sent))[before];
    });
  return { ended, layer, next, run, sent, server, task };
});

const current = (service: ScheduledTaskService.ScheduledTaskService["Service"]) =>
  Effect.map(service.find(taskId), (task) => task as ScheduledTask);

const onMemory = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("the fifth failed run in a row pauses the task and says why; resuming starts over", () =>
  onMemory(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const world = yield* makeWorld;
      yield* world.server((service) =>
        Effect.gen(function* () {
          yield* service.upsert(world.task());
          for (let index = 0; index < 4; index += 1) yield* world.run(service, "failed");
          assert.isTrue((yield* current(service)).enabled);
          yield* world.run(service, "failed");
          const paused = yield* current(service);
          assert.isFalse(paused.enabled);
          assert.isNull(paused.nextRunAt);
          assert.deepInclude(paused.autoPause, {
            failures: 5,
            error: "The build broke.",
            accountProblem: false,
          });
          const { task: resumed } = yield* service.setEnabled({ id: taskId, enabled: true });
          assert.isUndefined(resumed.autoPause);
          for (let index = 0; index < 4; index += 1) yield* world.run(service, "failed");
          const after = yield* current(service);
          assert.isTrue(after.enabled);
          assert.isUndefined(after.autoPause);
        }),
      );
    }),
  ),
);

it.effect("property: the pause comes with exactly the failure that completes the row", () =>
  Effect.gen(function* () {
    const endings: ReadonlyArray<Ending> = [
      "completed",
      "failed",
      "interrupted",
      "cancelled",
      "refused",
      "signedOut",
      "outOfCredit",
      "limitWithReset",
      "limitWithoutReset",
    ];
    const ending = fc.oneof(
      { weight: 5, arbitrary: fc.constantFrom<Ending>("failed", "refused") },
      { weight: 3, arbitrary: fc.constantFrom(...endings) },
    );
    const step = fc.oneof(
      { weight: 12, arbitrary: fc.record({ kind: fc.constant("run" as const), ending }) },
      // The server stops while the turn runs, and finds it over when it is back.
      { weight: 3, arbitrary: fc.record({ kind: fc.constant("restart" as const), ending }) },
      // Stopped before it recorded the dispatch: nobody knows how that run ended.
      { weight: 1, arbitrary: fc.constant({ kind: "cut" as const }) },
      { weight: 2, arbitrary: fc.constant({ kind: "resume" as const }) },
      { weight: 1, arbitrary: fc.constant({ kind: "edit" as const }) },
    );
    const plans = fc.sample(fc.array(step, { minLength: 5, maxLength: 24 }), {
      numRuns: 60,
      seed: 20261227,
    });
    const witness = { byCount: 0, byAccount: 0, acrossRestart: 0, neutral: 0 };
    for (const plan of plans) {
      yield* onMemory(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
          const world = yield* makeWorld;
          const sql = yield* SqlClient.SqlClient;
          yield* world.server((service) => service.upsert(world.task()));
          let streak = 0;
          let account = 0;
          let paused = false;
          const count = (how: Ending) => {
            if (paused) return;
            if (how === "completed") {
              streak = 0;
              account = 0;
              return;
            }
            if (how === "interrupted" || how === "cancelled" || how === "limitWithReset") {
              witness.neutral += 1;
              return;
            }
            streak += 1;
            account = how === "signedOut" || how === "outOfCredit" ? account + 1 : 0;
            if (streak < 5 && account < 2) return;
            paused = true;
            witness[account >= 2 ? "byAccount" : "byCount"] += 1;
          };
          for (const [index, action] of plan.entries()) {
            const before = paused;
            if (action.kind === "run") {
              yield* world.server((service) => world.run(service, action.ending));
              count(action.ending);
            } else if (action.kind === "restart") {
              const messageId = yield* world.server((service) =>
                world.run(service, action.ending, true),
              );
              if (messageId !== undefined) {
                yield* Ref.update(world.ended, (all) => new Map(all).set(messageId, action.ending));
              }
              yield* world.server(() => Effect.void);
              count(action.ending);
              if (paused && !before && messageId !== undefined) witness.acrossRestart += 1;
            } else if (action.kind === "cut") {
              yield* sql`
                UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = updated_at
              `;
              yield* world.server(() => Effect.void);
            } else if (action.kind === "resume") {
              yield* world.server((service) => service.setEnabled({ id: taskId, enabled: true }));
              if (paused) {
                streak = 0;
                account = 0;
                paused = false;
              }
            } else {
              // Saving a change keeps the task as it is, on or paused.
              yield* world.server((service) => service.upsert(world.task(!paused)));
            }
            const stored = yield* world.server(current);
            const label = `step ${index} of ${JSON.stringify(plan)}`;
            assert.strictEqual(stored.enabled, !paused, label);
            assert.strictEqual(stored.autoPause?.failures, paused ? streak : undefined, label);
            assert.strictEqual(
              stored.autoPause?.accountProblem,
              paused ? account >= 2 : undefined,
              label,
            );
          }
        }),
      );
    }
    for (const seen of Object.values(witness)) assert.isAbove(seen, 0, JSON.stringify(witness));
  }),
);

it.effect("a server killed while it writes the pause counts that failure once it is back", () =>
  onMemory(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const world = yield* makeWorld;
      const sql = yield* SqlClient.SqlClient;
      const stored = sql<{ readonly enabled: number; readonly failure_streak: number }>`
        SELECT enabled, failure_streak FROM scheduled_tasks
      `;
      yield* world.server((service) =>
        Effect.gen(function* () {
          yield* service.upsert(world.task());
          for (let index = 0; index < 4; index += 1) yield* world.run(service, "failed");
          yield* sql`
            CREATE TRIGGER killed BEFORE UPDATE OF auto_pause_json ON scheduled_tasks
            WHEN NEW.auto_pause_json IS NOT NULL BEGIN SELECT RAISE(ABORT, 'killed'); END
          `;
          yield* world.run(service, "failed");
        }),
      );
      assert.deepStrictEqual(yield* stored, [{ enabled: 1, failure_streak: 4 }]);
      yield* sql`DROP TRIGGER killed`;
      yield* world.server(() => Effect.void);
      assert.deepStrictEqual(yield* stored, [{ enabled: 0, failure_streak: 5 }]);
      yield* world.server(() => Effect.void);
      assert.deepStrictEqual(yield* stored, [{ enabled: 0, failure_streak: 5 }]);
    }),
  ),
);

it.effect(
  "runs that overlap each count once, and the ones still going finish after the pause",
  () =>
    onMemory(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
        const world = yield* makeWorld;
        const sql = yield* SqlClient.SqlClient;
        const messages = yield* world.server((service) =>
          Effect.gen(function* () {
            yield* service.upsert(world.task());
            return yield* Effect.forEach(Array.from({ length: 7 }), () =>
              world.run(service, "failed", true),
            );
          }),
        );
        const end = (ids: ReadonlyArray<string | undefined>, ending: Ending) =>
          Effect.andThen(
            Ref.update(
              world.ended,
              (all) => new Map([...all, ...ids.map((id) => [id!, ending] as const)]),
            ),
            world.server(current),
          );
        assert.isTrue((yield* end(messages.slice(0, 4), "failed")).enabled);
        assert.strictEqual((yield* end(messages.slice(4, 5), "failed")).autoPause?.failures, 5);
        // One late run ends while paused, the other after the resume; neither starts a new count.
        assert.strictEqual((yield* end(messages.slice(5, 6), "failed")).autoPause?.failures, 5);
        yield* world.server((service) => service.setEnabled({ id: taskId, enabled: true }));
        yield* end(messages.slice(6), "failed");
        const left = yield* sql`
        SELECT failure_streak, (SELECT COUNT(*) FROM scheduled_task_pending_outcomes) AS pending
        FROM scheduled_tasks
      `;
        assert.deepStrictEqual(left, [{ failure_streak: 0, pending: 0 }]);
      }),
    ),
);

const localTime = (iso: string) => {
  const at = DateTime.toParts(DateTime.setZone(DateTime.makeUnsafe(iso), DateTime.zoneMakeLocal()));
  return [at.hour, at.minute].map((part) => String(part).padStart(2, "0")).join(":");
};

it.effect(
  "a gate script that cannot finish counts; a night the server slept through does not",
  () =>
    onMemory(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
        const world = yield* makeWorld;
        // Twelve hours from the start wherever this runs, so the server sleeps through every slot.
        const timeOfDay = localTime("2026-07-01T21:00:00.000Z");
        const daily = {
          ...world.task(),
          schedule: { type: "fixed_time", timeOfDay },
        } as const;
        yield* world.server((service) => service.upsert(daily));
        for (let day = 0; day < 7; day += 1) {
          yield* TestClock.adjust("1 day");
          yield* world.server(() => TestClock.adjust("6 seconds"));
        }
        const slept = yield* world.server(current);
        assert.strictEqual(slept.lastRunStatus, "failed");
        assert.isTrue(slept.enabled);

        // This server has no process runner, so the script never runs.
        yield* world.server((service) =>
          Effect.gen(function* () {
            yield* service.upsert({ ...world.task(), gateScript: "true" });
            // Each run is due an hour after the last was noticed, so they drift past the hour.
            yield* TestClock.adjust("4 hours");
            yield* TestClock.adjust("30 minutes");
            assert.isTrue((yield* current(service)).enabled);
            yield* TestClock.adjust("1 hour");
            assert.deepInclude((yield* current(service)).autoPause, {
              failures: 5,
              error: "Gate scripts cannot run on this server.",
            });
          }),
        );
        assert.lengthOf(yield* Ref.get(world.sent), 0);
      }),
    ),
);

it.effect.each([
  { task: "still the link's", counts: false },
  { task: "taken over here", counts: true },
])(
  "a run its revoked link refused fails only a task that is no longer the link's: $task",
  ({ counts }) =>
    onMemory(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
        const world = yield* makeWorld;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES ('visitor', 'link', '[]', 'bearer', '2026-01-01', '2027-01-01')
      `;
        yield* world.server((service) =>
          Effect.gen(function* () {
            yield* service.upsert(world.task(), { sessionId: "visitor", label: "Desk" });
            if (counts) yield* service.upsert(world.task());
            for (let index = 0; index < 4; index += 1) yield* world.run(service, "failed");
            const last = yield* world.run(service, "failed", true);
            yield* sql`UPDATE auth_sessions SET revoked_at = '2026-06-01'`;
            yield* Ref.update(world.ended, (all) => new Map(all).set(last!, "failed"));
          }),
        );
        const stored = yield* world.server(current);
        assert.strictEqual(stored.autoPause !== undefined, counts);
      }),
    ),
);
