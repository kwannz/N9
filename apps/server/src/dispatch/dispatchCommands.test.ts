// 职责：dispatch 命令面端到端回归（bind/launch/place/report/accept/close、重放、版本冲突）。
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DispatchAttemptId,
  DispatchBindingId,
  DispatchError,
  DispatchTaskId,
  RoomMemberInstanceId,
  type ManagedPolicySummary,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  RoomId,
  ThreadId,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as DispatchEffects from "./DispatchEffects.ts";
import * as DispatchService from "./DispatchService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Store from "./DispatchStore.ts";
import { dispatchThreadId } from "./dispatchStreams.ts";
import {
  makeControl,
  makeDispatchTestLayer,
  provideTestCaller,
  seedDispatchRoom,
} from "./testHarness.ts";

const ROOM = RoomId.make("room-1");
const PROJECT = "proj-1" as ProjectId;
const BINDING = DispatchBindingId.make("b1");
const TASK = DispatchTaskId.make("A");

const node = {
  task: TASK,
  parent: null,
  dependencies: [],
  inputs: [],
  rules: [{ key: "tests", kind: "artifact" as const, issuer: "workspace" }],
  reviewer: "owner" as const,
  merge: null,
};

const drainOutbox = (
  outbox: EffectOutbox.EffectOutboxV2Shape,
  effects: DispatchEffects.DispatchEffectsShape,
) =>
  Effect.gen(function* () {
    let published = 0;
    for (;;) {
      const claimed = yield* outbox.claimNext({ workerId: "test-worker" });
      if (Option.isNone(claimed)) return published;
      const effect = claimed.value;
      if (effect.request.type === "dispatch.publish") {
        yield* effects.publish(effect.request, { willRetry: true, effectId: effect.id });
        published += 1;
      } else if (effect.request.type === "dispatch.cleanup") {
        yield* effects.cleanup(effect.request, { willRetry: true, effectId: effect.id });
      }
      yield* outbox.succeed({ effectId: effect.id, workerId: "test-worker" });
    }
  });

