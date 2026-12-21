// 职责：W3-02 / W3-06 阻塞测试：place 有界重试/终态失败/可用 retry、无 inputs 清理、取消竞态与 EffectWorker 集成。
import { assert, describe, it } from "@effect/vitest";
import {
  DispatchAttemptId,
  DispatchBindingId,
  DispatchError,
  DispatchTaskId,
  RoomId,
  RunId,
  type ProjectId,
} from "@n9tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as DispatchEffects from "./DispatchEffects.ts";
import * as DispatchService from "./DispatchService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as Store from "./DispatchStore.ts";
import { contentDigest, inputPointer, inputScope } from "./inputPolicy.ts";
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
  rules: [{ key: "tests", kind: "check" as const, issuer: "ci" }],
  reviewer: "owner" as const,
  merge: null,
};

const bindAndLaunch = (
  options: { readonly launch?: Partial<Parameters<typeof makeDispatchTestLayer>[0]> } = {},
) =>
  Effect.gen(function* () {
    const service = yield* DispatchService.DispatchService;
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
    void options;
    return {
      service,
      launch: launched.bindings[0]!.binding.tasks[0]!.current!,
      binding: launched.bindings[0]!,
    };
  });

const makeWorkerLayer = (
  control: ReturnType<typeof makeControl>,
  options: { readonly maxAttempts: number; readonly workerId?: string },
) => {
  const { layer: base } = makeDispatchTestLayer(control);
  const executor = Layer.effect(
    EffectWorker.OrchestrationEffectExecutorV2,
    Effect.gen(function* () {
      const effects = yield* DispatchEffects.DispatchEffects;
      return EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect, execOptions) =>
          Effect.gen(function* () {
            const context = {
              willRetry: execOptions?.willRetry ?? false,
              effectId: effect.id,
            };
            const request = effect.request;
            switch (request.type) {
              case "dispatch.place":
                yield* effects.place(request, context);
                return;
              case "dispatch.forward":
                yield* effects.forward(request, context);
                return;
              case "dispatch.publish":
                yield* effects.publish(request, context);
                return;
              case "dispatch.notice":
                yield* effects.notice(request, context);
                return;
              case "dispatch.cleanup":
                yield* effects.cleanup(request, context);
                return;
              default:
                return;
            }
          }).pipe(
            Effect.mapError(
              (cause) =>
                new EffectWorker.OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause,
                }),
            ),
          ),
      });
    }),
  ).pipe(Layer.provideMerge(base));
  const worker = EffectWorker.layerWithOptions({
    workerId: options.workerId ?? "dispatch-test-worker",
    maxAttempts: options.maxAttempts,
  }).pipe(Layer.provideMerge(Layer.merge(base, executor)));
  return Layer.merge(base, worker);
};

