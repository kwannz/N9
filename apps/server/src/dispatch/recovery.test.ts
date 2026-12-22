// 职责：W3-01 阻塞测试：四类死亡证据 reducer 闭环、进程丢失同事务 CAS 回收、在线巡检。
import { assert, describe, it } from "@effect/vitest";
import {
  DispatchAttemptId,
  DispatchBindingId,
  DispatchTaskId,
  RoomId,
  ThreadId,
  type DispatchCommand,
  type DispatchDeathEvidence,
  type DispatchEnvelope,
  type DispatchLease,
  type DispatchNodePlan,
  type DispatchReceipt,
  type DispatchRoot,
  type DispatchRoute,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as DispatchEffects from "./DispatchEffects.ts";
import * as DispatchRecoveryService from "./DispatchRecoveryService.ts";
import * as DispatchService from "./DispatchService.ts";
import * as Store from "./DispatchStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import { transition } from "./transition.ts";
import type { Policy, Principal, State } from "./model.ts";
import {
  makeControl,
  makeDispatchTestLayer,
  provideTestCaller,
  seedDispatchRoom,
} from "./testHarness.ts";

const ROOM = RoomId.make("room-1");
const PROJECT = "proj-1" as import("@n9tools/contracts").ProjectId;
const BINDING = DispatchBindingId.make("b1");
const TASK = DispatchTaskId.make("A");
const H1 = "a".repeat(40);

const root: DispatchRoot = { roomId: ROOM, bindingId: BINDING };
const route: DispatchRoute = {
  roomId: ROOM,
  routeGeneration: 1,
  instanceId: null,
  threadId: ThreadId.make("dispatch-thread:att-1"),
};
const lease: DispatchLease = {
  dispatchId: DispatchAttemptId.make("att-1"),
  epoch: 1,
  session: "s1",
  incarnation: "i1",
  operation: "dispatch.worker",
  worker: "dispatch-thread:att-1",
  placement: { projectId: PROJECT, baseRef: "main" },
  route,
};
const node: DispatchNodePlan = {
  task: TASK,
  parent: null,
  dependencies: [],
  inputs: [],
  rules: [{ key: "tests", kind: "approval", issuer: "owner" }],
  reviewer: "owner",
  merge: null,
};

const actor = (role: Principal["role"], id: string, leaseValue?: DispatchLease): Principal => ({
  role,
  id,
  fingerprint: `fp:${role}:${id}`,
  authorized: true,
  ...(leaseValue === undefined ? {} : { lease: leaseValue }),
});

const artifactEvidence = (expires = 10_000) => ({
  kind: "artifact" as const,
  ref: "output",
  task: TASK,
  lease,
  plan: 1,
  root,
  digest: H1,
  expires,
  source: "workspace" as const,
});
const ruleEvidence = {
  kind: "rule" as const,
  ref: "tests",
  task: TASK,
  lease,
  plan: 1,
  root,
  digest: H1,
  expires: 10_000,
  rule: node.rules[0]!,
  result: "pass" as const,
};

function policy(version: number, overrides: Partial<Policy> = {}): Policy {
  return {
    item: { root, owner: "owner", delegates: [], version, plan: 1, open: true },
    actor: actor("lead", "owner"),
    now: 1000,
    access: { route, allowed: true, exists: true, active: true },
    evidence: [],
    inputs: [],
    byteBudget: 32 * 1024,
    ...overrides,
  };
}

let requestCounter = 0;
function send(
  state: State,
  command: DispatchCommand,
  options: {
    readonly role?: Principal["role"];
    readonly id?: string;
    readonly lease?: DispatchLease;
    readonly policy?: Partial<Policy>;
  } = {},
) {
  const version = state.items[0]?.version ?? 0;
  const role = options.role ?? "lead";
  const id = options.id ?? (role === "lead" ? "owner" : role);
  const envelope = {
    v: 1,
    root,
    run: "run-1",
    plan: 1,
    expectedVersion: version,
    request: `req-${++requestCounter}`,
    command,
  } as DispatchEnvelope;
  return transition(
    state,
    envelope,
    policy(version, {
      actor: actor(role, id, options.lease ?? lease),
      ...options.policy,
    }),
  );
}

const empty: State = { items: [], stops: [], requests: [] };

function placedState(): State {
  const bound = send(empty, { kind: "bind", nodes: [node] });
  assert.isUndefined(bound.rejection);
  const launched = send(
    bound.state,
    { kind: "launch", task: TASK, mode: "initial", previous: null, lease },
    { policy: { launch: lease } },
  );
  assert.isUndefined(launched.rejection);
  const item = launched.state.items[0]!;
  const task = item.tasks[0]!;
  const runningTask = {
    ...task,
    phase: "running" as const,
    current: { ...task.current!, placementStatus: "placed" as const },
  };
  return {
    ...launched.state,
    items: [{ ...item, tasks: [runningTask] }],
  };
}

function reportedState(): State {
  const state = placedState();
  const reported = send(
    state,
    {
      kind: "report",
      receipt: {
        v: 1,
        task: TASK,
        dispatchId: lease.dispatchId,
        epoch: 1,
        outcome: "succeeded",
        artifact: "output",
      } as DispatchReceipt,
    },
    {
      role: "worker",
      id: lease.worker,
      policy: { evidence: [artifactEvidence(), ruleEvidence] },
    },
  );
  assert.isUndefined(reported.rejection);
  return reported.state;
}

const death = (kind: DispatchDeathEvidence["kind"], ownerFence = 1): DispatchDeathEvidence => ({
  kind,
  ownerFence,
});

describe("W3-01 death evidence reducer closure", () => {
  it("accepts review_pending attempts with each matching death kind and fences missing/mismatched proof", () => {
    const state = reportedState();
    const accept = (policyOverride: Partial<Policy>) =>
      send(
        state,
        { kind: "accept", task: TASK, dispatchId: lease.dispatchId, epoch: 1, evidence: ["tests"] },
        {
          role: "reviewer",
          id: "owner",
          policy: { evidence: [artifactEvidence(), ruleEvidence], ...policyOverride },
        },
      );
    for (const kind of [
      "exit-observed",
      "pid-absent",
      "identity-mismatch",
      "kill-delivered",
    ] as const) {
      const result = accept({ deathEvidence: [death(kind)] });
      assert.isUndefined(result.rejection, `kind ${kind} should be accepted`);
    }
    assert.equal(
      accept({ deathEvidence: [death("exit-observed", 2)] }).rejection,
      "worker_not_at_rest",
    );
    assert.equal(accept({ deathEvidence: [] }).rejection, "worker_not_at_rest");
    assert.isUndefined(accept({ workerAtRest: true }).rejection);
  });

  it("allows launch retry with matching death evidence and refutes missing/mismatched proof", () => {
    const running = placedState();
    const lost = send(
      running,
      { kind: "observe", task: TASK, dispatchId: lease.dispatchId, epoch: 1, status: "lost" },
      { role: "runtime" },
    );
    assert.isUndefined(lost.rejection);
    assert.equal(lost.state.items[0]!.tasks[0]!.phase, "lost");
    const nextLease: DispatchLease = {
      ...lease,
      dispatchId: DispatchAttemptId.make("att-2"),
      epoch: 2,
      incarnation: "i2",
    };
    const retry: DispatchCommand = {
      kind: "launch",
      task: TASK,
      mode: "retry",
      previous: lease.dispatchId,
      lease: nextLease,
    };
    const missing = send(lost.state, retry, { policy: { launch: nextLease } });
    assert.equal(missing.rejection, "attempt_fenced");
    const wrongFence = send(lost.state, retry, {
      policy: { launch: nextLease, deathEvidence: [death("pid-absent", 2)] },
    });
    assert.equal(wrongFence.rejection, "attempt_fenced");
    for (const kind of [
      "exit-observed",
      "pid-absent",
      "identity-mismatch",
      "kill-delivered",
    ] as const) {
      const allowed = send(lost.state, retry, {
        policy: { launch: nextLease, deathEvidence: [death(kind)] },
      });
      assert.isUndefined(allowed.rejection, `retry should accept ${kind}`);
      assert.equal(allowed.state.items[0]!.tasks[0]!.phase, "placing");
    }
  });

  it("moves lost attempts to failed instead of permanent lost when evidence arrives", () => {
    const running = placedState();
    const lost = send(
      running,
      { kind: "observe", task: TASK, dispatchId: lease.dispatchId, epoch: 1, status: "lost" },
      { role: "runtime" },
    );
    const recovered = send(
      lost.state,
      { kind: "observe", task: TASK, dispatchId: lease.dispatchId, epoch: 1, status: "lost" },
      { role: "runtime", policy: { deathEvidence: [death("exit-observed")] } },
    );
    assert.isUndefined(recovered.rejection);
    assert.equal(recovered.state.items[0]!.tasks[0]!.phase, "failed");
    assert.isTrue(recovered.state.items[0]!.tasks[0]!.current!.exited);
    const mismatched = send(
      lost.state,
      { kind: "observe", task: TASK, dispatchId: lease.dispatchId, epoch: 1, status: "lost" },
      { role: "runtime", policy: { deathEvidence: [death("exit-observed", 9)] } },
    );
    assert.equal(mismatched.rejection, "worker_not_at_rest");
  });
});

describe("W3-01 process-loss atomic CAS recovery", () => {
  it.effect("rolls back outbox reconcile and attempt CAS together and is idempotent", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;

      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      const launched = yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
        }),
      );
      const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
      const placeEffectId = `dispatch:place:${attempt.lease.dispatchId}:1`;
      yield* sql`UPDATE room_dispatch_attempts SET lease_owner = 'old-boot' WHERE dispatch_id = ${attempt.lease.dispatchId}`;
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'old-worker' WHERE effect_id = ${placeEffectId}`;
      const publishEffectId = "effect:publish:old";
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          attempt_count, available_at, lease_owner, created_at, updated_at
        ) VALUES (
          ${publishEffectId}, 'cmd-old', 'dispatch-publish:b1:src:timeline', 'dispatch.publish',
          '{"type":"dispatch.publish","factEvent":"old","target":"timeline"}',
          'running', 1, '2026-01-01T00:00:00.000Z', 'old-worker', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        CREATE TRIGGER fail_dispatch_recovery BEFORE UPDATE ON room_dispatch_attempts
        WHEN NEW.phase = 'failed'
        BEGIN
          SELECT RAISE(ABORT, 'simulated dispatch recovery failure');
        END
      `;
      const failed = yield* Effect.exit(recovery.reconcileAfterProcessLoss);
      assert.isTrue(failed._tag === "Failure");
      const attemptAfterFailed = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(attemptAfterFailed?.lease_owner, "old-boot");
      assert.equal(attemptAfterFailed?.phase, "placing");
      const placeAfterFailed = yield* outbox.get(placeEffectId);
      assert.equal(Option.getOrThrow(placeAfterFailed).status, "running");
      const publishAfterFailed = yield* outbox.get(publishEffectId);
      assert.equal(Option.getOrThrow(publishAfterFailed).status, "running");

      yield* sql`DROP TRIGGER fail_dispatch_recovery`;
      const first = yield* recovery.reconcileAfterProcessLoss;
      assert.deepEqual(first, { requeued: 1, cancelled: 1 });
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.phase, "failed");
      assert.equal(row?.placement_status, "failed");
      const deathEvidence = Store.decodeDeathEvidenceJson(row?.death_evidence_json ?? null);
      assert.equal(deathEvidence?.kind, "pid-absent");
      assert.equal(deathEvidence?.ownerFence, 1);
      const snapshot = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      const task = snapshot.bindings[0]!.binding.tasks[0]!;
      assert.equal(task.phase, "failed");
      assert.isTrue(task.current!.exited);
      const cleanupRows = yield* sql<{ readonly effect_id: string }>`
        SELECT effect_id FROM orchestration_v2_effect_outbox WHERE effect_type = 'dispatch.cleanup'
      `;
      assert.deepEqual(
        cleanupRows.map((entry) => entry.effect_id),
        [`dispatch:cleanup:${attempt.lease.dispatchId}:1`],
      );
      const second = yield* recovery.reconcileAfterProcessLoss;
      assert.deepEqual(second, { requeued: 0, cancelled: 0 });
      const cleanupAfter = yield* sql<{ readonly effect_id: string }>`
        SELECT effect_id FROM orchestration_v2_effect_outbox WHERE effect_type = 'dispatch.cleanup'
      `;
      assert.equal(cleanupAfter.length, 1);
      const race = yield* Store.casAttemptRow(sql, {
        dispatchId: attempt.lease.dispatchId,
        epoch: 1,
        leaseOwner: "old-boot",
        leaseEpoch: row!.lease_epoch - 1,
        phase: "placing",
        nextPhase: "canceled",
        placementStatus: "failed",
        deathEvidence: null,
        nowIso: "2026-09-01T00:00:00.000Z",
      });
      assert.equal(race.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "marks a terminal worker run failed with exit-observed evidence on online reconcile",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const service = yield* DispatchService.DispatchService;
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
        yield* provideTestCaller(
          service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
        );
        const launched = yield* provideTestCaller(
          service.launch({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            mode: "initial",
            previous: null,
            expectedVersion: 1,
            projectId: PROJECT,
            baseRef: "main",
          }),
        );
        const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
        const claimed = yield* outbox.claimNext({ workerId: "w" });
        assert.isTrue(Option.isSome(claimed));
        if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
          yield* effects.place(claimed.value.request, {
            willRetry: true,
            effectId: claimed.value.id,
          });
          yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
        }
        const workerThreadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
        const base = control.threadProjection(workerThreadId);
        assert.isDefined(base);
        control.threadProjection = (id) =>
          id === workerThreadId
            ? ({
                ...base,
                runs: base!.runs.map((run) => ({ ...run, status: "completed" })),
              } as never)
            : undefined;
        yield* recovery.reconcileActiveAttempts;
        const sql = yield* SqlClient.SqlClient;
        const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
        assert.equal(row?.phase, "failed");
        const evidence = Store.decodeDeathEvidenceJson(row?.death_evidence_json ?? null);
        assert.equal(evidence?.kind, "exit-observed");
      }).pipe(Effect.provide(layer));
    },
  );
});