describe("dispatch commands", () => {
  it.effect("runs bind -> launch -> place -> report -> accept -> publish -> close", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;

      const bound = yield* provideTestCaller(
        service.bind({
          commandId: CommandId.make("cmd-bind"),
          roomId: ROOM,
          bindingId: BINDING,
          nodes: [node],
          expectedVersion: 0,
        }),
      );
      assert.equal(bound.bindings[0]!.binding.tasks[0]!.phase, "ready");

      const launched = yield* provideTestCaller(
        service.launch({
          commandId: CommandId.make("cmd-launch"),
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
      assert.equal(launched.bindings[0]!.binding.tasks[0]!.phase, "placing");
      const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
      const workerThreadId = dispatchThreadId(attempt.lease.dispatchId);

      const claimed = yield* outbox.claimNext({ workerId: "test-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        assert.isTrue(
          yield* outbox.succeed({ effectId: claimed.value.id, workerId: "test-worker" }),
        );
      }
      const placed = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(placed.bindings[0]!.binding.tasks[0]!.phase, "running");

      const H1 = "a".repeat(40);
      control.gitHeads.push(H1, H1);
      const reported = yield* service.workerReport({
        threadId: workerThreadId,
        outcome: "succeeded",
        artifact: "output",
      });
      assert.equal(reported.bindings[0]!.binding.tasks[0]!.phase, "review_pending");
      assert.equal(reported.bindings[0]!.binding.tasks[0]!.current!.artifact, H1);

      const base = control.threadProjection(workerThreadId) as OrchestrationV2ThreadProjection;
      const done = {
        ...base,
        runs: base.runs.map((run) => ({ ...run, status: "completed" as const })),
      } as unknown as OrchestrationV2ThreadProjection;
      control.threadProjection = (id) => (id === workerThreadId ? done : undefined);
      control.gitHeads.push(H1, H1);
      const accepted = yield* provideTestCaller(
        service.accept({
          commandId: CommandId.make("cmd-accept"),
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

      const published = yield* drainOutbox(outbox, effects);
      assert.equal(published, 4);

      const receipts = yield* provideTestCaller(service.receipts({ roomId: ROOM }));
      assert.equal(receipts.receipts.length, 2);
      assert.isTrue(receipts.receipts.every((receipt) => receipt.visible));

      const closed = yield* provideTestCaller(service.close({ roomId: ROOM, bindingId: BINDING }));
      assert.isTrue(closed.bindings[0]!.binding.closed);
    }).pipe(Effect.provide(layer));
  });
});

describe("R2 closure dispatch command safety", () => {
  const bindAndLaunch = (extra: Record<string, unknown> = {}) =>
    Effect.gen(function* () {
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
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
          ...extra,
        } as never),
      );
      const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
      return { service, effects, outbox, attempt };
    });

  it.effect("ignores client-supplied worker thread and assigns the server route thread", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const existingThread = ThreadId.make("existing-user-thread");
      control.threadShell = (id) =>
        id === existingThread
          ? ({
              id: existingThread,
              projectId: PROJECT,
              worktreePath: "/tmp/existing-user-worktree",
              branch: "dispatch/att-safe",
              deletedAt: null,
            } as never)
          : null;
      const { attempt } = yield* bindAndLaunch({
        dispatchId: "att-safe",
        worker: existingThread,
      });
      assert.equal(attempt.lease.route?.threadId, dispatchThreadId("att-safe"));
      assert.equal(attempt.lease.worker, dispatchThreadId("att-safe"));
      assert.notEqual(attempt.lease.route?.threadId, existingThread);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects dispatchId reuse instead of colliding with existing attempts", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, attempt } = yield* bindAndLaunch({ dispatchId: "att-same" });
      const error = yield* Effect.flip(
        provideTestCaller(
          service.launch({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            mode: "retry",
            previous: attempt.lease.dispatchId,
            expectedVersion: 2,
            projectId: PROJECT,
            baseRef: "main",
            dispatchId: DispatchAttemptId.make("att-same"),
          }),
        ),
      );
      assert.equal(error.code, "dispatch_reused");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects launch when the room is paused or its route generation moved", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const sql = yield* SqlClient.SqlClient;
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      yield* sql`UPDATE rooms SET paused = 1, route_generation = route_generation + 1 WHERE room_id = ${ROOM}`;
      const error = yield* Effect.flip(
        provideTestCaller(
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
        ),
      );
      assert.equal(error.code, "route_unavailable");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails report records cleanup and retry exits the failed attempt", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, effects, outbox, attempt } = yield* bindAndLaunch();
      const claimed = yield* outbox.claimNext({ workerId: "test-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "test-worker" });
      }
      const workerThreadId = dispatchThreadId(attempt.lease.dispatchId);
      yield* service.workerReport({ threadId: workerThreadId, outcome: "failed" });
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      const task = shown.bindings[0]!.binding.tasks[0]!;
      assert.equal(task.phase, "failed");
      assert.isTrue(task.current!.exited);
      const cleanup = yield* outbox.get(`dispatch:cleanup:${attempt.lease.dispatchId}:1`);
      assert.isTrue(Option.isSome(cleanup));
      assert.equal(Option.getOrThrow(cleanup).status, "pending");

      const retried = yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "retry",
          previous: attempt.lease.dispatchId,
          expectedVersion: shown.bindings[0]!.binding.version,
          projectId: PROJECT,
          baseRef: "main",
        }),
      );
      const nextTask = retried.bindings[0]!.binding.tasks[0]!;
      assert.equal(nextTask.phase, "placing");
      assert.notEqual(nextTask.current!.lease.dispatchId, attempt.lease.dispatchId);
    }).pipe(Effect.provide(layer));
  });

  it.effect("stop during placing cancels place, enqueues cleanup and advances phase", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, outbox, attempt } = yield* bindAndLaunch();
      const sql = yield* SqlClient.SqlClient;
      const stopped = yield* provideTestCaller(
        service.stop({
          roomId: ROOM,
          bindingId: BINDING,
          route: attempt.lease.route!,
          scope: "round",
        }),
      );
      assert.equal(stopped.bindings[0]!.binding.tasks[0]!.phase, "cancel_requested");
      const place = yield* outbox.get(`dispatch:place:${attempt.lease.dispatchId}:1`);
      assert.equal(Option.getOrThrow(place).status, "cancelled");
      const cleanup = yield* outbox.get(`dispatch:cleanup:${attempt.lease.dispatchId}:1`);
      assert.equal(Option.getOrThrow(cleanup).status, "pending");
      const rows = yield* sql<{ readonly cleanup_state: string }>`
        SELECT cleanup_state FROM room_dispatch_attempts WHERE dispatch_id = ${attempt.lease.dispatchId}
      `;
      assert.equal(rows[0]?.cleanup_state, "pending");
    }).pipe(Effect.provide(layer));
  });
});