describe("W3-02 place failure retries and terminalizes", () => {
  it.effect(
    "retries a failed place once and succeeds without duplicating the thread/worktree",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const { service, launch } = yield* bindAndLaunch();
        control.launchFailuresRemaining = 1;
        const claimed = yield* outbox.claimNext({ workerId: "w" });
        assert.isTrue(Option.isSome(claimed));
        if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
        const first = yield* Effect.exit(
          effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
        );
        assert.isTrue(Exit.isFailure(first));
        const stillPlacing = yield* provideTestCaller(
          service.show({ roomId: ROOM, bindingId: BINDING }),
        );
        assert.equal(stillPlacing.bindings[0]!.binding.tasks[0]!.phase, "placing");
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        assert.isTrue(yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" }));
        const running = yield* provideTestCaller(
          service.show({ roomId: ROOM, bindingId: BINDING }),
        );
        const task = running.bindings[0]!.binding.tasks[0]!;
        assert.equal(task.phase, "running");
        assert.equal(control.launchCalls.length, 2);
        assert.equal(
          task.current?.lease.route?.threadId,
          dispatchThreadId(launch.lease.dispatchId),
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "bounds EffectWorker retries, terminalizes failed (not lost), and allows launch retry",
    () => {
      const control = makeControl();
      const layer = makeWorkerLayer(control, { maxAttempts: 2, workerId: "dispatch-retry-worker" });
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { service, launch } = yield* bindAndLaunch();
        control.launchFailuresRemaining = 10;
        const effectId = `dispatch:place:${launch.lease.dispatchId}:1`;

        assert.isTrue(yield* worker.runOnce());
        assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "pending");
        assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).attemptCount, 1);
        yield* TestClock.adjust(Duration.millis(100));
        assert.isTrue(yield* worker.runOnce());
        assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "failed");
        assert.equal(control.launchCalls.length, 2);

        const sql = yield* SqlClient.SqlClient;
        const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
        assert.equal(row?.phase, "failed");
        assert.equal(row?.placement_status, "failed");
        assert.equal(row?.cleanup_state, "done");
        const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
        const failedTask = shown.bindings[0]!.binding.tasks[0]!;
        assert.equal(failedTask.phase, "failed");
        assert.isTrue(failedTask.current!.exited);
        assert.notEqual(failedTask.phase, "lost");

        control.launchFailuresRemaining = 0;
        const retried = yield* provideTestCaller(
          service.launch({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            mode: "retry",
            previous: launch.lease.dispatchId,
            expectedVersion: shown.bindings[0]!.binding.version,
            projectId: PROJECT,
            baseRef: "main",
          }),
        );
        const retryAttempt = retried.bindings[0]!.binding.tasks[0]!.current!;
        assert.equal(retried.bindings[0]!.binding.tasks[0]!.phase, "placing");
        assert.equal(retryAttempt.lease.epoch, 2);
        const retryEffects = yield* DispatchEffects.DispatchEffects;
        for (;;) {
          const next = yield* outbox.claimNext({ workerId: "w" });
          if (Option.isNone(next)) break;
          const effect = next.value;
          if (effect.request.type === "dispatch.place") {
            yield* retryEffects.place(effect.request, { willRetry: true, effectId: effect.id });
          } else if (effect.request.type === "dispatch.cleanup") {
            yield* retryEffects.cleanup(effect.request, { willRetry: true, effectId: effect.id });
          }
          yield* outbox.succeed({ effectId: effect.id, workerId: "w" });
        }
        const afterRetry = yield* provideTestCaller(
          service.show({ roomId: ROOM, bindingId: BINDING }),
        );
        assert.equal(afterRetry.bindings[0]!.binding.tasks[0]!.phase, "running");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("does not write lost(exited=false) after place failure", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const { service, launch } = yield* bindAndLaunch();
      control.launchFailuresRemaining = 5;
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const failed = yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: false, effectId: claimed.value.id }),
      );
      assert.isTrue(Exit.isFailure(failed));
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      const task = shown.bindings[0]!.binding.tasks[0]!;
      assert.equal(task.phase, "failed");
      assert.isTrue(task.current!.exited);
      assert.isFalse(task.phase === "lost");
      const sql = yield* SqlClient.SqlClient;
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.phase, "failed");
      assert.equal(row?.placement_status, "failed");
    }).pipe(Effect.provide(layer));
  });
});

