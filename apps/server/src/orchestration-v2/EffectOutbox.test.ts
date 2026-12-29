// 职责：EffectOutbox 进程丢失恢复的原子性与状态分类回归/属性测试。
// 边界：只使用内存 SQLite 与真实 EffectOutbox.layer，不启动 Worker 或副作用执行器。
// 核心不变量：恢复的两条 UPDATE 同事务提交；process-bound 取消、replay-safe 重排且计数精确。
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RoomId,
  RunId,
  ThreadId,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import {
  captureThreadStopFence,
  persistThreadStopIntent,
  roomStopEffectId,
  stopFenceMatches,
} from "../rooms/RoomStop.ts";

const makeOutboxLayer = () => EffectOutbox.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

const nowIso = Effect.gen(function* () {
  return DateTime.formatIso(yield* DateTime.now);
});

const insertRow = (input: {
  readonly id: string;
  readonly status: string;
  readonly type: "provider-turn.start" | "delegated-tasks.stop";
  readonly now: string;
}) => {
  const payload =
    input.type === "provider-turn.start"
      ? JSON.stringify({ type: input.type, runId: `run:${input.id}` })
      : JSON.stringify({ type: input.type });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, lease_owner, created_at, updated_at
      )
      VALUES (
        ${input.id}, ${`command:${input.id}`}, ${`thread:${input.id}`}, ${input.type},
        ${payload}, ${input.status}, 1, ${input.now}, 'crashed-worker', ${input.now}, ${input.now}
      )
    `;
  });
};

it.effect("rolls back both reconcile updates when the requeue update fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* nowIso;
    yield* insertRow({
      id: "effect:reconcile:bound",
      status: "running",
      type: "provider-turn.start",
      now,
    });
    yield* insertRow({
      id: "effect:reconcile:requeue",
      status: "running",
      type: "delegated-tasks.stop",
      now,
    });
    yield* sql`
      CREATE TRIGGER fail_requeue BEFORE UPDATE OF status ON orchestration_v2_effect_outbox
      WHEN OLD.effect_id = 'effect:reconcile:requeue' AND NEW.status = 'pending'
      BEGIN
        SELECT RAISE(ABORT, 'simulated requeue failure');
      END
    `;
    const blocked = yield* Effect.exit(outbox.reconcileAfterProcessLoss);
    assert.isTrue(Exit.isFailure(blocked));
    for (const id of ["effect:reconcile:bound", "effect:reconcile:requeue"]) {
      const row = yield* outbox.get(id);
      assert.isTrue(Option.isSome(row));
      if (Option.isSome(row)) assert.equal(row.value.status, "running");
    }
    yield* sql`DROP TRIGGER fail_requeue`;
    assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, { cancelled: 1, requeued: 1 });
    const bound = yield* outbox.get("effect:reconcile:bound");
    const requeued = yield* outbox.get("effect:reconcile:requeue");
    assert.equal(Option.getOrThrow(bound).status, "cancelled");
    assert.equal(Option.getOrThrow(requeued).status, "pending");
  }).pipe(Effect.provide(makeOutboxLayer())),
);

it.effect("reconcile classifies arbitrary status/type rows exactly", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* nowIso;
    const statuses = ["pending", "running", "succeeded", "failed", "cancelled"] as const;
    const types = ["provider-turn.start", "delegated-tasks.stop"] as const;
    const cases = fc.sample(
      fc.record({
        leftStatus: fc.constantFrom(...statuses),
        leftType: fc.constantFrom(...types),
        rightStatus: fc.constantFrom(...statuses),
        rightType: fc.constantFrom(...types),
      }),
      { numRuns: 6, seed: 42 },
    );
    yield* Effect.forEach(cases, (sample, index) =>
      Effect.gen(function* () {
        yield* sql`DELETE FROM orchestration_v2_effect_outbox`;
        const leftId = `effect:prop:${index}:left`;
        const rightId = `effect:prop:${index}:right`;
        yield* insertRow({
          id: leftId,
          status: sample.leftStatus,
          type: sample.leftType,
          now,
        });
        yield* insertRow({
          id: rightId,
          status: sample.rightStatus,
          type: sample.rightType,
          now,
        });
        const result = yield* outbox.reconcileAfterProcessLoss;
        const rows = [
          { id: leftId, status: sample.leftStatus, type: sample.leftType },
          { id: rightId, status: sample.rightStatus, type: sample.rightType },
        ];
        const expected = rows.map((row) => {
          const processBound = (
            EffectOutbox.PROCESS_BOUND_EFFECT_TYPES as ReadonlyArray<string>
          ).includes(row.type);
          const active = row.status === "pending" || row.status === "running";
          if (processBound && active)
            return { ...row, status: "cancelled" as const, kind: "cancelled" as const };
          if (!processBound && row.status === "running")
            return { ...row, status: "pending" as const, kind: "requeued" as const };
          return { ...row, kind: "unchanged" as const };
        });
        assert.equal(result.cancelled, expected.filter((row) => row.kind === "cancelled").length);
        assert.equal(result.requeued, expected.filter((row) => row.kind === "requeued").length);
        for (const row of expected) {
          const stored = Option.getOrThrow(yield* outbox.get(row.id));
          assert.equal(stored.status, row.status);
        }
      }),
    );
  }).pipe(Effect.provide(makeOutboxLayer())),
);

const effectRequest = (
  id: string,
  request: EffectOutbox.OrchestrationEffectV2["request"],
): EffectOutbox.PendingOrchestrationEffectV2 => ({
  id,
  commandId: CommandId.make(`command:${id}`),
  threadId: ThreadId.make(`thread:${id}`),
  request,
});

it.effect("firstSteer uses the partial messageId index and ignores malformed JSON", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* nowIso;
    const threadId = ThreadId.make("thread:first-steer");
    const messageId = MessageId.make("message:first-steer");
    const steer = effectRequest("effect:first-steer:valid", {
      type: "provider-turn.steer",
      providerSessionId: ProviderSessionId.make("session:first-steer"),
      providerThreadId: ProviderThreadId.make("provider-thread:first-steer"),
      providerTurnId: ProviderTurnId.make("provider-turn:first-steer"),
      messageId,
    });
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, lease_owner, created_at, updated_at
      ) VALUES (
        'effect:first-steer:malformed', 'command:first-steer:malformed', ${threadId},
        'provider-turn.steer', '{broken', 'pending', 0, ${now}, NULL, ${now}, ${now}
      )
    `;
    yield* outbox.enqueue([{ ...steer, threadId }]);
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const result = yield* outbox.firstSteer(threadId, messageId).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    assert.isTrue(Option.isSome(result));
    if (Option.isSome(result)) assert.equal(result.value.id, "effect:first-steer:valid");
    assert.lengthOf(statements, 1);
    const [query, params] = statements[0]!;
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
      params,
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.include(plan, "orchestration_v2_effect_outbox_first_steer_idx");
    assert.include(plan, "<expr>=?");
    assert.notInclude(plan, "SCAN");
  }).pipe(Effect.provide(makeOutboxLayer())),
);