describe("R3 dispatch closure", () => {
  it.effect("rejects a pruned dispatchId reuse across bindings", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const dispatchId = "att-pruned-reuse";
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
          dispatchId: DispatchAttemptId.make(dispatchId),
        }),
      );
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      }
      const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
      const threadId = dispatchThreadId(dispatchId);
      yield* provideTestCaller(service.workerReport({ threadId, outcome: "failed" }));
      yield* drainOutbox(outbox, effects);
      control.threadShell = () => null;
      const old = "2026-08-01T00:00:00.000Z";
      yield* sql`
        UPDATE room_dispatch_attempts SET updated_at = ${old}
        WHERE dispatch_id = ${attempt.lease.dispatchId}
      `;
      const pruned = yield* Store.pruneDispatchData(sql, {
        nowIso: "2026-09-01T00:00:00.000Z",
        cutoffIso: "2026-08-25T00:00:00.000Z",
        batch: 100,
      });
      assert.equal(pruned.attempts, 1);
      const binding2 = DispatchBindingId.make("b2");
      yield* provideTestCaller(
        service.bind({
          roomId: ROOM,
          bindingId: binding2,
          nodes: [node],
          expectedVersion: 0,
        }),
      );
      const reused = yield* Effect.exit(
        provideTestCaller(
          service.launch({
            roomId: ROOM,
            bindingId: binding2,
            task: TASK,
            mode: "initial",
            previous: null,
            expectedVersion: 1,
            projectId: PROJECT,
            baseRef: "main",
            dispatchId: DispatchAttemptId.make(dispatchId),
          }),
        ),
      );
      assert.isTrue(Exit.isFailure(reused));
    }).pipe(Effect.provide(layer));
  });

  it.effect("makes check rules reachable through wait/signal and accepts with proof", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const H1 = "a".repeat(40);
      const checkNode = {
        ...node,
        rules: [{ key: "tests", kind: "check" as const, issuer: "ci" }],
      };
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [checkNode], expectedVersion: 0 }),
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
      const threadId = dispatchThreadId(attempt.lease.dispatchId);
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      }
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      const base = control.threadProjection(threadId) as OrchestrationV2ThreadProjection;
      control.threadProjection = (id) =>
        id === threadId
          ? ({
              ...base,
              runs: base.runs.map((run) => ({ ...run, status: "completed" as const })),
            } as never)
          : undefined;
      yield* provideTestCaller(
        service.wait({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          wait: "w1",
          provider: "ci",
          resource: "tests",
          digest: H1,
          deadline: 4_000_000_000_000,
        }),
      );
      yield* provideTestCaller(
        service.signal({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          wait: "w1",
          provider: "ci",
          resource: "tests",
          digest: H1,
        }),
      );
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

  it.effect("fences progress on pause and still stops an old route generation", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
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
      const claim = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claim));
      if (Option.isSome(claim) && claim.value.request.type === "dispatch.place") {
        yield* effects.place(claim.value.request, {
          willRetry: true,
          effectId: claim.value.id,
        });
        yield* outbox.succeed({ effectId: claim.value.id, workerId: "w" });
      }
      const threadId = dispatchThreadId(attempt.lease.dispatchId);
      yield* sql`UPDATE rooms SET paused = 1 WHERE room_id = ${ROOM}`;
      const paused = yield* Effect.flip(
        provideTestCaller(service.workerProgress({ threadId, body: "paused" })),
      );
      assert.equal(paused.code, "route_unavailable");
      yield* sql`
        UPDATE rooms SET paused = 0, route_generation = route_generation + 1
        WHERE room_id = ${ROOM}
      `;
      const stopped = yield* provideTestCaller(
        service.stop({
          roomId: ROOM,
          bindingId: BINDING,
          route: attempt.lease.route!,
          scope: "round",
        }),
      );
      assert.equal(stopped.bindings[0]!.binding.tasks[0]!.phase, "cancel_requested");
    }).pipe(Effect.provide(layer));
  });

  it.effect("accepts and answers escalations when the reviewer is a member instance", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const H1 = "a".repeat(40);
      const reviewer = RoomMemberInstanceId.make("rmi:reviewer-1");
      const memberNode = { ...node, reviewer };
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [memberNode], expectedVersion: 0 }),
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
      const threadId = dispatchThreadId(attempt.lease.dispatchId);
      const claim = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claim));
      if (Option.isNone(claim) || claim.value.request.type !== "dispatch.place") return;
      yield* effects.place(claim.value.request, {
        willRetry: true,
        effectId: claim.value.id,
      });
      yield* outbox.succeed({ effectId: claim.value.id, workerId: "w" });
      yield* provideTestCaller(
        service.workerAsk({ threadId, question: "need", decision: "d1", user: reviewer }),
      );
      const answered = yield* provideTestCaller(
        service.answer({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          question: "need",
          decision: "d1",
          answer: "go",
        }),
      );
      const q = answered.bindings[0]!.binding.tasks[0]!.current!.questions.at(-1)!;
      assert.equal(q.answer, "go");
      const restBase = control.threadProjection(threadId) as OrchestrationV2ThreadProjection;
      control.threadProjection = (id) =>
        id === threadId
          ? ({
              ...restBase,
              runs: restBase.runs.map((run) => ({ ...run, status: "completed" as const })),
            } as never)
          : undefined;
      control.gitHeads.push(H1, H1);
      const reported = yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      assert.equal(reported.bindings[0]!.binding.tasks[0]!.phase, "review_pending");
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

  it.effect("applies the member baseline ceiling and launch model selection", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-01T00:00:00.000Z";
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`
        INSERT INTO room_member_instances (
          instance_id, room_id, template_id, pinned_version, status,
          display_name, baseline_json, overrides_json, folder_access_json,
          capabilities_json, joined_at, created_at, updated_at
        ) VALUES (
          'rmi:agent-1', ${ROOM}, 'tpl:test', 1, 'active',
          'Agent',
          ${JSON.stringify({
            persona: "p",
            defaultModel: { instanceId: "n9", model: "deepseek-chat" },
            runtimeModeLimit: "approval-required",
            allowMcp: true,
          })},
          '{}', '{"kind":"all_mounted"}', '[]', ${now}, ${now}, ${now}
        )
      `;
      yield* provideTestCaller(
        service.bind({
          roomId: ROOM,
          bindingId: BINDING,
          nodes: [node],
          expectedVersion: 0,
        }),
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
          instanceId: RoomMemberInstanceId.make("rmi:agent-1"),
          modelSelection: { instanceId: "n9", model: "custom-model" },
          runtimeMode: "full-access",
        } as never),
      );
      const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      yield* effects.place(claimed.value.request, {
        willRetry: true,
        effectId: claimed.value.id,
      });
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.worktree_owned, 1);
      assert.equal(control.launchCalls[0]?.runtimeMode, "approval-required");
      assert.equal(control.launchCalls[0]?.modelSelection?.model, "custom-model");
    }).pipe(Effect.provide(layer));
  });
});