describe("W3-06 cleanup without inputs and cancel-during-placing", () => {
  it.effect(
    "cleans owned thread, worktree, branch and tombstone with zero inputs and is idempotent",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const { service, launch } = yield* bindAndLaunch();
        const threadId = dispatchThreadId(launch.lease.dispatchId);
        const worktreePath = `/tmp/n9-dispatch-worktrees/${threadId}`;
        const claimed = yield* outbox.claimNext({ workerId: "w" });
        assert.isTrue(Option.isSome(claimed));
        if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
        yield* provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK }));
        const enqueuedCleanup = yield* outbox.get(`dispatch:cleanup:${launch.lease.dispatchId}:1`);
        assert.equal(Option.getOrThrow(enqueuedCleanup).status, "pending");
        const pendingRow = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
        assert.equal(pendingRow?.cleanup_state, "pending");
        const cleanupRequest = {
          type: "dispatch.cleanup" as const,
          dispatchId: launch.lease.dispatchId,
          epoch: 1,
          reason: "cancel",
        };
        yield* effects.cleanup(cleanupRequest, { willRetry: true, effectId: "cleanup" });
        assert.equal(control.threadCommands.length, 1);
        const deleteCommand = control.threadCommands[0] as {
          type: string;
          commandId: string;
          threadId: string;
        };
        assert.equal(deleteCommand.type, "thread.delete");
        assert.equal(deleteCommand.threadId, threadId);
        assert.equal(
          deleteCommand.commandId,
          `dispatch:cleanup-thread:${launch.lease.dispatchId}:1`,
        );
        assert.equal(control.removedWorktrees.length, 1);
        assert.equal(control.removedWorktrees[0]?.cwd, "/tmp");
        assert.equal(control.removedWorktrees[0]?.path, worktreePath);
        assert.equal(control.deletedBranches.length, 1);
        assert.equal(control.deletedBranches[0]?.refName, `dispatch/${launch.lease.dispatchId}`);
        const tombstones = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
      `;
        assert.equal(tombstones.length, 1);
        const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
        assert.equal(row?.cleanup_state, "done");
        const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
        assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "canceled");

        yield* effects.cleanup(cleanupRequest, { willRetry: true, effectId: "cleanup-repeat" });
        assert.equal(control.threadCommands.length, 1);
        assert.equal(control.removedWorktrees.length, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("does not delete pre-existing thread or worktree when placement never launches", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const { launch } = yield* bindAndLaunch();
      const threadId = dispatchThreadId(launch.lease.dispatchId);
      const existingWorktree = "/tmp/existing-user-worktree";
      control.threadShell = (id) =>
        id === threadId
          ? ({
              id: threadId,
              projectId: PROJECT,
              worktreePath: existingWorktree,
              branch: `dispatch/${launch.lease.dispatchId}`,
              deletedAt: null,
            } as never)
          : null;
      control.launchBehavior = () =>
        Effect.fail(
          new DispatchError({ code: "internal", message: "launch refused existing thread" }),
        );
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const failed = yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: false, effectId: claimed.value.id }),
      );
      assert.isTrue(Exit.isFailure(failed));
      // The attempt row has thread_id set pre-launch, but ownership was never recorded.
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.phase, "failed");
      assert.equal(row?.cleanup_state, "done");
      assert.equal(control.threadCommands.length, 0);
      assert.equal(control.removedWorktrees.length, 0);
      assert.equal(control.deletedBranches.length, 0);
      const tombstones = yield* sql`
        SELECT thread_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(tombstones.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("clears sealed input content on cancelled placing cleanup", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const content = "private input text";
      const digest = contentDigest(content);
      const pointer = inputPointer(
        inputScope({ roomId: ROOM, bindingId: BINDING }, "owner"),
        TASK,
        digest,
        true,
      );
      const inputNode = {
        ...node,
        inputs: [{ pointer, digest, required: true }],
      };
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [inputNode], expectedVersion: 0 }),
      );
      yield* provideTestCaller(
        service.inputAdmin({
          roomId: ROOM,
          bindingId: BINDING,
          expectedVersion: 1,
          operation: {
            kind: "grant",
            task: TASK,
            reader: dispatchThreadId("att-1"),
            required: true,
            content,
          },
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
          dispatchId: DispatchAttemptId.make("att-1"),
        }),
      );
      const launchAttempt = launched.bindings[0]!.binding.tasks[0]!.current!;
      const cancelled = yield* provideTestCaller(
        service.cancel({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          expectedVersion: 2,
        }),
      );
      assert.equal(cancelled.bindings[0]!.binding.tasks[0]!.phase, "cancel_requested");
      const placeEffect = yield* outbox.get(`dispatch:place:${launchAttempt.lease.dispatchId}:1`);
      assert.equal(Option.getOrThrow(placeEffect).status, "cancelled");
      const next = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(next));
      if (Option.isSome(next) && next.value.request.type === "dispatch.cleanup") {
        yield* effects.cleanup(next.value.request, { willRetry: true, effectId: next.value.id });
        yield* outbox.succeed({ effectId: next.value.id, workerId: "w" });
      }
      const inputs = yield* sql<{ readonly content: string | null }>`
        SELECT content FROM room_dispatch_inputs WHERE dispatch_id = ${launchAttempt.lease.dispatchId}
      `;
      assert.equal(inputs[0]?.content, null);
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "canceled");
      assert.isTrue(shown.bindings[0]!.binding.tasks[0]!.current!.exited);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails placement with cleanup when the room folder becomes unavailable", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const { launch } = yield* bindAndLaunch();
      yield* sql`UPDATE rooms SET archived_at = '2026-09-02T00:00:00.000Z' WHERE room_id = ${ROOM}`;
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const result = yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: false, effectId: claimed.value.id }),
      );
      assert.isTrue(Exit.isFailure(result));
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.phase, "failed");
      assert.equal(row?.cleanup_state, "done");
      assert.equal(control.threadCommands.length, 0);
      assert.equal(control.removedWorktrees.length, 0);
      assert.equal(control.deletedBranches.length, 0);
    }).pipe(Effect.provide(layer));
  });
});

