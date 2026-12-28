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