describe("R4 closure commands", () => {
  const H1 = "a".repeat(40);
  const H0 = "b".repeat(40);
  const checkNode = {
    task: TASK,
    parent: null,
    dependencies: [],
    inputs: [],
    rules: [{ key: "tests", kind: "check" as const, issuer: "ci" }],
    reviewer: "owner" as const,
    merge: null,
  };
  const artifactNode = {
    ...node,
    rules: [{ key: "tests", kind: "artifact" as const, issuer: "workspace" }],
  };

  const start = (nodePlan: unknown, options: { readonly dispatchId?: string } = {}) =>
    Effect.gen(function* () {
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      yield* provideTestCaller(
        service.bind({
          roomId: ROOM,
          bindingId: BINDING,
          nodes: [nodePlan],
          expectedVersion: 0,
        } as never),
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
          ...(options.dispatchId === undefined
            ? {}
            : { dispatchId: DispatchAttemptId.make(options.dispatchId) }),
        } as never),
      );
      const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
      const threadId = dispatchThreadId(attempt.lease.dispatchId);
      const claimedEffect = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimedEffect));
      if (Option.isNone(claimedEffect) || claimedEffect.value.request.type !== "dispatch.place") {
        return yield* Effect.die("expected place effect");
      }
      yield* effects.place(claimedEffect.value.request, {
        willRetry: true,
        effectId: claimedEffect.value.id,
      });
      yield* outbox.succeed({ effectId: claimedEffect.value.id, workerId: "w" });
      return { service, threadId, attempt, sql };
    });

  it.effect("rejects worker self-signal and accepts only a trusted reviewer signal", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, threadId, attempt } = yield* start(checkNode);
      yield* service.workerWait({
        threadId,
        wait: "w1",
        provider: "ci",
        resource: "tests",
        digest: H1,
      });
      control.gitHeads.push(H1, H1);
      yield* service.workerReport({ threadId, outcome: "succeeded", artifact: "output" });
      const base = control.threadProjection(threadId) as OrchestrationV2ThreadProjection;
      control.threadProjection = (id) =>
        id === threadId
          ? ({
              ...base,
              runs: base.runs.map((run) => ({ ...run, status: "completed" as const })),
            } as never)
          : undefined;
      const selfAccepted = yield* Effect.flip(
        provideTestCaller(
          service.accept({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            dispatchId: attempt.lease.dispatchId,
            epoch: 1,
            evidence: ["tests"],
            proofs: [{ ref: "tests", result: "pass" }],
          }),
        ),
      );
      assert.equal(selfAccepted.code, "not_reviewable");
      const wrongProvider = yield* Effect.flip(
        provideTestCaller(
          service.signal({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            dispatchId: attempt.lease.dispatchId,
            epoch: 1,
            wait: "w1",
            provider: "evil",
            resource: "tests",
            digest: H1,
          }),
        ),
      );
      assert.equal(wrongProvider.code, "stale_signal");
      const signaled = yield* provideTestCaller(
        service.signal({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          wait: "w1",
          provider: "ci",
          resource: "tests",
          digest: H1,
        }),
      );
      assert.equal(
        signaled.bindings[0]!.binding.tasks[0]!.current!.waits.find((entry) => entry.wait === "w1")
          ?.attestedBy,
        "owner",
      );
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

  it.effect(
    "expires stale waits, allows replacement, and ignores stale-digest waits on report",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const { service, threadId, attempt } = yield* start(checkNode);
        yield* service.workerWait({
          threadId,
          wait: "w0",
          provider: "ci",
          resource: "tests",
          digest: H0,
        });
        control.gitHeads.push(H1, H1);
        yield* service.workerReport({ threadId, outcome: "succeeded", artifact: "output" });
        const base = control.threadProjection(threadId) as OrchestrationV2ThreadProjection;
        control.threadProjection = (id) =>
          id === threadId
            ? ({
                ...base,
                runs: base.runs.map((run) => ({ ...run, status: "completed" as const })),
              } as never)
            : undefined;
        const shownReport = yield* service.show({ roomId: ROOM, bindingId: BINDING });
        assert.equal(shownReport.bindings[0]!.binding.tasks[0]!.phase, "review_pending");
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        yield* service.workerWait({
          threadId,
          wait: "w1",
          provider: "ci",
          resource: "tests",
          digest: H1,
          deadline: nowMs + 60_000,
        });
        yield* TestClock.adjust(Duration.millis(120_000));
        const expiredSignal = yield* Effect.flip(
          provideTestCaller(
            service.signal({
              roomId: ROOM,
              bindingId: BINDING,
              task: TASK,
              dispatchId: attempt.lease.dispatchId,
              epoch: 1,
              wait: "w1",
              provider: "ci",
              resource: "tests",
              digest: H1,
            }),
          ),
        );
        assert.equal(expiredSignal.code, "stale_signal");
        control.gitHeads.push(H1);
        const staleAccept = yield* Effect.flip(
          provideTestCaller(
            service.accept({
              roomId: ROOM,
              bindingId: BINDING,
              task: TASK,
              dispatchId: attempt.lease.dispatchId,
              epoch: 1,
              evidence: ["tests"],
              proofs: [{ ref: "tests", result: "pass" }],
            }),
          ),
        );
        assert.equal(staleAccept.code, "invalid_evidence", staleAccept.message);
        yield* service.workerWait({
          threadId,
          wait: "w2",
          provider: "ci",
          resource: "tests",
          digest: H1,
          deadline: nowMs + 300_000,
        });
        yield* provideTestCaller(
          service.signal({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            dispatchId: attempt.lease.dispatchId,
            epoch: 1,
            wait: "w2",
            provider: "ci",
            resource: "tests",
            digest: H1,
          }),
        );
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
    },
  );

  it.effect("preserves attested wait evidence when a newer wait supersedes the same check", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, threadId, attempt } = yield* start(checkNode);
      yield* service.workerWait({
        threadId,
        wait: "w1",
        provider: "ci",
        resource: "tests",
        digest: H1,
      });
      control.gitHeads.push(H1, H1);
      yield* service.workerReport({ threadId, outcome: "succeeded", artifact: "output" });
      const base = control.threadProjection(threadId) as OrchestrationV2ThreadProjection;
      control.threadProjection = (id) =>
        id === threadId
          ? ({
              ...base,
              runs: base.runs.map((run) => ({ ...run, status: "completed" as const })),
            } as never)
          : undefined;
      yield* provideTestCaller(
        service.signal({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          wait: "w1",
          provider: "ci",
          resource: "tests",
          digest: H1,
        }),
      );
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      yield* service.workerWait({
        threadId,
        wait: "w2",
        provider: "ci",
        resource: "tests",
        digest: H1,
        deadline: nowMs + 60_000,
      });
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      const waits = shown.bindings[0]!.binding.tasks[0]!.current!.waits;
      assert.equal(waits.find((entry) => entry.wait === "w1")?.attestedBy, "owner");
      assert.isTrue(waits.some((entry) => entry.wait === "w2"));
      yield* TestClock.adjust(Duration.millis(120_000));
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

  it.effect("does not resurrect a cleaned terminal attempt when another task launches", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const taskB = DispatchTaskId.make("B");
      const nodeB = { ...node, task: taskB };
      yield* provideTestCaller(
        service.bind({
          roomId: ROOM,
          bindingId: BINDING,
          nodes: [node, nodeB],
          expectedVersion: 0,
        }),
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
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") {
        return yield* Effect.die("expected place effect");
      }
      yield* effects.place(claimed.value.request, {
        willRetry: true,
        effectId: claimed.value.id,
      });
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "place-worker" });
      yield* provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK }));
      const cleanupClaimed = yield* outbox.claimNext({ workerId: "cleanup-worker" });
      assert.isTrue(Option.isSome(cleanupClaimed));
      if (
        Option.isNone(cleanupClaimed) ||
        cleanupClaimed.value.request.type !== "dispatch.cleanup"
      ) {
        return yield* Effect.die("expected cleanup effect");
      }
      yield* effects.cleanup(cleanupClaimed.value.request, {
        willRetry: true,
        effectId: cleanupClaimed.value.id,
      });
      yield* outbox.succeed({ effectId: cleanupClaimed.value.id, workerId: "cleanup-worker" });
      const cleaned = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(cleaned?.phase, "canceled");
      assert.equal(cleaned?.cleanup_state, "done");
      assert.equal(cleaned?.live, 0);
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: taskB,
          mode: "initial",
          previous: null,
          expectedVersion: shown.bindings[0]!.binding.version,
          projectId: PROJECT,
          baseRef: "main",
        }),
      );
      const stillClean = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(stillClean?.live, 0);
      const old = "2026-08-01T00:00:00.000Z";
      yield* sql`
        UPDATE room_dispatch_attempts SET updated_at = ${old}
        WHERE dispatch_id = ${attempt.lease.dispatchId}
      `;
      const pruned = yield* Store.pruneDispatchData(sql, {
        nowIso: "2026-09-01T00:00:00.000Z",
        cutoffIso: "2026-08-25T00:00:00.000Z",
        batch: 100,
      });
      assert.equal(pruned.attempts, 1);
      const removed = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.isUndefined(removed);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps dispatch ids reserved across room deletion", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { sql, service } = yield* start(node, { dispatchId: "att-room-delete-reuse" });
      yield* sql`PRAGMA foreign_keys = ON`;
      const before = yield* sql<{ readonly dispatch_id: string }>`
        SELECT dispatch_id FROM room_dispatch_used_ids WHERE dispatch_id = 'att-room-delete-reuse'
      `;
      assert.equal(before.length, 1);
      yield* sql`DELETE FROM rooms WHERE room_id = ${ROOM}`;
      const after = yield* sql<{ readonly dispatch_id: string }>`
        SELECT dispatch_id FROM room_dispatch_used_ids WHERE dispatch_id = 'att-room-delete-reuse'
      `;
      assert.equal(after.length, 1);
      const room2 = RoomId.make("room-2");
      yield* seedDispatchRoom({ roomId: "room-2" });
      const binding2 = DispatchBindingId.make("b2");
      yield* provideTestCaller(
        service.bind({ roomId: room2, bindingId: binding2, nodes: [node], expectedVersion: 0 }),
      );
      const reuse = yield* Effect.flip(
        provideTestCaller(
          service.launch({
            roomId: room2,
            bindingId: binding2,
            task: TASK,
            mode: "initial",
            previous: null,
            expectedVersion: 1,
            projectId: PROJECT,
            baseRef: "main",
            dispatchId: DispatchAttemptId.make("att-room-delete-reuse"),
          }),
        ),
      );
      assert.equal(reuse.code, "dispatch_reused");
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps accepted live attempts through prune and followUp", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { sql, service, attempt, threadId } = yield* start(artifactNode);
      control.gitHeads.push(H1, H1);
      yield* service.workerReport({ threadId, outcome: "succeeded", artifact: "output" });
      const base = control.threadProjection(threadId) as OrchestrationV2ThreadProjection;
      control.threadProjection = (id) =>
        id === threadId
          ? ({
              ...base,
              runs: base.runs.map((run) => ({ ...run, status: "completed" as const })),
            } as never)
          : undefined;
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
      yield* sql`UPDATE room_dispatch_attempts SET updated_at = '2026-01-01T00:00:00.000Z' WHERE dispatch_id = ${attempt.lease.dispatchId}`;
      const pruned = yield* Store.pruneDispatchData(sql, {
        nowIso: "2026-09-01T00:00:00.000Z",
        cutoffIso: "2026-08-25T00:00:00.000Z",
        batch: 100,
      });
      assert.equal(pruned.attempts, 0);
      const kept = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(kept?.live, 1);
      assert.equal(kept?.thread_owned, 1);
      assert.equal(kept?.worktree_owned, 1);
      assert.equal(kept?.cleanup_state, "none");
      const followUpNode = { ...artifactNode, task: DispatchTaskId.make("B") };
      yield* provideTestCaller(
        service.followUp({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          node: followUpNode,
          expectedVersion: accepted.bindings[0]!.binding.version,
        } as never),
      );
      const revived = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(revived?.live, 1);
      assert.equal(revived?.thread_owned, 1);
      assert.equal(revived?.worktree_owned, 1);
      assert.equal(revived?.worktree_path, kept?.worktree_path);
      assert.isNotNull(revived?.thread_id);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fences wait and signal RPCs on paused rooms and old route generations", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, attempt } = yield* start(checkNode);
      yield* provideTestCaller(
        service.wait({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          wait: "w1",
          provider: "ci",
          resource: "tests",
          digest: H1,
          deadline: 4_000_000_000_000,
        } as never),
      );
      const pauseSql = yield* SqlClient.SqlClient;
      yield* pauseSql`UPDATE rooms SET paused = 1 WHERE room_id = ${ROOM}`;
      const pausedSignal = yield* Effect.flip(
        provideTestCaller(
          service.signal({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            dispatchId: attempt.lease.dispatchId,
            epoch: 1,
            wait: "w1",
            provider: "ci",
            resource: "tests",
            digest: H1,
          }),
        ),
      );
      assert.equal(pausedSignal.code, "route_unavailable");
      const pausedWait = yield* Effect.flip(
        provideTestCaller(
          service.wait({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            dispatchId: attempt.lease.dispatchId,
            epoch: 1,
            wait: "w2",
            provider: "ci",
            resource: "tests",
            digest: H1,
            deadline: 4_000_000_000_000,
          }),
        ),
      );
      assert.equal(pausedWait.code, "route_unavailable");
      yield* pauseSql`UPDATE rooms SET paused = 0, route_generation = route_generation + 1 WHERE room_id = ${ROOM}`;
      const oldSignal = yield* Effect.flip(
        provideTestCaller(
          service.signal({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            dispatchId: attempt.lease.dispatchId,
            epoch: 1,
            wait: "w1",
            provider: "ci",
            resource: "tests",
            digest: H1,
          }),
        ),
      );
      assert.equal(oldSignal.code, "route_unavailable");
      const oldWait = yield* Effect.flip(
        provideTestCaller(
          service.wait({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            dispatchId: attempt.lease.dispatchId,
            epoch: 1,
            wait: "w2",
            provider: "ci",
            resource: "tests",
            digest: H1,
            deadline: 4_000_000_000_000,
          }),
        ),
      );
      assert.equal(oldWait.code, "route_unavailable");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects an artifact ref that collides with a rule key", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, threadId } = yield* start(artifactNode);
      const collision = yield* Effect.flip(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "tests" }),
      );
      assert.equal(collision.code, "invalid_request");
      control.gitHeads.push(H1, H1);
      const reported = yield* service.workerReport({
        threadId,
        outcome: "succeeded",
        artifact: "output",
      });
      assert.equal(reported.bindings[0]!.binding.tasks[0]!.phase, "review_pending");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rolls back cancel when attempt persistence errors", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { sql, service } = yield* start(checkNode);
      yield* sql`DROP TABLE room_dispatch_attempts`;
      const error = yield* Effect.flip(
        provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK })),
      );
      assert.equal(error.code, "internal");
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "running");
    }).pipe(Effect.provide(layer));
  });
});

