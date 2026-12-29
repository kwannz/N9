// oxlint-disable effecttsgo/node-builtin-import -- verifies git ref format and temporary fixtures in dispatch lifecycle tests.
// 职责：W3-02 / W3-06 阻塞测试：place 有界重试/终态失败/可用 retry、无 inputs 清理、取消竞态与 EffectWorker 集成。
import { assert, describe, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  DispatchAttemptId,
  DispatchBindingId,
  DispatchError,
  DispatchTaskId,
  GitCommandError,
  ProviderInstanceId,
  RoomId,
  RoomMemberInstanceId,
  RunId,
  type ProjectId,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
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
import { listActiveRoomDispatchThreads } from "../rooms/roomDispatchThreads.ts";
import * as DispatchService from "./DispatchService.ts";
import * as DispatchRecoveryService from "./DispatchRecoveryService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as Store from "./DispatchStore.ts";
import { contentDigest, inputPointer, inputScope } from "./inputPolicy.ts";
import {
  dispatchBranchName,
  dispatchCleanupEffectId,
  dispatchForwardEffectId,
  dispatchNoticeEffectId,
  dispatchThreadId,
} from "./dispatchStreams.ts";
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
          `dispatch:cleanup-thread:${launch.lease.dispatchId}:1:0`,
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
      yield* tracker.begin({
        threadId,
        branch: `dispatch/${launch.lease.dispatchId}`,
        baseRef: "main",
        stages: ["fetch", "checkout", "submodules", "setup-script", "agent"],
        fiber: null,
      });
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
      yield* tracker.finish(threadId, "done");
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
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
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
      // Place noticed the cleanup request and compensated its resources inline.
      const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
      assert.equal(row?.thread_owned, 1);
      assert.equal(row?.worktree_owned, 1);
      assert.equal(row?.phase, "canceled");
      assert.equal(row?.cleanup_state, "done");
      assert.equal(row?.live, 0);
      assert.equal(control.threadCommands.length, 1);
      assert.equal(control.removedWorktrees.length, 1);
      assert.equal(control.deletedBranches.length, 1);
      const tombstones = yield* sql`
        SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(tombstones.length, 1);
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
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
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

describe("R4 closure place and cleanup lifecycle", () => {
  const gitError = (reason: string | undefined, detail: string) =>
    new GitCommandError({
      operation: "GitVcsDriver.listWorktreePaths",
      command: "git",
      cwd: "/tmp",
      detail,
      ...(reason === undefined ? {} : { reason: reason as never }),
    });

  const cancelTask = (service: DispatchService.DispatchService["Service"]) =>
    provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK }));

  const placeRunning = () =>
    Effect.gen(function* () {
      const { service, launch } = yield* bindAndLaunch();
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") {
        return yield* Effect.die("expected place effect");
      }
      yield* effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id });
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "place-worker" });
      return { service, launch, effects, outbox, sql };
    });

  const placeNullWorktree = (control: ReturnType<typeof makeControl>) =>
    Effect.gen(function* () {
      const { service, launch } = yield* bindAndLaunch();
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threadId = dispatchThreadId(launch.lease.dispatchId);
      yield* tracker.begin({
        threadId,
        branch: `dispatch/${launch.lease.dispatchId}`,
        baseRef: "main",
        stages: ["fetch", "checkout", "submodules", "setup-script", "agent"],
        fiber: null,
      });
      yield* tracker.finish(threadId, "done");
      control.launchBehavior = (input) =>
        Effect.succeed({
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
                id: RunId.make(`run:${input.threadId}`),
                threadId: input.threadId,
                ordinal: 1,
                status: "running",
              },
            ],
          } as never,
          resumed: false,
        });
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") {
        return yield* Effect.die("expected place effect");
      }
      yield* effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id });
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "place-worker" });
      return { service, launch, effects, outbox, sql };
    });

  const advanceUntilDone = <A, E>(fiber: Fiber.Fiber<A, E>) =>
    Effect.gen(function* () {
      const joined = yield* Effect.forkChild(Fiber.join(fiber));
      for (let i = 0; i < 8; i += 1) {
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.seconds(5));
      }
      return yield* Fiber.join(joined);
    });

  it.effect(
    "another worker completes cleanup during a suspended launch and place compensates without orphans",
    () => {
      const control = makeControl();
      control.trackGitResources = true;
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
        const worktreePath = `/tmp/n9-dispatch-worktrees/orphan-${attempt.lease.dispatchId}`;
        const branch = `dispatch/${attempt.lease.dispatchId}`;
        const started = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        control.launchBehavior = (input) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(proceed);
            control.worktreeRegistry.add(worktreePath);
            control.branchRegistry.add(branch);
            control.threadShell = (id) =>
              id === threadId
                ? ({
                    id: threadId,
                    projectId: PROJECT,
                    worktreePath,
                    branch,
                    deletedAt: null,
                    archivedAt: null,
                  } as never)
                : null;
            control.threadProjection = (id) =>
              id === threadId
                ? ({
                    thread: { id: threadId, projectId: PROJECT, worktreePath, deletedAt: null },
                    runs: [
                      {
                        id: RunId.make(`run:${threadId}`),
                        threadId,
                        ordinal: 1,
                        status: "running",
                      },
                    ],
                  } as never)
                : undefined;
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
                    id: RunId.make(`run:${threadId}`),
                    threadId,
                    ordinal: 1,
                    status: "running",
                  },
                ],
              } as never,
              resumed: false,
            };
          });
        const claimedPlace = yield* outbox.claimNext({ workerId: "worker-a" });
        assert.isTrue(Option.isSome(claimedPlace));
        if (Option.isNone(claimedPlace) || claimedPlace.value.request.type !== "dispatch.place") {
          return yield* Effect.die("expected place effect");
        }
        const placeFiber = yield* Effect.forkChild(
          effects.place(claimedPlace.value.request, {
            willRetry: true,
            effectId: claimedPlace.value.id,
          }),
        );
        yield* Deferred.await(started);
        yield* cancelTask(service);
        const cleanupClaimed = yield* outbox.claimNext({ workerId: "worker-b" });
        assert.isTrue(Option.isSome(cleanupClaimed));
        if (
          Option.isNone(cleanupClaimed) ||
          cleanupClaimed.value.request.type !== "dispatch.cleanup"
        ) {
          return yield* Effect.die("expected cleanup effect");
        }
        const cleanupExit = yield* Effect.exit(
          effects.cleanup(cleanupClaimed.value.request, {
            willRetry: true,
            effectId: cleanupClaimed.value.id,
          }),
        );
        assert.isTrue(Exit.isSuccess(cleanupExit));
        const midRow = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
        assert.equal(midRow?.cleanup_state, "done");
        assert.equal(midRow?.live, 0);
        assert.equal(control.threadCommands.length, 0);
        assert.equal(control.removedWorktrees.length, 0);
        assert.equal(control.deletedBranches.length, 0);
        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.join(placeFiber);
        const row = yield* Store.loadAttemptRow(sql, attempt.lease.dispatchId);
        assert.equal(row?.phase, "canceled");
        assert.equal(row?.cleanup_state, "done");
        assert.equal(row?.live, 0);
        assert.equal(row?.thread_owned, 1);
        assert.equal(row?.worktree_owned, 1);
        assert.equal(control.threadCommands.length, 1);
        assert.equal(control.removedWorktrees.length, 1);
        assert.equal(control.removedWorktrees[0]?.path, worktreePath);
        assert.equal(control.deletedBranches.length, 1);
        assert.equal(control.deletedBranches[0]?.refName, branch);
        assert.equal(control.worktreeRegistry.size, 0);
        assert.equal(control.branchRegistry.size, 0);
        const tombstones = yield* sql`
          SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
        `;
        assert.equal(tombstones.length, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("treats a missing thread as idempotent cleanup success", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      control.threadShell = () => null;
      control.threadProjectionFailure = () => ({
        _tag: "OrchestratorProjectionError",
        cause: { _tag: "ProjectionStoreThreadNotFoundError" },
      });
      yield* cancelTask(placed.service);
      const cleanupResult = yield* Effect.exit(
        placed.effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: placed.launch.lease.dispatchId,
            epoch: 1,
            reason: "missing-thread",
          },
          { willRetry: true, effectId: "cleanup-missing" },
        ),
      );
      assert.isTrue(Exit.isSuccess(cleanupResult));
      const after = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(after?.cleanup_state, "done");
      assert.equal(after?.live, 0);
      const threadId = dispatchThreadId(placed.launch.lease.dispatchId);
      assert.equal(control.threadCommands.length, 0);
      assert.equal(control.removedWorktrees.length, 1);
      assert.equal(control.deletedBranches.length, 1);
      const tombstones = yield* placed.sql`
        SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(tombstones.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { label: "not found", tag: "ProjectionStoreThreadNotFoundError" },
    { label: "rejected replay", tag: "OrchestratorCommandPreviouslyRejectedError" },
  ])(
    "confirms thread is missing before treating $label delete failure as cleanup success",
    ({ tag: failureTag }) => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const placed = yield* placeRunning();
        const threadId = dispatchThreadId(placed.launch.lease.dispatchId);
        const existingShell = control.threadShell;
        let shellReads = 0;
        control.threadShell = (id) =>
          id === threadId && (shellReads += 1) > 2 ? null : existingShell(id);
        control.threadProjectionFailure = () => ({
          _tag: "OrchestratorProjectionError",
          cause: { _tag: "ProjectionStoreThreadNotFoundError" },
        });
        control.threadDispatchFailure = { _tag: failureTag };
        yield* cancelTask(placed.service);
        const cleanupResult = yield* Effect.exit(
          placed.effects.cleanup(
            {
              type: "dispatch.cleanup",
              dispatchId: placed.launch.lease.dispatchId,
              epoch: 1,
              reason: "rejected-replay",
            },
            { willRetry: true, effectId: "cleanup-replay" },
          ),
        );
        assert.isTrue(Exit.isSuccess(cleanupResult));
        const after = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
        assert.equal(after?.cleanup_state, "done");
        assert.equal(after?.live, 0);
        const tombstones = yield* placed.sql`
          SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
        `;
        assert.equal(tombstones.length, 1);
        assert.equal(
          control.threadCommands.filter(
            (command) => (command as { readonly type?: string }).type === "thread.delete",
          ).length,
          1,
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect.each([
    { label: "not found", tag: "ProjectionStoreThreadNotFoundError" },
    { label: "rejected replay", tag: "OrchestratorCommandPreviouslyRejectedError" },
  ])("requires the thread to exist after $label delete failure", ({ tag: failureTag }) => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      control.threadDispatchFailure = { _tag: failureTag };
      yield* cancelTask(placed.service);
      const cleanupResult = yield* Effect.exit(
        placed.effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: placed.launch.lease.dispatchId,
            epoch: 1,
            reason: "still-exists",
          },
          { willRetry: true, effectId: "cleanup-replay-exists" },
        ),
      );
      assert.isTrue(Exit.isFailure(cleanupResult));
      const after = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(after?.cleanup_state, "failed");
      assert.equal(after?.live, 1);
      const tombstones = yield* placed.sql`
        SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${dispatchThreadId(placed.launch.lease.dispatchId)}
      `;
      assert.equal(tombstones.length, 0);
      assert.equal(
        control.threadCommands.filter(
          (command) => (command as { readonly type?: string }).type === "thread.delete",
        ).length,
        1,
      );
      assert.equal(control.removedWorktrees.length, 0);
      assert.equal(control.deletedBranches.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("propagates non-idempotent thread delete errors", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      control.threadDispatchFailure = { _tag: "TransientFailure" };
      yield* cancelTask(placed.service);
      const cleanupResult = yield* Effect.exit(
        placed.effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: placed.launch.lease.dispatchId,
            epoch: 1,
            reason: "read-error",
          },
          { willRetry: true, effectId: "cleanup-read-error" },
        ),
      );
      assert.isTrue(Exit.isFailure(cleanupResult));
      const after = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(after?.cleanup_state, "failed");
      assert.equal(after?.live, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats not-a-repository listers as no resources on a scratch workspace", () => {
    const control = makeControl();
    control.listWorktreePathsError = gitError("not_a_repository", "not a git repository");
    control.listLocalBranchNamesError = gitError("not_a_repository", "not a git repository");
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({ workspaceRoot: "/tmp/n9-scratch-nonrepo" });
      const placed = yield* placeRunning();
      yield* cancelTask(placed.service);
      const cleanupResult = yield* Effect.exit(
        placed.effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: placed.launch.lease.dispatchId,
            epoch: 1,
            reason: "scratch",
          },
          { willRetry: true, effectId: "cleanup-scratch" },
        ),
      );
      assert.isTrue(Exit.isSuccess(cleanupResult));
      const after = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(after?.cleanup_state, "done");
      assert.equal(after?.live, 0);
      assert.equal(control.removedWorktrees.length, 0);
      assert.equal(control.deletedBranches.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("propagates real git list errors instead of treating them as empty", () => {
    const control = makeControl();
    control.listWorktreePathsError = gitError(undefined, "git worktree list failed");
    control.listLocalBranchNamesError = gitError(undefined, "git branch --list failed");
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      yield* cancelTask(placed.service);
      const cleanupResult = yield* Effect.exit(
        placed.effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: placed.launch.lease.dispatchId,
            epoch: 1,
            reason: "repo-error",
          },
          { willRetry: true, effectId: "cleanup-repo-error" },
        ),
      );
      assert.isTrue(Exit.isFailure(cleanupResult));
      const after = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(after?.cleanup_state, "failed");
      assert.equal(after?.live, 1);
      assert.equal(control.removedWorktrees.length, 0);
      assert.equal(control.deletedBranches.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats truncated lister output as an explicit error", () => {
    const control = makeControl();
    control.listWorktreePathsError = gitError(undefined, "Git worktree list output was truncated.");
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      yield* cancelTask(placed.service);
      const cleanupResult = yield* Effect.exit(
        placed.effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: placed.launch.lease.dispatchId,
            epoch: 1,
            reason: "truncated",
          },
          { willRetry: true, effectId: "cleanup-truncated" },
        ),
      );
      assert.isTrue(Exit.isFailure(cleanupResult));
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses structured git reasons when no lister is available", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      control.removeWorktreeError = gitError("not_a_repository", "no repo");
      control.deleteLocalBranchError = gitError("ref_not_found", "missing branch");
      yield* cancelTask(placed.service);
      const cleanupResult = yield* Effect.exit(
        placed.effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: placed.launch.lease.dispatchId,
            epoch: 1,
            reason: "structured",
          },
          { willRetry: true, effectId: "cleanup-structured" },
        ),
      );
      assert.isTrue(Exit.isSuccess(cleanupResult));
    }).pipe(Effect.provide(layer));
  });

  it.effect("bounds place workspace waits with a retryable failure", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { launch } = yield* bindAndLaunch();
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threadId = dispatchThreadId(launch.lease.dispatchId);
      const release = yield* tracker.holdWorkspace(threadId);
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      control.launchBehavior = (input) =>
        Effect.succeed({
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
                id: RunId.make(`run:${input.threadId}`),
                threadId: input.threadId,
                ordinal: 1,
                status: "running",
              },
            ],
          } as never,
          resumed: false,
        });
      const placeFiber = yield* Effect.forkChild(
        Effect.exit(
          effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
        ),
      );
      yield* TestClock.adjust(Duration.seconds(31));
      yield* Effect.yieldNow;
      const placeExit = yield* Fiber.join(placeFiber);
      assert.isTrue(Exit.isFailure(placeExit));
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.phase, "placing");
      assert.equal(row?.thread_owned, 1);
      assert.equal(row?.worktree_owned, 0);
      yield* release;
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { phase: "failed" as const, held: false },
    { phase: "cancelled" as const, held: false },
    { phase: "failed" as const, held: true },
    { phase: "cancelled" as const, held: true },
  ])("rejects $phase workspace preparation in place mode (held=$held)", ({ phase, held }) => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, launch } = yield* bindAndLaunch();
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threadId = dispatchThreadId(launch.lease.dispatchId);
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
                  id: RunId.make(`run:${input.threadId}`),
                  threadId: input.threadId,
                  ordinal: 1,
                  status: "running",
                },
              ],
            } as never,
            resumed: false,
          };
        });
      yield* tracker.begin({
        threadId,
        branch: null,
        baseRef: "main",
        stages: [],
        fiber: null,
      });
      if (!held) yield* tracker.finish(threadId, phase, "setup failed");
      const releaseHold = held ? yield* tracker.holdWorkspace(threadId) : Effect.void;
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      if (held) {
        const placeFiber = yield* Effect.forkChild(
          Effect.exit(
            effects.place(claimed.value.request, {
              willRetry: true,
              effectId: claimed.value.id,
            }),
          ),
        );
        yield* Deferred.await(started);
        yield* tracker.finish(threadId, phase, "setup failed");
        yield* releaseHold;
        const placeExit = yield* Fiber.join(placeFiber);
        assert.isTrue(Exit.isFailure(placeExit));
        if (Exit.isFailure(placeExit)) {
          assert.equal(
            (Cause.squash(placeExit.cause) as { readonly code?: string }).code,
            "conflict",
          );
        }
      } else {
        const placeFiber = yield* Effect.forkChild(
          Effect.exit(
            effects.place(claimed.value.request, {
              willRetry: true,
              effectId: claimed.value.id,
            }),
          ),
        );
        const placeExit = yield* Fiber.join(placeFiber);
        assert.isTrue(Exit.isFailure(placeExit));
        if (Exit.isFailure(placeExit)) {
          assert.equal(
            (Cause.squash(placeExit.cause) as { readonly code?: string }).code,
            "conflict",
          );
        }
      }
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.phase, "placing");
      assert.equal(row?.placement_status, "pending");
      assert.equal(row?.cleanup_state, "none");
      assert.equal(row?.worktree_owned, 0);
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "placing");
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([{ phase: "failed" as const }, { phase: "cancelled" as const }])(
    "rejects $phase workspace preparation even when projection has a worktree",
    ({ phase }) => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const { launch } = yield* bindAndLaunch();
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threadId = dispatchThreadId(launch.lease.dispatchId);
        const projectedWorktree = `/tmp/n9-dispatch-worktrees/projected-${launch.lease.dispatchId}`;
        control.launchBehavior = (input) =>
          Effect.succeed({
            threadId: input.threadId!,
            projection: {
              thread: {
                id: input.threadId,
                projectId: input.projectId,
                worktreePath: projectedWorktree,
                deletedAt: null,
              },
              runs: [
                {
                  id: RunId.make(`run:${input.threadId}`),
                  threadId: input.threadId,
                  ordinal: 1,
                  status: "running",
                },
              ],
            } as never,
            resumed: false,
          });
        yield* tracker.begin({ threadId, branch: null, baseRef: "main", stages: [], fiber: null });
        yield* tracker.finish(threadId, phase, "setup failed");
        const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
        assert.isTrue(Option.isSome(claimed));
        if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
        const exit = yield* Effect.exit(
          effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
        );
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          assert.equal((Cause.squash(exit.cause) as { readonly code?: string }).code, "conflict");
        }
        const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
        assert.equal(row?.phase, "placing");
        assert.equal(row?.placement_status, "pending");
        assert.equal(row?.thread_owned, 1);
        assert.equal(row?.worktree_owned, 0);
        assert.isNull(row?.worktree_path);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("rejects failed preparation evidence after the setup snapshot expires", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { launch } = yield* bindAndLaunch();
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threadId = dispatchThreadId(launch.lease.dispatchId);
      yield* tracker.begin({
        threadId,
        branch: null,
        baseRef: "main",
        stages: [],
        fiber: null,
      });
      yield* tracker.finish(threadId, "failed", "setup failed");
      yield* TestClock.adjust(Duration.seconds(31));
      yield* Effect.yieldNow;
      assert.isNull(yield* tracker.get(threadId));
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const exit = yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
      );
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.equal((Cause.squash(exit.cause) as { readonly code?: string }).code, "conflict");
      }
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.phase, "placing");
      assert.equal(row?.worktree_owned, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([{ phase: "failed" as const }, { phase: "cancelled" as const }])(
    "rejects $phase preparation evidence recorded before begin",
    ({ phase }) => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const { launch } = yield* bindAndLaunch();
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threadId = dispatchThreadId(launch.lease.dispatchId);
        const release = yield* tracker.holdWorkspace(threadId);
        yield* release;
        yield* tracker.finish(threadId, phase, "project lookup failed");
        assert.isNull(yield* tracker.get(threadId));
        const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
        assert.isTrue(Option.isSome(claimed));
        if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
        const exit = yield* Effect.exit(
          effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
        );
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          assert.equal((Cause.squash(exit.cause) as { readonly code?: string }).code, "conflict");
        }
        const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
        assert.equal(row?.phase, "placing");
        assert.equal(row?.placement_status, "pending");
        assert.equal(row?.thread_owned, 1);
        assert.equal(row?.worktree_owned, 0);
        assert.isNull(row?.worktree_path);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("rejects placement when the launched run already failed", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { launch } = yield* bindAndLaunch();
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      control.launchBehavior = (input) =>
        Effect.succeed({
          threadId: input.threadId!,
          projection: {
            thread: {
              id: input.threadId,
              projectId: input.projectId,
              worktreePath: `/tmp/n9-dispatch-worktrees/projected-${input.threadId}`,
              deletedAt: null,
            },
            runs: [
              {
                id: RunId.make(`run:${input.threadId}`),
                threadId: input.threadId,
                ordinal: 1,
                status: "failed",
              },
            ],
          } as never,
          resumed: false,
        });
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const exit = yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
      );
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.equal((Cause.squash(exit.cause) as { readonly code?: string }).code, "conflict");
      }
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.phase, "placing");
      assert.equal(row?.placement_status, "pending");
      assert.equal(row?.thread_owned, 1);
      assert.equal(row?.worktree_owned, 0);
      assert.isNull(row?.worktree_path);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects placement when the persisted latest run has failed", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { launch } = yield* bindAndLaunch();
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = dispatchThreadId(launch.lease.dispatchId);
      control.threadRecords = () => ({
        thread: { id: threadId, projectId: PROJECT, deletedAt: null },
        runs: [{ id: RunId.make(`run:${threadId}`), threadId, ordinal: 1, status: "failed" }],
      });
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const exit = yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
      );
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.equal((Cause.squash(exit.cause) as { readonly code?: string }).code, "conflict");
      }
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.phase, "placing");
      assert.equal(row?.placement_status, "pending");
      assert.equal(row?.thread_owned, 1);
      assert.equal(row?.worktree_owned, 0);
      assert.isNull(row?.worktree_path);
    }).pipe(Effect.provide(layer));
  });

  it.effect("waits for async setup after release and places once preparation finishes done", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { launch } = yield* bindAndLaunch();
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threadId = dispatchThreadId(launch.lease.dispatchId);
      const projectedWorktree = `/tmp/n9-dispatch-worktrees/async-setup-${launch.lease.dispatchId}`;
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
                worktreePath: projectedWorktree,
                deletedAt: null,
              },
              runs: [
                {
                  id: RunId.make(`run:${input.threadId}`),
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
      yield* tracker.begin({
        threadId,
        branch: dispatchBranchName(launch.lease.dispatchId),
        baseRef: "main",
        stages: ["fetch", "checkout", "submodules", "setup-script", "agent"],
        fiber: null,
      });
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const placeFiber = yield* Effect.forkChild(
        Effect.exit(
          effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id }),
        ),
      );
      yield* Deferred.await(started);
      // Production releases the workspace hold before the async setup fiber is joined.
      yield* release;
      yield* Effect.yieldNow;
      assert.isUndefined(placeFiber.pollUnsafe());
      const waiting = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(waiting?.phase, "placing");
      assert.equal(waiting?.placement_status, "pending");
      assert.equal(waiting?.worktree_owned, 0);
      yield* tracker.finish(threadId, "done");
      const exit = yield* Fiber.join(placeFiber);
      assert.isTrue(Exit.isSuccess(exit));
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(row?.phase, "running");
      assert.equal(row?.placement_status, "placed");
      assert.equal(row?.worktree_owned, 1);
      assert.equal(row?.worktree_path, projectedWorktree);
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "place-worker" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("accepts a synchronous launch with no tracked workspace preparation", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* (function* () {
        const { service, launch } = yield* bindAndLaunch();
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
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
        return { service, launch, sql };
      })();
      const row = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(row?.phase, "running");
      assert.equal(row?.placement_status, "placed");
      assert.equal(row?.thread_owned, 1);
      assert.equal(row?.worktree_owned, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("bounds cleanup workspace waits and succeeds after release", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, launch, effects, outbox, sql } = yield* placeNullWorktree(control);
      const threadId = dispatchThreadId(launch.lease.dispatchId);
      control.threadShell = (id) =>
        id === threadId
          ? ({
              id: threadId,
              projectId: PROJECT,
              worktreePath: null,
              branch: `dispatch/${launch.lease.dispatchId}`,
              deletedAt: null,
            } as never)
          : null;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const releaseHold = yield* tracker.holdWorkspace(threadId);
      yield* cancelTask(service);
      const cleanupClaimed = yield* outbox.claimNext({ workerId: "cleanup-worker" });
      assert.isTrue(Option.isSome(cleanupClaimed));
      if (
        Option.isNone(cleanupClaimed) ||
        cleanupClaimed.value.request.type !== "dispatch.cleanup"
      ) {
        return yield* Effect.die("expected cleanup effect");
      }
      const cleanupRequest = cleanupClaimed.value.request;
      const cleanupEffectId = cleanupClaimed.value.id;
      const cleanupFiber = yield* Effect.forkChild(
        Effect.exit(
          effects.cleanup(cleanupRequest, { willRetry: true, effectId: cleanupEffectId }),
        ),
      );
      const timeoutExit = yield* advanceUntilDone(cleanupFiber);
      assert.isTrue(Exit.isFailure(timeoutExit));
      const pending = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(pending?.cleanup_state, "failed");
      assert.equal(pending?.live, 1);
      yield* releaseHold;
      const retry = yield* Effect.exit(
        effects.cleanup(cleanupRequest, { willRetry: true, effectId: cleanupEffectId }),
      );
      assert.isTrue(Exit.isSuccess(retry));
      const done = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(done?.cleanup_state, "done");
      assert.equal(done?.live, 0);
      assert.equal(control.threadCommands.length, 1);
      assert.equal(control.removedWorktrees.length, 0);
      assert.equal(control.deletedBranches.length, 1);
      assert.equal(control.deletedBranches[0]?.refName, `dispatch/${launch.lease.dispatchId}`);
      const tombstones = yield* sql`
        SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(tombstones.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not treat a running setup without a hold as done", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, launch, effects, sql } = yield* placeNullWorktree(control);
      const threadId = dispatchThreadId(launch.lease.dispatchId);
      control.threadShell = (id) =>
        id === threadId
          ? ({
              id: threadId,
              projectId: PROJECT,
              worktreePath: null,
              branch: `dispatch/${launch.lease.dispatchId}`,
              deletedAt: null,
            } as never)
          : null;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      yield* tracker.begin({ threadId, branch: null, baseRef: null, stages: [], fiber: null });
      yield* cancelTask(service);
      const blocked = yield* Effect.exit(
        effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: launch.lease.dispatchId,
            epoch: 1,
            reason: "unregistered-setup",
          },
          { willRetry: true, effectId: "cleanup-unregistered" },
        ),
      );
      assert.isTrue(Exit.isFailure(blocked));
      const pending = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(pending?.cleanup_state, "failed");
      assert.equal(pending?.live, 1);
      yield* tracker.finish(threadId, "done");
      const retry = yield* Effect.exit(
        effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId: launch.lease.dispatchId,
            epoch: 1,
            reason: "retry",
          },
          { willRetry: true, effectId: "cleanup-retry" },
        ),
      );
      assert.isTrue(Exit.isSuccess(retry));
      const done = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.equal(done?.cleanup_state, "done");
      assert.equal(done?.live, 0);
      assert.equal(control.threadCommands.length, 1);
      assert.equal(control.removedWorktrees.length, 0);
      assert.equal(control.deletedBranches.length, 1);
      assert.equal(control.deletedBranches[0]?.refName, `dispatch/${launch.lease.dispatchId}`);
      const tombstones = yield* sql`
        SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(tombstones.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses a fresh thread.delete commandId after a rejected cleanup attempt", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
      const dispatchId = placed.launch.lease.dispatchId;
      const threadId = dispatchThreadId(dispatchId);
      yield* cancelTask(placed.service);
      const cleanupClaimed = yield* placed.outbox.claimNext({ workerId: "worker-a" });
      assert.isTrue(Option.isSome(cleanupClaimed));
      if (
        Option.isNone(cleanupClaimed) ||
        cleanupClaimed.value.request.type !== "dispatch.cleanup"
      ) {
        return yield* Effect.die("expected cleanup effect");
      }
      control.threadDispatchFailure = { _tag: "OrchestratorCommandPreviouslyRejectedError" };
      const first = yield* Effect.exit(
        placed.effects.cleanup(cleanupClaimed.value.request, {
          willRetry: true,
          effectId: cleanupClaimed.value.id,
        }),
      );
      assert.isTrue(Exit.isFailure(first));
      const failedRow = yield* Store.loadAttemptRow(placed.sql, dispatchId);
      assert.equal(failedRow?.cleanup_state, "failed");
      assert.equal(failedRow?.live, 1);
      yield* placed.outbox.fail({
        effectId: cleanupClaimed.value.id,
        workerId: "worker-a",
        error: "rejected cleanup",
      });
      yield* recovery.reconcileActiveAttempts;
      const freshRow = yield* Store.loadAttemptRow(placed.sql, dispatchId);
      assert.equal(freshRow?.cleanup_generation, 1);
      assert.equal(freshRow?.cleanup_state, "pending");
      const reclaimed = yield* placed.outbox.claimNext({ workerId: "worker-b" });
      assert.isTrue(Option.isSome(reclaimed));
      if (Option.isNone(reclaimed) || reclaimed.value.request.type !== "dispatch.cleanup") {
        return yield* Effect.die("expected cleanup effect");
      }
      control.threadDispatchFailure = undefined;
      const second = yield* Effect.exit(
        placed.effects.cleanup(reclaimed.value.request, {
          willRetry: true,
          effectId: reclaimed.value.id,
        }),
      );
      assert.isTrue(Exit.isSuccess(second));
      const deleteCommands = control.threadCommands.filter(
        (command) => (command as { readonly type?: string }).type === "thread.delete",
      ) as ReadonlyArray<{ readonly commandId: string; readonly threadId?: string }>;
      assert.equal(deleteCommands.length, 2);
      assert.notEqual(deleteCommands[0]?.commandId, deleteCommands[1]?.commandId);
      assert.equal(deleteCommands[1]?.commandId, `dispatch:cleanup-thread:${dispatchId}:1:1`);
      const done = yield* Store.loadAttemptRow(placed.sql, dispatchId);
      assert.equal(done?.cleanup_state, "done");
      assert.equal(done?.live, 0);
      const tombstones = yield* placed.sql`
        SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(tombstones.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("recomputes phaseSync from the latest row after concurrent placement", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      const dispatchId = placed.launch.lease.dispatchId;
      yield* placed.sql`
        UPDATE room_dispatch_attempts
        SET phase = 'placing', placement_status = 'pending', cleanup_state = 'pending', live = 1
        WHERE dispatch_id = ${dispatchId}
      `;
      control.onThreadCommand = (command) =>
        Effect.gen(function* () {
          if ((command as { readonly type?: string }).type !== "thread.delete") return;
          yield* placed.sql`
            UPDATE room_dispatch_attempts
            SET phase = 'running', placement_status = 'placed'
            WHERE dispatch_id = ${dispatchId}
          `.pipe(Effect.orDie);
        });
      const cleanupResult = yield* Effect.exit(
        placed.effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId,
            epoch: 1,
            reason: "concurrent-placement",
          },
          { willRetry: true, effectId: "cleanup-fresh" },
        ),
      );
      assert.isTrue(Exit.isSuccess(cleanupResult));
      const row = yield* Store.loadAttemptRow(placed.sql, dispatchId);
      assert.equal(row?.phase, "running");
      assert.equal(row?.placement_status, "placed");
      assert.equal(row?.cleanup_state, "done");
      assert.equal(row?.live, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("detects concurrent ownership adoption during cleanup", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      const dispatchId = placed.launch.lease.dispatchId;
      yield* placed.sql`
        UPDATE room_dispatch_attempts
        SET thread_owned = 0, worktree_owned = 0, cleanup_state = 'pending', live = 1
        WHERE dispatch_id = ${dispatchId}
      `;
      yield* placed.sql`
        INSERT INTO room_dispatch_inputs (
          grant_id, fingerprint, room_id, binding_id, scope, version, run, plan, task_id,
          epoch, reader, pointer, digest, required, bytes, expires_at, content, dispatch_id,
          created_at
        ) VALUES (
          'grant-r6-stale', 'fingerprint-r6', ${ROOM}, ${BINDING}, 'scope', 1, 'run', 1,
          ${TASK}, 1, 'reader', 'ctx://input_r6_stale', ${"a".repeat(64)}, 1, 3,
          '2099-01-01T00:00:00.000Z', 'old', ${dispatchId},
          '2026-09-01T00:00:00.000Z'
        )
      `;
      yield* placed.sql.unsafe(`
        CREATE TRIGGER adopt_dispatch_ownership
        AFTER UPDATE OF content ON room_dispatch_inputs
        WHEN NEW.dispatch_id = '${dispatchId}' AND NEW.content IS NULL
        BEGIN
          UPDATE room_dispatch_attempts SET thread_owned = 1 WHERE dispatch_id = '${dispatchId}';
        END
      `);
      const cleanupExit = yield* Effect.exit(
        placed.effects.cleanup(
          {
            type: "dispatch.cleanup",
            dispatchId,
            epoch: 1,
            reason: "concurrent-placement",
          },
          { willRetry: true, effectId: "cleanup-fresh" },
        ),
      );
      assert.isTrue(Exit.isFailure(cleanupExit));
      if (Exit.isFailure(cleanupExit)) {
        assert.equal(
          (Cause.squash(cleanupExit.cause) as { readonly code?: string }).code,
          "conflict",
        );
      }
      const row = yield* Store.loadAttemptRow(placed.sql, dispatchId);
      assert.equal(row?.thread_owned, 1);
      assert.equal(row?.cleanup_state, "failed");
      assert.equal(row?.live, 1);
      assert.equal(control.removedWorktrees.length, 0);
      assert.equal(control.deletedBranches.length, 0);
    }).pipe(Effect.provide(layer));
  });
  it.effect("mints a fresh cleanup effect after exhaustion and recovers", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
      yield* cancelTask(placed.service);
      control.removeWorktreeFailuresRemaining = 1;
      const cleanupClaimed = yield* placed.outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(cleanupClaimed));
      if (
        Option.isNone(cleanupClaimed) ||
        cleanupClaimed.value.request.type !== "dispatch.cleanup"
      ) {
        return yield* Effect.die("expected cleanup effect");
      }
      const cleanupRequest = cleanupClaimed.value.request;
      const cleanupEffectId = cleanupClaimed.value.id;
      assert.equal(cleanupEffectId, `dispatch:cleanup:${placed.launch.lease.dispatchId}:1`);
      const first = yield* Effect.exit(
        placed.effects.cleanup(cleanupRequest, { willRetry: true, effectId: cleanupEffectId }),
      );
      assert.isTrue(Exit.isFailure(first));
      yield* placed.outbox.fail({
        effectId: cleanupEffectId,
        workerId: "w",
        error: "cleanup failed",
      });
      const failed = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(failed?.cleanup_state, "failed");
      assert.equal(failed?.live, 1);
      yield* recovery.reconcileActiveAttempts;
      const pending = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(pending?.cleanup_state, "pending");
      assert.equal(pending?.cleanup_generation, 1);
      const freshId = `dispatch:cleanup:${placed.launch.lease.dispatchId}:1:1`;
      const fresh = yield* placed.outbox.get(freshId);
      assert.isTrue(Option.isSome(fresh));
      const reclaimed = yield* placed.outbox.claimNext({ workerId: "w2" });
      assert.isTrue(Option.isSome(reclaimed));
      if (
        Option.isNone(reclaimed) ||
        reclaimed.value.id !== freshId ||
        reclaimed.value.request.type !== "dispatch.cleanup"
      ) {
        return yield* Effect.die("expected fresh cleanup effect");
      }
      const second = yield* Effect.exit(
        placed.effects.cleanup(reclaimed.value.request, { willRetry: true, effectId: freshId }),
      );
      assert.isTrue(Exit.isSuccess(second));
      const done = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(done?.cleanup_state, "done");
      assert.equal(done?.live, 0);
      assert.equal(control.removedWorktrees.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("recovers a fresh cleanup effect after EffectWorker exhausts maxAttempts", () => {
    const control = makeControl();
    const layer = makeWorkerLayer(control, { maxAttempts: 2, workerId: "cleanup-worker" });
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* cancelTask(placed.service);
      control.removeWorktreeFailuresRemaining = 5;
      assert.isTrue(yield* worker.runOnce());
      const baseId = `dispatch:cleanup:${placed.launch.lease.dispatchId}:1`;
      const first = yield* placed.outbox.get(baseId);
      assert.equal(Option.getOrThrow(first).status, "pending");
      assert.equal(Option.getOrThrow(first).attemptCount, 1);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        assert.isTrue(yield* worker.runOnce());
        const current = yield* placed.outbox.get(baseId);
        if (Option.getOrThrow(current).status === "failed") break;
        yield* TestClock.adjust(Duration.millis(100));
      }
      const exhausted = yield* placed.outbox.get(baseId);
      assert.equal(Option.getOrThrow(exhausted).status, "failed");
      const failed = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(failed?.cleanup_state, "failed");
      control.removeWorktreeFailuresRemaining = 0;
      yield* recovery.reconcileActiveAttempts;
      const freshId = `dispatch:cleanup:${placed.launch.lease.dispatchId}:1:1`;
      const fresh = yield* placed.outbox.get(freshId);
      assert.equal(Option.getOrThrow(fresh).status, "pending");
      const reclaimed = yield* placed.outbox.claimNext({ workerId: "w2" });
      assert.isTrue(Option.isSome(reclaimed));
      if (
        Option.isNone(reclaimed) ||
        reclaimed.value.id !== freshId ||
        reclaimed.value.request.type !== "dispatch.cleanup"
      ) {
        return yield* Effect.die("expected fresh cleanup effect");
      }
      yield* placed.effects.cleanup(reclaimed.value.request, {
        willRetry: true,
        effectId: freshId,
      });
      yield* placed.outbox.succeed({ effectId: freshId, workerId: "w2" });
      const done = yield* Store.loadAttemptRow(placed.sql, placed.launch.lease.dispatchId);
      assert.equal(done?.cleanup_state, "done");
      assert.equal(done?.live, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "persists timed-out place compensation and recovery cleans the orphan thread and git resources",
    () => {
      const control = makeControl();
      control.trackGitResources = true;
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const service = yield* DispatchService.DispatchService;
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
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
        const dispatchId = launched.bindings[0]!.binding.tasks[0]!.current!.lease.dispatchId;
        const threadId = dispatchThreadId(dispatchId);
        const worktreePath = `/tmp/n9-dispatch-worktrees/orphan-${dispatchId}`;
        const branch = `dispatch/${dispatchId}`;
        const started = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        control.launchBehavior = (input) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(proceed);
            control.worktreeRegistry.add(worktreePath);
            control.branchRegistry.add(branch);
            control.threadShell = (id) =>
              id === threadId
                ? ({
                    id: threadId,
                    projectId: PROJECT,
                    worktreePath,
                    branch,
                    deletedAt: null,
                    archivedAt: null,
                  } as never)
                : null;
            control.threadProjection = (id) =>
              id === threadId
                ? ({
                    thread: {
                      id: threadId,
                      projectId: PROJECT,
                      worktreePath: null,
                      deletedAt: null,
                    },
                    runs: [
                      {
                        id: RunId.make(`run:${threadId}`),
                        threadId,
                        ordinal: 1,
                        status: "running",
                      },
                    ],
                  } as never)
                : undefined;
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
                    id: RunId.make(`run:${input.threadId}`),
                    threadId,
                    ordinal: 1,
                    status: "running",
                  },
                ],
              } as never,
              resumed: false,
            };
          });
        const claimedPlace = yield* outbox.claimNext({ workerId: "worker-a" });
        assert.isTrue(Option.isSome(claimedPlace));
        if (Option.isNone(claimedPlace) || claimedPlace.value.request.type !== "dispatch.place") {
          return yield* Effect.die("expected place effect");
        }
        const placeFiber = yield* Effect.forkChild(
          Effect.exit(
            effects.place(claimedPlace.value.request, {
              willRetry: true,
              effectId: claimedPlace.value.id,
            }),
          ),
        );
        yield* Deferred.await(started);
        yield* cancelTask(service);
        const cleanupClaimed = yield* outbox.claimNext({ workerId: "worker-b" });
        assert.isTrue(Option.isSome(cleanupClaimed));
        if (
          Option.isNone(cleanupClaimed) ||
          cleanupClaimed.value.request.type !== "dispatch.cleanup"
        ) {
          return yield* Effect.die("expected cleanup effect");
        }
        const earlyCleanup = yield* Effect.exit(
          effects.cleanup(cleanupClaimed.value.request, {
            willRetry: true,
            effectId: cleanupClaimed.value.id,
          }),
        );
        assert.isTrue(Exit.isSuccess(earlyCleanup));
        yield* outbox.succeed({ effectId: cleanupClaimed.value.id, workerId: "worker-b" });
        const earlyRow = yield* Store.loadAttemptRow(sql, dispatchId);
        assert.equal(earlyRow?.cleanup_state, "done");
        assert.equal(earlyRow?.live, 0);
        assert.equal(earlyRow?.thread_owned, 0);
        assert.equal(control.threadCommands.length, 0);
        assert.equal(control.removedWorktrees.length, 0);
        assert.equal(control.deletedBranches.length, 0);

        const releaseHold = yield* tracker.holdWorkspace(threadId);
        yield* Deferred.succeed(proceed, undefined);
        for (let index = 0; index < 8; index += 1) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.seconds(5));
        }
        const placeExit = yield* Fiber.join(placeFiber);
        assert.isTrue(Exit.isSuccess(placeExit));
        yield* releaseHold;
        const afterCompensation = yield* Store.loadAttemptRow(sql, dispatchId);
        assert.equal(afterCompensation?.cleanup_state, "failed");
        assert.equal(afterCompensation?.live, 1);
        assert.equal(afterCompensation?.thread_owned, 1);
        assert.equal(afterCompensation?.cleanup_generation, 0);
        const activeDispatchRows = yield* sql`
          SELECT 1 FROM room_dispatch_attempts
          WHERE room_id = ${ROOM}
            AND thread_id = ${threadId}
            AND thread_id IS NOT NULL
            AND live = 1
        `;
        assert.equal(activeDispatchRows.length, 1);

        yield* recovery.reconcileActiveAttempts;
        const pending = yield* Store.loadAttemptRow(sql, dispatchId);
        assert.equal(pending?.cleanup_state, "pending");
        assert.equal(pending?.cleanup_generation, 1);
        const freshId = dispatchCleanupEffectId(dispatchId, 1, 1);
        const fresh = yield* outbox.get(freshId);
        assert.isTrue(Option.isSome(fresh));
        const reclaimed = yield* outbox.claimNext({ workerId: "worker-c" });
        assert.isTrue(Option.isSome(reclaimed));
        if (Option.isNone(reclaimed) || reclaimed.value.request.type !== "dispatch.cleanup") {
          return yield* Effect.die("expected cleanup effect");
        }
        yield* effects.cleanup(reclaimed.value.request, {
          willRetry: true,
          effectId: reclaimed.value.id,
        });
        yield* outbox.succeed({ effectId: freshId, workerId: "worker-c" });
        const done = yield* Store.loadAttemptRow(sql, dispatchId);
        assert.equal(done?.cleanup_state, "done");
        assert.equal(done?.live, 0);
        assert.equal(done?.thread_owned, 1);
        assert.equal(
          control.threadCommands.filter(
            (command) => (command as { readonly type?: string }).type === "thread.delete",
          ).length,
          1,
        );
        assert.equal(control.removedWorktrees.length, 1);
        assert.equal(control.removedWorktrees[0]?.path, worktreePath);
        assert.equal(control.deletedBranches.length, 1);
        assert.equal(control.deletedBranches[0]?.refName, branch);
        assert.equal(control.worktreeRegistry.size, 0);
        assert.equal(control.branchRegistry.size, 0);
        const tombstones = yield* sql`
          SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
        `;
        assert.equal(tombstones.length, 1);

        yield* recovery.reconcileActiveAttempts;
        const stable = yield* Store.loadAttemptRow(sql, dispatchId);
        assert.equal(stable?.cleanup_state, "done");
        assert.equal(stable?.cleanup_generation, 1);
        assert.equal(stable?.live, 0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("caps cleanup generations and converges at exhaustion", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
      const dispatchId = placed.launch.lease.dispatchId;
      const MAX = Store.DISPATCH_CLEANUP_MAX_GENERATION;
      yield* cancelTask(placed.service);
      control.removeWorktreeError = gitError(undefined, "persistent failure");
      for (let generation = 0; generation <= MAX; generation += 1) {
        const claimed = yield* placed.outbox.claimNext({ workerId: `w-${generation}` });
        assert.isTrue(Option.isSome(claimed));
        if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.cleanup") {
          return yield* Effect.die("expected cleanup effect");
        }
        assert.equal(claimed.value.id, dispatchCleanupEffectId(dispatchId, 1, generation));
        const exit = yield* Effect.exit(
          placed.effects.cleanup(claimed.value.request, {
            willRetry: true,
            effectId: claimed.value.id,
          }),
        );
        assert.isTrue(Exit.isFailure(exit));
        yield* placed.outbox.fail({
          effectId: claimed.value.id,
          workerId: `w-${generation}`,
          error: "cleanup failed",
        });
        if (generation < MAX) {
          yield* recovery.reconcileActiveAttempts;
          const pendingRow = yield* Store.loadAttemptRow(placed.sql, dispatchId);
          assert.equal(pendingRow?.cleanup_state, "pending");
          assert.equal(pendingRow?.cleanup_generation, generation + 1);
        }
      }
      yield* recovery.reconcileActiveAttempts;
      const exhausted = yield* Store.loadAttemptRow(placed.sql, dispatchId);
      assert.equal(exhausted?.cleanup_state, "failed");
      assert.equal(exhausted?.cleanup_generation, MAX);
      assert.equal(exhausted?.error_code, Store.DISPATCH_CLEANUP_EXHAUSTED_CODE);
      const rows = yield* placed.sql`
        SELECT effect_id FROM orchestration_v2_effect_outbox WHERE effect_type = 'dispatch.cleanup'
      `;
      assert.equal(rows.length, 0);
      yield* recovery.reconcileActiveAttempts;
      const stable = yield* Store.loadAttemptRow(placed.sql, dispatchId);
      assert.equal(stable?.cleanup_generation, MAX);
      assert.equal(stable?.cleanup_state, "failed");
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([{ generation: 0 }, { generation: Store.DISPATCH_CLEANUP_MAX_GENERATION }])(
    "does not overwrite a concurrently completed cleanup row (generation=$generation)",
    ({ generation }) => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const placed = yield* placeRunning();
        const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
        const dispatchId = placed.launch.lease.dispatchId;
        yield* cancelTask(placed.service);
        const cleanupClaimed = yield* placed.outbox.claimNext({ workerId: "worker-a" });
        assert.isTrue(Option.isSome(cleanupClaimed));
        if (Option.isNone(cleanupClaimed)) return;
        if (cleanupClaimed.value.request.type !== "dispatch.cleanup") return;
        yield* placed.outbox.fail({
          effectId: cleanupClaimed.value.id,
          workerId: "worker-a",
          error: "cleanup failed",
        });
        yield* placed.sql`
          UPDATE room_dispatch_attempts
          SET cleanup_generation = ${generation}
          WHERE dispatch_id = ${dispatchId}
        `;
        const targetId = dispatchCleanupEffectId(dispatchId, 1, generation);
        let completed = false;
        control.onOutboxGet = (effectId) =>
          Effect.gen(function* () {
            if (completed || effectId !== targetId) return;
            completed = true;
            yield* placed.sql`
              UPDATE room_dispatch_attempts
              SET cleanup_state = 'done', live = 0, error_code = NULL
              WHERE dispatch_id = ${dispatchId}
            `.pipe(Effect.orDie);
          });
        yield* recovery.reconcileActiveAttempts;
        const row = yield* Store.loadAttemptRow(placed.sql, dispatchId);
        assert.isTrue(completed);
        assert.equal(row?.cleanup_state, "done");
        assert.equal(row?.live, 0);
        assert.isNull(row?.error_code);
        assert.equal(row?.cleanup_generation, generation);
        const next = yield* placed.outbox.get(
          dispatchCleanupEffectId(dispatchId, 1, generation + 1),
        );
        assert.isTrue(Option.isNone(next));
      }).pipe(Effect.provide(layer));
    },
  );
  it.effect("does not double-increment cleanup generation on overlapping recovery", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const placed = yield* placeRunning();
      const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
      const dispatchId = placed.launch.lease.dispatchId;
      yield* cancelTask(placed.service);
      const cleanupClaimed = yield* placed.outbox.claimNext({ workerId: "worker-a" });
      assert.isTrue(Option.isSome(cleanupClaimed));
      if (Option.isNone(cleanupClaimed)) return;
      if (cleanupClaimed.value.request.type !== "dispatch.cleanup") return;
      yield* placed.outbox.fail({
        effectId: cleanupClaimed.value.id,
        workerId: "worker-a",
        error: "cleanup failed",
      });
      const targetId = dispatchCleanupEffectId(dispatchId, 1, 0);
      let advanced = false;
      control.onOutboxGet = (effectId) =>
        Effect.gen(function* () {
          if (advanced || effectId !== targetId) return;
          advanced = true;
          yield* placed.sql`
            UPDATE room_dispatch_attempts
            SET cleanup_generation = 1, cleanup_state = 'pending'
            WHERE dispatch_id = ${dispatchId}
          `.pipe(Effect.orDie);
        });
      yield* recovery.reconcileActiveAttempts;
      const row = yield* Store.loadAttemptRow(placed.sql, dispatchId);
      assert.isTrue(advanced);
      assert.equal(row?.cleanup_generation, 1);
      assert.equal(row?.cleanup_state, "pending");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "keeps an owned cleanup-pending attempt visible after retry launch and failed cleanup",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const { service, launch } = yield* bindAndLaunch();
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const oldDispatchId = launch.lease.dispatchId;
        const oldThreadId = dispatchThreadId(oldDispatchId);
        const placeClaimed = yield* outbox.claimNext({ workerId: "place-worker" });
        assert.isTrue(Option.isSome(placeClaimed));
        if (Option.isNone(placeClaimed) || placeClaimed.value.request.type !== "dispatch.place") {
          return;
        }
        yield* effects.place(placeClaimed.value.request, {
          willRetry: true,
          effectId: placeClaimed.value.id,
        });
        yield* outbox.succeed({ effectId: placeClaimed.value.id, workerId: "place-worker" });
        const placedRow = yield* Store.loadAttemptRow(sql, oldDispatchId);
        assert.equal(placedRow?.thread_owned, 1);
        assert.equal(placedRow?.worktree_owned, 1);
        const reported = yield* provideTestCaller(
          service.workerReport({ threadId: oldThreadId, outcome: "failed" }),
        );
        const cleanupClaimed = yield* outbox.claimNext({ workerId: "cleanup-worker" });
        assert.isTrue(Option.isSome(cleanupClaimed));
        if (
          Option.isNone(cleanupClaimed) ||
          cleanupClaimed.value.request.type !== "dispatch.cleanup"
        ) {
          return;
        }
        const newDispatchId = DispatchAttemptId.make("att-retry-after-failure");
        const retried = yield* provideTestCaller(
          service.launch({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            mode: "retry",
            previous: oldDispatchId,
            expectedVersion: reported.bindings[0]!.binding.version,
            projectId: PROJECT,
            baseRef: "main",
            dispatchId: newDispatchId,
          }),
        );
        assert.equal(
          retried.bindings[0]!.binding.tasks[0]!.current!.lease.dispatchId,
          newDispatchId,
        );
        const oldAfterRetry = yield* Store.loadAttemptRow(sql, oldDispatchId);
        assert.equal(oldAfterRetry?.live, 1);
        assert.equal(oldAfterRetry?.cleanup_state, "pending");
        assert.equal(oldAfterRetry?.thread_owned, 1);
        const newAfterRetry = yield* Store.loadAttemptRow(sql, newDispatchId);
        assert.equal(newAfterRetry?.live, 1);
        assert.equal(newAfterRetry?.cleanup_state, "none");

        control.threadDispatchFailure = { _tag: "OrchestratorCommandPreviouslyRejectedError" };
        const cleanupExit = yield* Effect.exit(
          effects.cleanup(cleanupClaimed.value.request, {
            willRetry: true,
            effectId: cleanupClaimed.value.id,
          }),
        );
        assert.isTrue(Exit.isFailure(cleanupExit));
        const failedOld = yield* Store.loadAttemptRow(sql, oldDispatchId);
        assert.equal(failedOld?.cleanup_state, "failed");
        assert.equal(failedOld?.live, 1);
        assert.equal(failedOld?.thread_owned, 1);
        const activeRows = yield* listActiveRoomDispatchThreads(sql, ROOM);
        assert.isTrue(activeRows.some((row) => row.thread_id === oldThreadId));
        // Historical rows that were already deactivated remain visible while owned cleanup is unfinished.
        yield* sql`
          UPDATE room_dispatch_attempts SET live = 0 WHERE dispatch_id = ${oldDispatchId}
        `;
        const fallbackRows = yield* listActiveRoomDispatchThreads(sql, ROOM);
        assert.isTrue(fallbackRows.some((row) => row.thread_id === oldThreadId));
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "clears cleanup_exhausted when an explicit stop reopens cleanup and completes it",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const { service, launch } = yield* bindAndLaunch();
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
        const dispatchId = launch.lease.dispatchId;
        const threadId = dispatchThreadId(dispatchId);
        const placeClaimed = yield* outbox.claimNext({ workerId: "place-worker" });
        assert.isTrue(Option.isSome(placeClaimed));
        if (Option.isNone(placeClaimed) || placeClaimed.value.request.type !== "dispatch.place") {
          return;
        }
        yield* effects.place(placeClaimed.value.request, {
          willRetry: true,
          effectId: placeClaimed.value.id,
        });
        yield* outbox.succeed({ effectId: placeClaimed.value.id, workerId: "place-worker" });
        yield* provideTestCaller(service.workerReport({ threadId, outcome: "failed" }));
        control.removeWorktreeError = gitError(undefined, "persistent failure");
        const MAX = Store.DISPATCH_CLEANUP_MAX_GENERATION;
        for (let generation = 0; generation <= MAX; generation += 1) {
          const claimed = yield* outbox.claimNext({ workerId: `w-${generation}` });
          assert.isTrue(Option.isSome(claimed));
          if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.cleanup") {
            return yield* Effect.die("expected cleanup effect");
          }
          assert.equal(claimed.value.id, dispatchCleanupEffectId(dispatchId, 1, generation));
          const exit = yield* Effect.exit(
            effects.cleanup(claimed.value.request, {
              willRetry: true,
              effectId: claimed.value.id,
            }),
          );
          assert.isTrue(Exit.isFailure(exit));
          yield* outbox.fail({
            effectId: claimed.value.id,
            workerId: `w-${generation}`,
            error: "cleanup failed",
          });
          if (generation < MAX) yield* recovery.reconcileActiveAttempts;
        }
        yield* recovery.reconcileActiveAttempts;
        const exhausted = yield* Store.loadAttemptRow(sql, dispatchId);
        assert.equal(exhausted?.cleanup_state, "failed");
        assert.equal(exhausted?.cleanup_generation, MAX);
        assert.equal(exhausted?.error_code, Store.DISPATCH_CLEANUP_EXHAUSTED_CODE);

        const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
        const stopped = yield* provideTestCaller(
          service.stop({
            roomId: ROOM,
            bindingId: BINDING,
            route: launch.lease.route!,
            scope: "round",
            expectedVersion: shown.bindings[0]!.binding.version,
          }),
        );
        assert.equal(stopped.bindings[0]!.binding.tasks[0]!.phase, "failed");
        const reopened = yield* Store.loadAttemptRow(sql, dispatchId);
        assert.equal(reopened?.cleanup_state, "pending");
        assert.equal(reopened?.live, 1);
        assert.isNull(reopened?.error_code);

        control.removeWorktreeError = undefined;
        const finishClaimed = yield* outbox.claimNext({ workerId: "cleanup-finish" });
        assert.isTrue(Option.isSome(finishClaimed));
        if (
          Option.isNone(finishClaimed) ||
          finishClaimed.value.request.type !== "dispatch.cleanup"
        ) {
          return;
        }
        yield* effects.cleanup(finishClaimed.value.request, {
          willRetry: true,
          effectId: finishClaimed.value.id,
        });
        yield* outbox.succeed({ effectId: finishClaimed.value.id, workerId: "cleanup-finish" });
        const done = yield* Store.loadAttemptRow(sql, dispatchId);
        assert.equal(done?.cleanup_state, "done");
        assert.equal(done?.live, 0);
        assert.isNull(done?.error_code);
        assert.equal(control.removedWorktrees.length, 1);
        assert.equal(control.removedWorktrees[0]?.path, `/tmp/n9-dispatch-worktrees/${threadId}`);
        assert.isAtLeast(control.deletedBranches.length, 1);
        assert.isTrue(
          control.deletedBranches.every((entry) => entry.refName === `dispatch/${dispatchId}`),
        );
        assert.isAtLeast(
          control.threadCommands.filter(
            (command) => (command as { readonly type?: string }).type === "thread.delete",
          ).length,
          1,
        );
        const tombstones = yield* sql`
          SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
        `;
        assert.equal(tombstones.length, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it("namespaces cleanup effect ids against colon-bearing dispatch ids", () => {
    const first = dispatchCleanupEffectId("att:1", 2, 0);
    const second = dispatchCleanupEffectId("att", 1, 2);
    assert.notEqual(first, second);
    assert.equal(first, "dispatch:cleanup:att%3A1:2");
    assert.equal(second, "dispatch:cleanup:att:1:2");
  });

  it("namespaces forward and notice ids against colon-bearing dispatch ids", () => {
    const forwardFirst = dispatchForwardEffectId("att:1", 1, "q");
    const forwardSecond = dispatchForwardEffectId("att", 1, "1:q");
    assert.notEqual(forwardFirst, forwardSecond);
    assert.equal(forwardFirst, "dispatch:forward:att%3A1:1:q");
    assert.equal(forwardSecond, "dispatch:forward:att:1:1%3Aq");

    // Real collision under the old unescaped `${dispatchId}:${epoch}:${subject}:${ref}` format.
    const noticeFirst = dispatchNoticeEffectId("att", 1, "question", "1:question:r");
    const noticeSecond = dispatchNoticeEffectId("att:1:question", 1, "question", "r");
    assert.notEqual(noticeFirst, noticeSecond);
    assert.equal(noticeFirst, "dispatch:notice:att:1:question:1%3Aquestion%3Ar");
    assert.equal(noticeSecond, "dispatch:notice:att%3A1%3Aquestion:1:question:r");
  });

  it("encodes dispatch branch names into refs git accepts", () => {
    assert.equal(dispatchBranchName("att-safe_1"), "dispatch/att-safe_1");
    assert.equal(dispatchBranchName("att:1"), "dispatch/att%3A1");
    assert.equal(dispatchBranchName("att..1"), "dispatch/att%2E%2E1");
    for (const dispatchId of ["att:1", "att..1", "att.lock", "att.", "att:r6:colon"]) {
      const branch = dispatchBranchName(dispatchId);
      const checked = NodeChildProcess.spawnSync("git", ["check-ref-format", "--branch", branch], {
        encoding: "utf8",
      });
      assert.equal(checked.status, 0, `${dispatchId} -> ${branch}: ${checked.stderr}`);
    }
    const longDotted = `a${".".repeat(95)}`;
    const longColoned = `a${":".repeat(95)}`;
    assert.equal(longDotted.length, 96);
    assert.equal(longColoned.length, 96);
    const dottedBranch = dispatchBranchName(longDotted);
    const colonedBranch = dispatchBranchName(longColoned);
    assert.notEqual(dottedBranch, colonedBranch);
    assert.equal(dispatchBranchName(longDotted), dottedBranch);
    assert.isAtMost(dottedBranch.slice("dispatch/".length).length, 200);
    assert.isAtMost(colonedBranch.slice("dispatch/".length).length, 200);
    const sharedPrefix = `a${":".repeat(94)}`;
    const otherBranch = dispatchBranchName(`${sharedPrefix}c`);
    const firstBranch = dispatchBranchName(`${sharedPrefix}b`);
    assert.notEqual(firstBranch, otherBranch);
    const craftedLong = `aaa${":".repeat(67)}`;
    const craftedHash = NodeCrypto.createHash("sha256")
      .update(craftedLong)
      .digest("hex")
      .slice(0, 16);
    const dashLookalike = `aaa${":".repeat(60)}-${craftedHash}`;
    assert.isAtMost(dashLookalike.length, 96);
    assert.notEqual(dispatchBranchName(dashLookalike), dispatchBranchName(craftedLong));
    for (const branch of [
      dottedBranch,
      colonedBranch,
      firstBranch,
      otherBranch,
      dispatchBranchName(craftedLong),
      dispatchBranchName(dashLookalike),
    ]) {
      const checked = NodeChildProcess.spawnSync("git", ["check-ref-format", "--branch", branch], {
        encoding: "utf8",
      });
      assert.equal(checked.status, 0, `${branch}: ${checked.stderr}`);
    }
  });

  it("creates truncated branches git accepts for 96-character dispatch ids", () => {
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-dispatch-branch-"));
    try {
      NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: repo });
      NodeChildProcess.execFileSync(
        "git",
        [
          "-c",
          "user.email=n9@example.com",
          "-c",
          "user.name=N9",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--allow-empty",
          "-qm",
          "init",
        ],
        { cwd: repo },
      );
      const longIds = [
        `a${".".repeat(95)}`,
        `a${":".repeat(95)}`,
        `a${":".repeat(94)}b`,
        `a${":".repeat(94)}c`,
      ];
      const branches = longIds.map(dispatchBranchName);
      assert.notEqual(branches[2], branches[3]);
      for (const branch of branches) {
        const component = branch.slice("dispatch/".length);
        assert.isAtMost(component.length, 200);
        const checked = NodeChildProcess.spawnSync(
          "git",
          ["check-ref-format", "--branch", branch],
          {
            encoding: "utf8",
          },
        );
        assert.equal(checked.status, 0, `${branch}: ${checked.stderr}`);
        const created = NodeChildProcess.spawnSync("git", ["branch", branch], {
          cwd: repo,
          encoding: "utf8",
        });
        assert.equal(created.status, 0, `${branch}: ${created.stderr}`);
      }
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });

  it.effect("places and cleans colon-bearing dispatch ids with encoded branches", () => {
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
      const dispatchId = DispatchAttemptId.make("att:1");
      yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
          dispatchId,
        }),
      );
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      yield* effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id });
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "place-worker" });
      const launchInput = control.launchCalls[0]!;
      assert.equal(launchInput.workspaceStrategy.type, "worktree");
      if (launchInput.workspaceStrategy.type === "worktree") {
        assert.equal(launchInput.workspaceStrategy.branch, "dispatch/att%3A1");
      }
      yield* provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK }));
      const cleanupClaimed = yield* outbox.claimNext({ workerId: "cleanup-worker" });
      assert.isTrue(Option.isSome(cleanupClaimed));
      if (
        Option.isNone(cleanupClaimed) ||
        cleanupClaimed.value.request.type !== "dispatch.cleanup"
      ) {
        return;
      }
      yield* effects.cleanup(cleanupClaimed.value.request, {
        willRetry: true,
        effectId: cleanupClaimed.value.id,
      });
      assert.equal(control.removedWorktrees.length, 1);
      assert.equal(control.deletedBranches.length, 1);
      assert.equal(control.deletedBranches[0]?.refName, "dispatch/att%3A1");
      assert.equal(
        control.threadCommands.filter(
          (command) => (command as { readonly type?: string }).type === "thread.delete",
        ).length,
        1,
      );
      const tombstones = yield* sql`
        SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${dispatchThreadId(dispatchId)}
      `;
      assert.equal(tombstones.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses the same truncated branch name for place and cleanup", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      const dispatchId = DispatchAttemptId.make(`a${":".repeat(95)}`);
      const expectedBranch = dispatchBranchName(dispatchId);
      assert.isAtMost(expectedBranch.slice("dispatch/".length).length, 200);
      yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
          dispatchId,
        }),
      );
      const claimed = yield* outbox.claimNext({ workerId: "place-worker" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      yield* effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id });
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "place-worker" });
      const launchInput = control.launchCalls[0]!;
      assert.equal(launchInput.workspaceStrategy.type, "worktree");
      if (launchInput.workspaceStrategy.type === "worktree") {
        assert.equal(launchInput.workspaceStrategy.branch, expectedBranch);
      }
      yield* provideTestCaller(service.cancel({ roomId: ROOM, bindingId: BINDING, task: TASK }));
      const cleanupClaimed = yield* outbox.claimNext({ workerId: "cleanup-worker" });
      assert.isTrue(Option.isSome(cleanupClaimed));
      if (
        Option.isNone(cleanupClaimed) ||
        cleanupClaimed.value.request.type !== "dispatch.cleanup"
      ) {
        return;
      }
      yield* effects.cleanup(cleanupClaimed.value.request, {
        willRetry: true,
        effectId: cleanupClaimed.value.id,
      });
      assert.equal(control.deletedBranches[0]?.refName, expectedBranch);
    }).pipe(Effect.provide(layer));
  });
});

describe("dispatch worker model selection", () => {
  const memberInstanceId = RoomMemberInstanceId.make("rmi:worker-1");
  const insertMemberFixture = (sql: SqlClient.SqlClient) =>
    Effect.gen(function* () {
      const spec = {
        persona: "member",
        defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "member-model" },
        runtimeModeLimit: "approval-required",
        allowMcp: true,
        skills: [],
        seedNotes: [],
      };
      const specJson = JSON.stringify(spec);
      const now = "2026-09-01T00:00:00.000Z";
      yield* sql`
        INSERT OR REPLACE INTO bot_templates (
          template_id, name, name_key, status, head_version, source_json,
          created_at, updated_at, deleted_at
        ) VALUES (
          'tpl:dispatch-member', 'Member', 'member', 'active', 1, '{"kind":"manual"}',
          ${now}, ${now}, NULL
        )
      `;
      yield* sql`
        INSERT OR REPLACE INTO bot_template_versions (
          template_id, version, spec_json, content_hash, change_note, created_at
        ) VALUES (
          'tpl:dispatch-member', 1, ${specJson}, 'hash-1', NULL, ${now}
        )
      `;
      yield* sql`
        INSERT OR REPLACE INTO room_member_instances (
          instance_id, room_id, template_id, pinned_version, status, display_name,
          baseline_json, overrides_json, folder_access_json, capabilities_json,
          joined_at, created_at, updated_at
        ) VALUES (
          ${memberInstanceId}, ${ROOM}, 'tpl:dispatch-member', 1, 'active', 'member',
          ${specJson}, '{}', '{"kind":"all_mounted"}',
          '["room.read_timeline","room.ask","room.tell","room.pin.write","room.note.write"]',
          ${now}, ${now}, ${now}
        )
      `;
    });

  it.effect("uses member effective defaultModel when explicit/lease model is absent", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const sql = yield* SqlClient.SqlClient;
      yield* insertMemberFixture(sql);
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const service = yield* DispatchService.DispatchService;
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
          instanceId: memberInstanceId,
        }),
      );
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      yield* effects.place(claimed.value.request, { willRetry: true, effectId: claimed.value.id });
      assert.isTrue(yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" }));
      assert.deepEqual(control.launchCalls[0]!.modelSelection, {
        instanceId: ProviderInstanceId.make("n9"),
        model: "member-model",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails closed when no explicit, member, or project default model exists", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE projection_projects SET default_model_selection_json = NULL WHERE project_id = ${PROJECT}`;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* bindAndLaunch();
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const effects = yield* DispatchEffects.DispatchEffects;
      const failure = yield* effects
        .place(claimed.value.request, { willRetry: true, effectId: claimed.value.id })
        .pipe(Effect.flip);
      assert.equal(failure.code, "invalid_request");
      assert.include(failure.message, "No model selection is available");
      assert.equal(control.launchCalls.length, 0);
    }).pipe(Effect.provide(layer));
  });
});

describe("legacy room effect guards", () => {
  it.effect("fails a place effect for a legacy room instead of launching a worker", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const { launch } = yield* bindAndLaunch();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE rooms SET project_binding = 'legacy' WHERE room_id = ${ROOM}`;
      const claimed = yield* outbox.claimNext({ workerId: "legacy-w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") return;
      const exit = yield* Effect.exit(
        effects.place(claimed.value.request, { willRetry: false, effectId: claimed.value.id }),
      );
      assert.isTrue(Exit.isFailure(exit));
      const row = yield* Store.loadAttemptRow(sql, launch.lease.dispatchId);
      assert.strictEqual(row?.phase, "failed");
      assert.strictEqual(control.launchCalls.length, 0);
    }).pipe(Effect.provide(layer));
  });
});