it.effect("listUndeliveredSteers finds this build's lost steers and tells which were cut off", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:undelivered-steers");
    const steer = (id: string, message = id, tracked = true) => ({
      ...effectRequest(id, {
        type: "provider-turn.steer" as const,
        providerSessionId: ProviderSessionId.make("session:undelivered-steers"),
        providerThreadId: ProviderThreadId.make("provider-thread:undelivered-steers"),
        providerTurnId: ProviderTurnId.make("provider-turn:undelivered-steers"),
        messageId: MessageId.make(message),
        ...(tracked ? { resendIfUndelivered: true as const } : {}),
      }),
      threadId,
    });
    const workerId = "steer-worker";
    yield* outbox.enqueue([
      steer("steer:sent"),
      steer("steer:superseded", "message:twice"),
      steer("steer:cut-off"),
      steer("steer:older-build", "steer:older-build", false),
      steer("steer:maybe-arrived"),
      steer("steer:undecodable"),
      steer("steer:never-claimed"),
    ]);
    yield* sql`
      UPDATE orchestration_v2_effect_outbox
      SET payload_json = json_set(payload_json, '$.steerFollowUpAfterRunOrdinal', 'later')
      WHERE effect_id = 'steer:undecodable'
    `;
    yield* outbox.claimNext({ workerId });
    yield* outbox.succeed({ effectId: "steer:sent", workerId });
    yield* outbox.claimNext({ workerId });
    yield* outbox.fail({ effectId: "steer:superseded", workerId, error: "refused" });
    yield* sql`
      UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = ${workerId}
      WHERE effect_id = 'steer:maybe-arrived'
    `;
    const refused = { effectId: "steer:maybe-arrived", workerId, error: "refused", delayMs: 0 };
    yield* outbox.retry({ ...refused, error: "transport closed", outcomeUnknown: true });
    // A later attempt's refusal does not undo what an earlier one may have done.
    yield* sql`
      UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = ${workerId}
      WHERE effect_id = 'steer:maybe-arrived'
    `;
    yield* outbox.fail(refused);
    yield* sql`
      UPDATE orchestration_v2_effect_outbox SET status = 'failed'
      WHERE effect_id = 'steer:undecodable'
    `;
    yield* outbox.claimNext({ workerId });
    yield* outbox.reconcileAfterProcessLoss;
    yield* outbox.enqueue([steer("steer:repeat", "message:twice")]);

    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const undelivered = yield* outbox.listUndeliveredSteers(threadId).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    assert.deepEqual(
      undelivered.map(({ id, leaseOwner, request }) => [
        id,
        leaseOwner,
        request.type === "provider-turn.steer" && request.outcomeUnknown === true,
      ]),
      [
        ["steer:cut-off", workerId, false],
        ["steer:maybe-arrived", null, true],
        ["steer:never-claimed", null, false],
      ],
    );
    const [query, params] = statements[0]!;
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
      params,
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.notInclude(plan, "SCAN");
  }).pipe(Effect.provide(makeOutboxLayer())),
);