describe("R3 ownership, async preparation and idempotent cleanup", () => {
  it.effect("waits for workspace preparation before recording worktree ownership", () => {
    const control = makeControl();
    control.trackGitResources = true;
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const { launch } = yield* bindAndLaunch();
      const threadId = dispatchThreadId(launch.lease.dispatchId);
      const worktreePath = `/tmp/n9-dispatch-worktrees/async-${launch.lease.dispatchId}`;
      const started = yield* Deferred.make<void>();
      control.launchBehavior = (input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          return {
            threadId: input.threadId!,
            projection: {
              thread: {
                id: input.threadId,
                projectId: input.projectId,
                worktreePath: null,
                deletedAt: null,
              },
              runs: [
                {
                  id: RunId.make("run-async"),
                  threadId: input.threadId,
                  ordinal: 1,
                  status: "running",
                },
              ],
            } as never,
            resumed: false,
          };
        });
      const release = yield* tracker.holdWorkspace(threadId);
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const placeFiber = yield* Effect.forkChild(
        effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
      );
      yield* Deferred.await(started);
      yield* Effect.yieldNow;
      const before = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(before?.thread_owned, 1);
      assert.equal(before?.worktree_owned, 0);
      assert.isNull(before?.worktree_path);
      control.threadShell = (id) =>
        id === threadId
          ? ({
              id: threadId,
              projectId: PROJECT,
              worktreePath,
              branch: `dispatch/${launch.lease.dispatchId}`,
              deletedAt: null,
              archivedAt: null,
              runtimeMode: "approval-required",
              interactionMode: "default",
              providerInstanceId: "n9",
              modelSelection: { instanceId: "n9", model: "deepseek-chat" },
              activeRunId: null,
            } as never)
          : null;
      control.worktreeRegistry.add(worktreePath);
      control.branchRegistry.add(`dispatch/${launch.lease.dispatchId}`);
      yield* release;
      yield* Fiber.join(placeFiber);
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.worktree_owned, 1);
      assert.equal(row?.worktree_path, worktreePath);
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "running");
      yield* provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK }));
      yield* effects.cleanup(
        {
          type: "dispatch.cleanup",
          dispatchId: launch.lease.dispatchId,
          epoch: 1,
          reason: "cancel-async",
        },
        { willRetry: true, effectId: "cleanup-async" },
      );
      assert.equal(control.removedWorktrees[0]?.path, worktreePath);
      assert.equal(control.deletedBranches[0]?.refName, `dispatch/${launch.lease.dispatchId}`);
      assert.isTrue(control.worktreeRegistry.size === 0);
      assert.isTrue(control.branchRegistry.size === 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("records ownership on partial launch failure and cleans up on terminal retry", () => {
    const control = makeControl();
    control.trackGitResources = true;
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const dispatchId = "att-partial";
      const threadId = dispatchThreadId(dispatchId);
      const worktreePath = `/tmp/n9-dispatch-worktrees/${threadId}`;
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
      const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
      control.launchBehavior = (_input) =>
        Effect.gen(function* () {
          control.threadShell = (id) =>
            id === threadId
              ? ({
                  id: threadId,
                  projectId: PROJECT,
                  worktreePath,
                  branch: `dispatch/${dispatchId}`,
                  deletedAt: null,
                } as never)
              : null;
          return yield* new DispatchError({
            code: "internal",
            message: "projection read failed after thread commit",
          });
        });
      control.worktreeRegistry.add(worktreePath);
      control.branchRegistry.add(`dispatch/${dispatchId}`);
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const first = yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
      );
      assert.isTrue(Exit.isFailure(first));
      const owned = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(owned?.thread_owned, 1);
      assert.equal(owned?.worktree_owned, 1);
      const second = yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: false, effectId: claimed.value.id }),
      );
      assert.isTrue(Exit.isFailure(second));
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.phase, "failed");
      assert.equal(row?.cleanup_state, "done");
      assert.equal(control.threadCommands.length, 1);
      assert.equal((control.threadCommands[0] as { type?: string }).type, "thread.delete");
      assert.equal(control.removedWorktrees.length, 1);
      assert.equal(control.deletedBranches.length, 1);
      const tombstones = yield* sql`
        SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(tombstones.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("retries a place whose post-launch state write failed without conflicting", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const { launch } = yield* bindAndLaunch();
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      yield* sql`
        CREATE TRIGGER fail_binding_update BEFORE UPDATE ON room_dispatch_bindings
        BEGIN
          SELECT RAISE(ABORT, 'simulated state write failure');
        END
      `;
      const first = yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
      );
      assert.isTrue(Exit.isFailure(first));
      const before = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(before?.thread_owned, 1);
      assert.equal(before?.phase, "placing");
      yield* sql`DROP TRIGGER fail_binding_update`;
      yield* effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id });
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.phase, "running");
      assert.equal(row?.placement_status, "placed");
      assert.equal(row?.thread_owned, 1);
      assert.equal(control.launchCalls.length, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("retries cleanup idempotently after branch and worktree were already removed", () => {
    const control = makeControl();
    control.trackGitResources = true;
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const { launch } = yield* bindAndLaunch();
      const threadId = dispatchThreadId(launch.lease.dispatchId);
      const worktreePath = `/tmp/n9-dispatch-worktrees/${threadId}`;
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      yield* effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id });
      control.worktreeRegistry.add(worktreePath);
      control.branchRegistry.add(`dispatch/${launch.lease.dispatchId}`);
      yield* provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK }));
      yield* sql`
        CREATE TRIGGER fail_cleanup_done BEFORE UPDATE ON room_dispatch_attempts
        WHEN NEW.cleanup_state = 'done'
        BEGIN
          SELECT RAISE(ABORT, 'simulated cleanup persistence failure');
        END
      `;
      const request = {
        type: "dispatch.cleanup" as const,
        dispatchId: launch.lease.dispatchId,
        epoch: 1,
        reason: "retry",
      };
      const first = yield* Effect.exit(
        effects.cleanup(request, { willRetry: true, effectId: "cleanup-idempotent" }),
      );
      assert.isTrue(Exit.isFailure(first));
      assert.equal(control.removedWorktrees.length, 1);
      assert.equal(control.deletedBranches.length, 1);
      assert.isTrue(control.worktreeRegistry.size === 0);
      assert.isTrue(control.branchRegistry.size === 0);
      yield* sql`DROP TRIGGER fail_cleanup_done`;
      yield* effects.cleanup(request, { willRetry: true, effectId: "cleanup-idempotent" });
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.cleanup_state, "done");
      assert.equal(row?.phase, "canceled");
      assert.equal(control.removedWorktrees.length, 1);
      assert.equal(control.deletedBranches.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("handles cancel racing an uninterruptible launch and cleans up ownership", () => {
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
      const threadId = dispatchThreadId(attempt.lease.dispatchId);
      const started = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const worktreePath = `/tmp/n9-dispatch-worktrees/cancel-race-${attempt.lease.dispatchId}`;
      control.launchBehavior = (input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(proceed);
          control.threadShell = (id) =>
            id === threadId
              ? ({
                  id: threadId,
                  projectId: PROJECT,
                  worktreePath,
                  branch: `dispatch/${attempt.lease.dispatchId}`,
                  deletedAt: null,
                } as never)
              : null;
          return {
            threadId: input.threadId!,
            projection: {
              thread: {
                id: input.threadId,
                projectId: input.projectId,
                worktreePath,
                deletedAt: null,
              },
              runs: [
                {
                  id: RunId.make("run-cancel-race"),
                  threadId: input.threadId,
                  ordinal: 1,
                  status: "running",
                },
              ],
            } as never,
            resumed: false,
          };
        });
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const placeFiber = yield* Effect.forkChild(
        effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
      );
      yield* Deferred.await(started);
      yield* provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK }));
      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(placeFiber);
      const pendingRow = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(pendingRow?.thread_owned, 1);
      assert.equal(pendingRow?.worktree_owned, 1);
      assert.equal(pendingRow?.phase, "cancel_requested");
      assert.equal(pendingRow?.cleanup_state, "pending");
      yield* effects.cleanup(
        {
          type: "dispatch.cleanup",
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          reason: "cancel-race",
        },
        { willRetry: true, effectId: "cleanup-cancel-race" },
      );
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.phase, "canceled");
      assert.equal(row?.cleanup_state, "done");
      assert.equal(control.removedWorktrees.length, 1);
      assert.equal(control.deletedBranches.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "clears inputs and finalizes state even when worktree removal fails, then retries",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const service = yield* DispatchService.DispatchService;
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const content = "private input text";
        const digest = contentDigest(content);
        const pointer = inputPointer(
          inputScope({ roomId: ROOM, bindingId: BINDING }, "owner"),
          TASK,
          digest,
          true,
        );
        const inputNode = {
          ...node,
          inputs: [{ pointer, digest, required: true }],
        };
        yield* provideTestCaller(
          service.bind({
            roomId: ROOM,
            bindingId: BINDING,
            nodes: [inputNode],
            expectedVersion: 0,
          }),
        );
        yield* provideTestCaller(
          service.inputAdmin({
            roomId: ROOM,
            bindingId: BINDING,
            expectedVersion: 1,
            operation: {
              kind: "grant",
              task: TASK,
              reader: dispatchThreadId("att-decoupled"),
              required: true,
              content,
            },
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
            dispatchId: DispatchAttemptId.make("att-decoupled"),
          }),
        );
        const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
        const claimed = yield* outbox.claimNext({ workerId: "w" });
        assert.isTrue(Option.isSome(claimed));
        if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        yield* provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK }));
        control.removeWorktreeFailuresRemaining = 1;
        const request = {
          type: "dispatch.cleanup" as const,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          reason: "remove-failure",
        };
        const first = yield* Effect.exit(
          effects.cleanup(request, { willRetry: true, effectId: "cleanup-fail-remove" }),
        );
        assert.isTrue(Exit.isFailure(first));
        const inputs = yield* sql<{ readonly content: string | null }>`
        SELECT content FROM room_dispatch_inputs WHERE dispatch_id = ${attempt.lease.dispatchId}
      `;
        assert.isNull(inputs[0]?.content);
        const failedRow = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
        assert.equal(failedRow?.cleanup_state, "failed");
        assert.equal(failedRow?.phase, "canceled");
        const failedShown = yield* provideTestCaller(
          service.show({ roomId: ROOM, bindingId: BINDING }),
        );
        assert.equal(failedShown.bindings[0]!.binding.tasks[0]!.phase, "canceled");
        yield* effects.cleanup(request, { willRetry: true, effectId: "cleanup-fail-remove" });
        const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
        assert.equal(row?.cleanup_state, "done");
        assert.equal(control.removedWorktrees.length, 1);
      }).pipe(Effect.provide(layer));
    },
  );
});

describe("R2 closure cleanup failure propagation", () => {
  it.effect("propagates attempt read errors instead of returning silently", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const effects = yield* DispatchEffects.DispatchEffects;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE room_dispatch_attempts`;
      const placeExit = yield* Effect.exit(
        effects.place(
          {
            type: "dispatch.place",
            bindingId: BINDING,
            taskId: TASK,
            dispatchId: DispatchAttemptId.make("att-read-error"),
            epoch: 1,
          },
          { willRetry: true, effectId: "place-read-error" },
        ),
      );
      assert.isTrue(Exit.isFailure(placeExit));
      const cleanupExit = yield* Effect.exit(
        effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: DispatchAttemptId.make("att-read-error"),
            epoch: 1,
            reason: "read-error",
          },
          { willRetry: true, effectId: "cleanup-read-error" },
        ),
      );
      assert.isTrue(Exit.isFailure(cleanupExit));
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails cleanup when persistence fails and leaves cleanup_state pending", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const { launch } = yield* bindAndLaunch();
      control.launchFailuresRemaining = 5;
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      yield* sql`
        CREATE TRIGGER fail_cleanup_done BEFORE UPDATE ON room_dispatch_attempts
        WHEN NEW.cleanup_state = 'done'
        BEGIN
          SELECT RAISE(ABORT, 'simulated cleanup persistence failure');
        END
      `;
      yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: false, effectId: claimed.value.id }),
      );
      const cleanupExit = yield* Effect.exit(
        effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: launch.lease.dispatchId,
            epoch: 1,
            reason: "probe",
          },
          { willRetry: true, effectId: "cleanup-failure" },
        ),
      );
      assert.isTrue(Exit.isFailure(cleanupExit));
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.notEqual(row?.cleanup_state, "done");
    }).pipe(Effect.provide(layer));
  });
});