describe("legacy room dispatch guards", () => {
  it.effect("rejects route, placement, bind, and launch on an unbound legacy room", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      const service = yield* DispatchService.DispatchService;
      yield* seedDispatchRoom({});
      yield* provideTestCaller(
        service.bind({
          commandId: CommandId.make("cmd-legacy-bind"),
          roomId: ROOM,
          bindingId: BINDING,
          nodes: [node],
          expectedVersion: 0,
        }),
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE rooms SET project_binding = 'legacy' WHERE room_id = ${ROOM}`;
      const route = {
        roomId: ROOM,
        routeGeneration: 1,
        instanceId: null,
        threadId: ThreadId.make("thread:legacy-guard"),
      };
      const access = yield* DispatchService.resolveRouteAccess(sql, route);
      assert.isFalse(access.allowed);
      assert.isFalse(access.active);
      const placement = yield* DispatchService.resolvePlacementFolder(sql, {
        roomId: ROOM,
        instanceId: null,
        projectId: PROJECT,
      }).pipe(Effect.flip);
      assert.instanceOf(placement, DispatchError);
      assert.strictEqual(placement.code, "folder_not_allowed");
      assert.include(placement.message, "not bound to a project");
      const launched = yield* provideTestCaller(
        service.launch({
          commandId: CommandId.make("cmd-legacy-launch"),
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(launched.code, "invalid_request");
      assert.include(launched.message, "not bound to a project");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects binding a legacy room", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({ projectBinding: "legacy" });
      const service = yield* DispatchService.DispatchService;
      const refused = yield* provideTestCaller(
        service.bind({
          commandId: CommandId.make("cmd-legacy-room-bind"),
          roomId: ROOM,
          bindingId: BINDING,
          nodes: [node],
          expectedVersion: 0,
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(refused.code, "invalid_request");
      assert.include(refused.message, "not bound to a project");
    }).pipe(Effect.provide(layer));
  });
});

describe("R4 dispatch placement runtime bounds", () => {
  const cases = [
    {
      name: "host ceiling for owner dispatch",
      hostMode: "approval-required",
      orgCeiling: "full-access",
      instanceId: null,
      expected: "approval-required",
    },
    {
      name: "missing host projection",
      hostMode: null,
      orgCeiling: "full-access",
      instanceId: null,
      expected: "approval-required",
    },
    {
      name: "organization ceiling for owner dispatch",
      hostMode: "full-access",
      orgCeiling: "auto-accept-edits",
      instanceId: null,
      expected: "auto-accept-edits",
    },
    {
      name: "organization ceiling for member dispatch",
      hostMode: "full-access",
      orgCeiling: "auto-accept-edits",
      instanceId: RoomMemberInstanceId.make("rmi:r4-full"),
      expected: "auto-accept-edits",
    },
  ] as const;

  it.effect.each(cases)("R4 clamps $name", (input) => {
    const control = makeControl();
    const managedPolicy: ManagedPolicySummary | undefined =
      input.orgCeiling === "full-access"
        ? undefined
        : {
            organization: "Acme",
            lockedSettings: [],
            limits: { maxRuntimeMode: input.orgCeiling },
          };
    const { layer } = makeDispatchTestLayer(
      control,
      managedPolicy === undefined ? {} : { managedPolicy },
    );
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-01T00:00:00.000Z";
      yield* sql`
        UPDATE rooms
        SET runtime_mode_ceiling = 'full-access', host_thread_id = 'thread:host-r4'
        WHERE room_id = ${ROOM}
      `;
      if (input.hostMode !== null) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            'thread:host-r4', 'proj-1', 'host', 'claudeAgent', ${input.hostMode}, 'default',
            ${now}, ${now}, '{}'
          )
        `;
      }
      if (input.instanceId !== null) {
        yield* sql`PRAGMA foreign_keys = OFF`;
        yield* sql`
          INSERT INTO room_member_instances (
            instance_id, room_id, template_id, pinned_version, status, display_name,
            baseline_json, overrides_json, folder_access_json, capabilities_json,
            joined_at, created_at, updated_at
          ) VALUES (
            ${input.instanceId}, ${ROOM}, 'tpl:test', 1, 'active', 'Member',
            '{"persona":"p","defaultModel":{"instanceId":"claudeAgent","model":"claude-sonnet-4-5"},"runtimeModeLimit":"full-access","allowMcp":true,"skills":[],"seedNotes":[]}',
            '{}', '{"kind":"all_mounted"}', '[]', ${now}, ${now}, ${now}
          )
        `;
      }
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* provideTestCaller(
        service.bind({
          commandId: CommandId.make(`cmd-r4-bind-${input.name}`),
          roomId: ROOM,
          bindingId: BINDING,
          nodes: [node],
          expectedVersion: 0,
        }),
      );
      const launched = yield* provideTestCaller(
        service.launch({
          commandId: CommandId.make(`cmd-r4-launch-${input.name}`),
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
          runtimeMode: "full-access",
          ...(input.instanceId === null ? {} : { instanceId: input.instanceId }),
        } as never),
      );
      assert.isDefined(launched);
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      yield* effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id });
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      assert.equal(control.launchCalls[0]?.runtimeMode, input.expected);
    }).pipe(Effect.provide(layer));
  });
});