it.effect("pruneSettled seeks old rows by index and ignores malformed recovery payloads", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* nowIso;
    const threadId = ThreadId.make("thread:prune-corrupt");
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_thread_id, status,
        requested_at, completed_at, payload_json
      ) VALUES (
        'run:prune-corrupt', ${threadId}, 1, 'codex', NULL, 'queued', ${now}, NULL, '{broken'
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, lease_owner, created_at, updated_at, completed_at
      ) VALUES (
        'effect:prune-corrupt', 'command:prune-corrupt', ${threadId}, 'provider-runtime.continue',
        '{}', 'succeeded', 0, ${now}, NULL, ${now}, ${now}, '1960-01-01T00:00:00.000Z'
      )
    `;
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    yield* outbox.pruneSettled.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    assert.lengthOf(
      yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_id = 'effect:prune-corrupt'`,
      0,
    );
    const [query, params] = statements[0]!;
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
      params,
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.include(
      plan,
      "orchestration_v2_effect_outbox_prune_settled_idx (status=? AND completed_at<?)",
    );
  }).pipe(Effect.provide(makeOutboxLayer())),
);

it.effect("enqueue deduplicates by effect id and claim respects lease ownership", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effect = effectRequest("effect:outbox:claim", {
      type: "provider-turn.start",
      runId: RunId.make("run:outbox:claim"),
    });
    yield* outbox.enqueue([effect]);
    yield* outbox.enqueue([effect]);
    const claimed = yield* outbox.claimNext({ workerId: "slot-a" });
    assert.isTrue(Option.isSome(claimed));
    if (Option.isSome(claimed)) {
      assert.equal(claimed.value.leaseOwner, "slot-a");
      assert.isFalse(yield* outbox.succeed({ effectId: claimed.value.id, workerId: "slot-b" }));
      assert.isTrue(yield* outbox.succeed({ effectId: claimed.value.id, workerId: "slot-a" }));
    }
  }).pipe(Effect.provide(makeOutboxLayer())),
);