describe("R2 closure recovery", () => {
  const startPlaced = () =>
    Effect.gen(function* () {
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
      const sql = yield* SqlClient.SqlClient;
      yield* seedDispatchRoom({});
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      const launched = yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
        }),
      );
      const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      }
      return {
        service,
        recovery,
        sql,
        attempt,
        threadId: ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`),
      };
    });

  const setRunsStatus = (
    control: ReturnType<typeof makeControl>,
    threadId: ThreadId,
    status: "running" | "queued" | "completed",
  ) => {
    const base = control.threadProjection(threadId);
    assert.isDefined(base);
    const previous = control.threadProjection;
    control.threadProjection = (id) =>
      id === threadId
        ? ({ ...base!, runs: base!.runs.map((run) => ({ ...run, status })) } as never)
        : previous(id);
  };

  it.effect("recovers review_pending attempts without failing or cleaning up", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      const { service, recovery, sql, attempt, threadId } = yield* startPlaced();
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      setRunsStatus(control, threadId, "completed");
      yield* recovery.reconcileActiveAttempts;
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.phase, "review_pending");
      const evidence = Store.decodeDeathEvidenceJson(row?.death_evidence_json ?? null);
      assert.equal(evidence?.kind, "exit-observed");
      assert.equal(row?.cleanup_state, "none");
      const cleanupEffects = yield* sql`
        SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_type = 'dispatch.cleanup'
      `;
      assert.equal(cleanupEffects.length, 0);
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      const task = shown.bindings[0]!.binding.tasks[0]!;
      assert.equal(task.phase, "review_pending");
      assert.isTrue(task.current!.exited);

      control.gitHeads.push(H1, H1);
      const accepted = yield* provideTestCaller(
        service.accept({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          evidence: ["tests"],
          proofs: [{ ref: "tests", result: "pass" }],
        }),
      );
      assert.equal(accepted.bindings[0]!.binding.tasks[0]!.phase, "accepted");
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats a transient projection read error as unknown instead of dead", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      const { recovery, sql, attempt } = yield* startPlaced();
      control.threadProjectionFailure = () => ({ _tag: "TransientProjectionError" });
      yield* recovery.reconcileActiveAttempts;
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.phase, "running");
      assert.isNull(row?.death_evidence_json);
      assert.equal(row?.cleanup_state, "none");
      const cleanupEffects = yield* sql`
        SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_type = 'dispatch.cleanup'
      `;
      assert.equal(cleanupEffects.length, 0);

      control.threadProjectionFailure = () => ({
        _tag: "OrchestratorProjectionError",
        cause: { _tag: "ProjectionStoreThreadNotFoundError" },
      });
      yield* recovery.reconcileActiveAttempts;
      const recovered = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(recovered?.phase, "failed");
      const evidence = Store.decodeDeathEvidenceJson(recovered?.death_evidence_json ?? null);
      assert.equal(evidence?.kind, "identity-mismatch");
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not treat a queued-only worker run as terminal death", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      const { recovery, sql, attempt, threadId } = yield* startPlaced();
      setRunsStatus(control, threadId, "queued");
      yield* recovery.reconcileActiveAttempts;
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.phase, "running");
      assert.isNull(row?.death_evidence_json);
      assert.equal(row?.cleanup_state, "none");
    }).pipe(Effect.provide(layer));
  });

  it.effect("enqueues cleanup when recovering cancel_requested attempts", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      const { recovery, sql, attempt, threadId } = yield* startPlaced();
      yield* sql`
        UPDATE room_dispatch_attempts SET phase = 'cancel_requested', cleanup_state = 'none'
        WHERE dispatch_id = ${attempt.lease.dispatchId}
      `;
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          attempt_count, available_at, lease_owner, created_at, updated_at
        ) VALUES (
          'stop-eff', 'cmd-stop', ${threadId}, 'thread.stop',
          '{"type":"thread.stop"}', 'succeeded', 1, '2026-01-01T00:00:00.000Z',
          NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* recovery.reconcileActiveAttempts;
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.phase, "canceled");
      assert.equal(row?.cleanup_state, "pending");
      const cleanupEffects = yield* sql`
        SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_type = 'dispatch.cleanup'
      `;
      assert.equal(cleanupEffects.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "cancels an exited review_pending attempt with cleanup and deletes its resources",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        const { service, recovery, sql, attempt, threadId } = yield* startPlaced();
        const effects = yield* DispatchEffects.DispatchEffects;
        control.gitHeads.push(H1, H1);
        yield* provideTestCaller(
          service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
        );
        setRunsStatus(control, threadId, "completed");
        yield* recovery.reconcileActiveAttempts;
        const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
        assert.isTrue(shown.bindings[0]!.binding.tasks[0]!.current!.exited);
        const cancelled = yield* provideTestCaller(
          service.cancel({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            expectedVersion: shown.bindings[0]!.binding.version,
          } as never),
        );
        assert.equal(cancelled.bindings[0]!.binding.tasks[0]!.phase, "canceled");
        const pending = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
        assert.equal(pending?.cleanup_state, "pending");
        yield* effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: attempt.lease.dispatchId,
            epoch: 1,
            reason: "review-cancel",
          },
          { willRetry: true, effectId: "cleanup-review-cancel" },
        );
        const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
        assert.equal(row?.cleanup_state, "done");
        assert.equal(row?.phase, "canceled");
        assert.equal(control.threadCommands.length, 1);
        assert.equal(control.removedWorktrees.length, 1);
        assert.equal(control.deletedBranches.length, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("cancel preserves a failed attempt's retryability while cleaning up", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      const { service, sql, attempt, threadId } = yield* startPlaced();
      yield* provideTestCaller(service.workerReport({ threadId, outcome: "failed" }));
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "failed");
      const cancelled = yield* provideTestCaller(
        service.cancel({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          expectedVersion: shown.bindings[0]!.binding.version,
        } as never),
      );
      const task = cancelled.bindings[0]!.binding.tasks[0]!;
      assert.equal(task.phase, "failed");
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.cleanup_state, "pending");
      const retried = yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "retry",
          previous: attempt.lease.dispatchId,
          expectedVersion: cancelled.bindings[0]!.binding.version,
          projectId: PROJECT,
          baseRef: "main",
        }),
      );
      assert.equal(retried.bindings[0]!.binding.tasks[0]!.phase, "placing");
      assert.notEqual(
        retried.bindings[0]!.binding.tasks[0]!.current!.lease.dispatchId,
        attempt.lease.dispatchId,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not reset completed cleanup state during online recovery", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      const { service, recovery, sql, attempt } = yield* startPlaced();
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK }));
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed)) {
        const request = claimed.value.request;
        assert.equal(request.type, "dispatch.cleanup");
        if (request.type === "dispatch.cleanup") {
          yield* effects.cleanup(request, { willRetry: true, effectId: claimed.value.id });
        }
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      }
      const done = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(done?.phase, "canceled");
      assert.equal(done?.cleanup_state, "done");
      control.threadProjectionFailure = () => ({
        _tag: "OrchestratorProjectionError",
        cause: { _tag: "ProjectionStoreThreadNotFoundError" },
      });
      yield* recovery.reconcileActiveAttempts;
      const after = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(after?.phase, "canceled");
      assert.equal(after?.cleanup_state, "done");
      const cleanupRows = yield* sql<{ readonly status: string }>`
        SELECT status FROM orchestration_v2_effect_outbox
        WHERE effect_id = ${`dispatch:cleanup:${attempt.lease.dispatchId}:1`}
      `;
      assert.deepEqual(
        cleanupRows.map((row) => row.status),
        ["succeeded"],
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("rolls back the attempt CAS when binding state cannot be loaded or decoded", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      const { recovery, sql, attempt } = yield* startPlaced();
      const binding = yield* sql<{ readonly binding_id: string }>`
        SELECT binding_id FROM room_dispatch_bindings WHERE binding_id = ${BINDING}
      `;
      assert.equal(binding.length, 1);
      yield* sql`
        UPDATE room_dispatch_bindings SET state_json = '{"bad":true}'
        WHERE binding_id = ${BINDING}
      `;
      control.threadProjectionFailure = () => ({
        _tag: "OrchestratorProjectionError",
        cause: { _tag: "ProjectionStoreThreadNotFoundError" },
      });
      yield* recovery.reconcileActiveAttempts;
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.phase, "running");
      assert.equal(row?.cleanup_state, "none");
      const cleanupRows = yield* sql`
        SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_type = 'dispatch.cleanup'
      `;
      assert.equal(cleanupRows.length, 0);
    }).pipe(Effect.provide(layer));
  });
});

describe("R4 closure recovery pagination", () => {
  it.effect("recovers a new attempt past 32 older skipped rows", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const sql = yield* SqlClient.SqlClient;
      const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      const launched = yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
        }),
      );
      const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET status = 'cancelled'
        WHERE effect_id = ${`dispatch:place:${attempt.lease.dispatchId}:1`}
      `;
      yield* sql`
        UPDATE room_dispatch_attempts
        SET updated_at = '2026-09-01T00:00:00.000Z'
        WHERE dispatch_id = ${attempt.lease.dispatchId}
      `;
      const old = "2026-01-01T00:00:00.000Z";
      for (let index = 0; index < 40; index += 1) {
        yield* sql`
          INSERT INTO room_dispatch_attempts (
            dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
            lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
            placement_status, cleanup_state, created_at, updated_at
          ) VALUES (
            ${`att-old-${index}`}, ${BINDING}, ${ROOM}, NULL, ${`old-${index}`}, 1, 'placing', 1,
            NULL, 0, 1, '{}', ${PROJECT}, NULL, 'pending', 'none', ${old}, ${old}
          )
        `;
      }
      yield* recovery.reconcileActiveAttempts;
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.phase, "failed");
      assert.equal(row?.cleanup_state, "pending");
      const cleanup = yield* sql`
        SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_type = 'dispatch.cleanup'
      `;
      assert.equal(cleanup.length, 1);
      const oldRows = yield* sql<{ readonly phase: string }>`
        SELECT phase FROM room_dispatch_attempts WHERE dispatch_id LIKE 'att-old-%' LIMIT 1
      `;
      assert.equal(oldRows[0]?.phase, "placing");
    }).pipe(Effect.provide(layer));
  });

  it.effect("process-loss recovery drains more than 64 attempts", () =>
    Effect.gen(function* () {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      yield* Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const service = yield* DispatchService.DispatchService;
        const sql = yield* SqlClient.SqlClient;
        const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
        yield* provideTestCaller(
          service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
        );
        const old = "2026-01-01T00:00:00.000Z";
        for (let index = 0; index < 70; index += 1) {
          yield* sql`
            INSERT INTO room_dispatch_attempts (
              dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
              lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
              placement_status, cleanup_state, created_at, updated_at
            ) VALUES (
              ${`att-drain-${index}`}, ${BINDING}, ${ROOM}, NULL, ${`drain-${index}`}, 1,
              'placing', 1, 'old-boot', 0, 1, '{}', ${PROJECT}, NULL, 'pending', 'none',
              ${old}, ${old}
            )
          `;
        }
        const result = yield* recovery.reconcileAfterProcessLoss;
        assert.deepEqual(result, { requeued: 0, cancelled: 0 });
        const remaining = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM room_dispatch_attempts WHERE phase != 'failed'
        `;
        assert.equal(remaining[0]?.count, 0);
      }).pipe(Effect.provide(layer));
    }),
  );
});