it.effect("thread.stop fence matching ignores room bumps and rejects newer runs or sessions", () =>
  Effect.sync(() => {
    const threadId = ThreadId.make("thread:fence");
    const roomId = RoomId.make("room:fence");
    const fence = captureThreadStopFence({
      threadId,
      records: {
        runs: [
          {
            id: RunId.make("run:new"),
            ordinal: 2,
            status: "running",
            providerThreadId: "pt:1",
          },
        ],
        providerThreads: [{ id: "pt:1", providerSessionId: ProviderSessionId.make("s:1") }],
        providerTurns: [{ id: ProviderTurnId.make("turn:new"), status: "running", ordinal: 1 }],
      },
      roomId,
      epoch: 3,
      routeGeneration: 7,
    });
    assert.deepEqual(fence, {
      threadId,
      roomId,
      runId: RunId.make("run:new"),
      executedRunId: RunId.make("run:new"),
      providerTurnId: ProviderTurnId.make("turn:new"),
      providerSessionId: ProviderSessionId.make("s:1"),
      epoch: 3,
      routeGeneration: 7,
    });
    assert.isTrue(
      stopFenceMatches(fence, {
        room: { roomFound: true, roomEpoch: 3, roomRouteGeneration: 7 },
        thread: {
          activeRunId: RunId.make("run:new"),
          latestExecutedRunId: RunId.make("run:new"),
          runningProviderTurnId: ProviderTurnId.make("turn:new"),
          providerSessionId: ProviderSessionId.make("s:1"),
        },
      }),
    );
    // Unrelated room epoch/routeGeneration bumps do not supersede a continuing run.
    assert.isTrue(
      stopFenceMatches(fence, {
        room: { roomFound: true, roomEpoch: 4, roomRouteGeneration: 8 },
        thread: { activeRunId: RunId.make("run:new") },
      }),
    );
    assert.isFalse(
      stopFenceMatches(fence, {
        thread: { activeRunId: RunId.make("run:newer") },
      }),
    );
    assert.isFalse(
      stopFenceMatches(fence, {
        thread: {
          activeRunId: RunId.make("run:new"),
          providerSessionId: ProviderSessionId.make("s:2"),
        },
      }),
    );
    assert.isFalse(stopFenceMatches(fence, {}));
    assert.isTrue(
      stopFenceMatches(fence, {
        room: { roomFound: false },
        thread: {
          activeRunId: RunId.make("run:new"),
          runningProviderTurnId: ProviderTurnId.make("turn:new"),
        },
      }),
    );
  }),
);

it.effect("thread.stop intent persists fence fields through EffectOutbox", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:fence:outbox");
    const roomId = RoomId.make("room:fence:outbox");
    const fence = {
      threadId,
      runId: RunId.make("run:fence:outbox"),
      providerTurnId: ProviderTurnId.make("turn:fence:outbox"),
      providerSessionId: ProviderSessionId.make("session:fence:outbox"),
      roomId,
      epoch: 2,
      routeGeneration: 9,
    } as const;
    const effectId = yield* persistThreadStopIntent(sql, fence, {
      stopDelegatedTasks: true,
      reason: "Room stopped",
    });
    assert.equal(effectId, roomStopEffectId(fence));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.deepEqual(stored.value.request, {
        type: "thread.stop",
        runId: fence.runId,
        providerTurnId: fence.providerTurnId,
        providerSessionId: fence.providerSessionId,
        roomId,
        epoch: 2,
        routeGeneration: 9,
        stopDelegatedTasks: true,
        reason: "Room stopped",
      });
    }
  }).pipe(Effect.provide(makeOutboxLayer())),
);

it.effect("thread.stop intent round-trips queuedRunIds and captureUnknown fences", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:fence:outbox-queued");
    const roomId = RoomId.make("room:fence:outbox-queued");
    const queuedRunIds = [RunId.make("run:queued:1"), RunId.make("run:queued:2")] as const;
    const executedRunId = RunId.make("run:executed:1");
    const queuedFence = {
      threadId,
      runId: RunId.make("run:active:1"),
      executedRunId,
      queuedRunIds,
      roomId,
      epoch: 4,
      routeGeneration: 11,
    } as const;
    const queuedEffectId = yield* persistThreadStopIntent(sql, queuedFence, {
      stopDelegatedTasks: true,
      reason: "Room stopped",
    });
    const queuedStored = yield* outbox.get(queuedEffectId);
    assert.isTrue(Option.isSome(queuedStored));
    if (Option.isSome(queuedStored)) {
      assert.deepEqual(queuedStored.value.request, {
        type: "thread.stop",
        runId: queuedFence.runId,
        executedRunId,
        queuedRunIds: [...queuedRunIds],
        roomId,
        epoch: 4,
        routeGeneration: 11,
        stopDelegatedTasks: true,
        reason: "Room stopped",
      });
    }

    const unknownFence = {
      threadId: ThreadId.make("thread:fence:outbox-unknown"),
      captureUnknown: true,
      roomId,
      epoch: 5,
      routeGeneration: 12,
    } as const;
    const unknownEffectId = yield* persistThreadStopIntent(sql, unknownFence, {
      stopDelegatedTasks: true,
      reason: "Room stopped",
    });
    const unknownStored = yield* outbox.get(unknownEffectId);
    assert.isTrue(Option.isSome(unknownStored));
    if (Option.isSome(unknownStored)) {
      assert.deepEqual(unknownStored.value.request, {
        type: "thread.stop",
        captureUnknown: true,
        roomId,
        epoch: 5,
        routeGeneration: 12,
        stopDelegatedTasks: true,
        reason: "Room stopped",
      });
    }
  }).pipe(Effect.provide(makeOutboxLayer())),
);

it.effect(
  "stop fence matches still-queued captured runs and rejects captureUnknown from a newer room epoch",
  () =>
    Effect.sync(() => {
      const threadId = ThreadId.make("thread:fence:queued");
      const roomId = RoomId.make("room:fence:queued");
      const activeRunId = RunId.make("run:fence:active");
      const queuedRunId = RunId.make("run:fence:queued");
      const fence = {
        threadId,
        runId: activeRunId,
        queuedRunIds: [queuedRunId],
        roomId,
        epoch: 1,
        routeGeneration: 1,
      } as const;
      // A legacy fence without executedRunId still matches its captured active run after it ends.
      assert.isTrue(
        stopFenceMatches(fence, {
          thread: { latestExecutedRunId: activeRunId },
        }),
      );
      // An unrelated newer active run R2 supersedes the old fence even while old Q1 is queued.
      assert.isFalse(
        stopFenceMatches(fence, {
          thread: { activeRunId: RunId.make("run:fence:other"), queuedRunIds: [queuedRunId] },
        }),
      );
      const executedRun = RunId.make("run:fence:executed");
      const doneFence = captureThreadStopFence({
        threadId,
        records: {
          runs: [
            { id: executedRun, ordinal: 1, status: "completed" },
            { id: queuedRunId, ordinal: 2, status: "queued" },
          ],
          providerThreads: [],
          providerTurns: [],
        },
      });
      assert.equal(doneFence.executedRunId, executedRun);
      assert.equal(doneFence.runId, queuedRunId);
      assert.deepEqual(doneFence.queuedRunIds, [queuedRunId]);
      assert.isTrue(
        stopFenceMatches(doneFence, {
          thread: { latestExecutedRunId: executedRun },
        }),
      );
      assert.isFalse(
        stopFenceMatches(doneFence, {
          thread: {
            activeRunId: RunId.make("run:fence:other"),
            latestExecutedRunId: RunId.make("run:fence:other"),
            queuedRunIds: [queuedRunId],
          },
        }),
      );
      // Held queued Q1 is excluded from the live snapshot's queuedRunIds.
      assert.isFalse(
        stopFenceMatches(doneFence, {
          thread: {
            activeRunId: RunId.make("run:fence:other"),
            latestExecutedRunId: RunId.make("run:fence:other"),
          },
        }),
      );
      const unknown = {
        threadId,
        captureUnknown: true,
        roomId,
        epoch: 2,
        routeGeneration: 1,
      } as const;
      assert.isTrue(
        stopFenceMatches(unknown, {
          room: { roomFound: true, roomEpoch: 2, roomRouteGeneration: 1 },
          thread: { activeRunId },
        }),
      );
      assert.isFalse(
        stopFenceMatches(unknown, {
          room: { roomFound: true, roomEpoch: 3, roomRouteGeneration: 1 },
          thread: { activeRunId },
        }),
      );
      assert.isTrue(
        stopFenceMatches(unknown, {
          room: { roomFound: false },
          thread: { activeRunId },
        }),
      );
    }),
);

it.effect(
  "stop fence matches promoted queued completion, rejects new queued work, and keys on executedRunId",
  () =>
    Effect.sync(() => {
      const threadId = ThreadId.make("thread:fence:r7");
      const run0 = RunId.make("run:fence:r7:0");
      const run1 = RunId.make("run:fence:r7:1");
      const queuedFence = {
        threadId,
        runId: run0,
        executedRunId: run0,
        providerTurnId: ProviderTurnId.make("turn:fence:r7:old"),
        providerSessionId: ProviderSessionId.make("session:fence:r7:old"),
        queuedRunIds: [run1],
      } as const;
      // Captured active R0 + queued Q1; after Q1 is promoted and finishes, its new
      // provider session must not veto the captured queued run.
      assert.isTrue(
        stopFenceMatches(queuedFence, {
          thread: {
            latestExecutedRunId: run1,
            providerSessionId: ProviderSessionId.make("session:fence:r7:new"),
          },
        }),
      );
      // A stale fence does not match newer queued work it never captured.
      const doneFence = {
        threadId,
        runId: run0,
        executedRunId: run0,
      } as const;
      assert.isFalse(
        stopFenceMatches(doneFence, {
          thread: {
            latestExecutedRunId: run0,
            queuedRunIds: [RunId.make("run:fence:r7:new-queued")],
          },
        }),
      );
      // A run cancelled before starting never counts as executed.
      const cancelledFence = captureThreadStopFence({
        threadId,
        records: {
          runs: [
            { id: run0, ordinal: 1, status: "completed", startedAt: "2026-01-01T00:00:00.000Z" },
            { id: run1, ordinal: 2, status: "cancelled", startedAt: null },
          ],
          providerThreads: [],
          providerTurns: [],
        },
      });
      assert.equal(cancelledFence.runId, run0);
      assert.equal(cancelledFence.executedRunId, run0);
      assert.isUndefined(cancelledFence.queuedRunIds);
      // Distinct executedRunId fences must not collide on effect_id.
      assert.notEqual(
        roomStopEffectId({ threadId, runId: run0, executedRunId: run0 }),
        roomStopEffectId({ threadId, runId: run0, executedRunId: run1 }),
      );
    }),
);

it.effect("a clock that steps back does not hold back work that was already due", () =>
  Effect.promise(() =>
    fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 400 * 24 * 60 * 60 * 1_000 }),
        fc.integer({ min: 1, max: 30_000 }),
        (stepBackMs, delayMs) =>
          Effect.gen(function* () {
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            const start = Date.parse("2026-07-01T12:00:00.000Z");
            yield* TestClock.setTime(start);
            const effect = (id: string) => ({
              id,
              commandId: CommandId.make(`command:${id}`),
              threadId: ThreadId.make(`thread:${id}`),
              request: { type: "terminal.cleanup" as const },
            });
            yield* outbox.enqueue([effect("due")]);
            yield* TestClock.setTime(start - stepBackMs);
            yield* outbox.enqueue([
              {
                ...effect("later"),
                availableAt: DateTime.makeUnsafe(start - stepBackMs + delayMs),
              },
            ]);
            const claim = outbox
              .claimNext({ workerId: "worker" })
              .pipe(Effect.map(Option.map(({ id }) => id)));
            assert.deepStrictEqual(yield* claim, Option.some("due"));
            assert.deepStrictEqual(yield* claim, Option.none());
            yield* TestClock.adjust(delayMs);
            assert.deepStrictEqual(yield* claim, Option.some("later"));
          }).pipe(
            Effect.provide(Layer.merge(makeOutboxLayer(), TestClock.layer())),
            Effect.runPromise,
          ),
      ),
      { numRuns: 20 },
    ),
  ),
);
