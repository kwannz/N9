// 职责：W3-04 阻塞测试：accept/report 先 fence 后读 HEAD，同锁二次读 HEAD 相等才提交，冲突回滚。
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DispatchAttemptId,
  DispatchBindingId,
  DispatchError,
  DispatchTaskId,
  type DispatchNodePlan,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  RoomId,
  ThreadId,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as DispatchEffects from "./DispatchEffects.ts";
import * as DispatchRecoveryService from "./DispatchRecoveryService.ts";
import * as DispatchService from "./DispatchService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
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
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);

const node = {
  task: TASK,
  parent: null,
  dependencies: [],
  inputs: [],
  rules: [{ key: "tests", kind: "artifact" as const, issuer: "workspace" }],
  reviewer: "owner" as const,
  merge: null,
};

const startRunning = () =>
  Effect.gen(function* () {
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
    return { service, effects, outbox, sql, launched };
  });

const launchAndPlace = () =>
  Effect.gen(function* () {
    const { service, effects, outbox, sql, launched } = yield* startRunning();
    const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
    const claimed = yield* outbox.claimNext({ workerId: "test-worker" });
    assert.isTrue(Option.isSome(claimed));
    if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
      yield* effects.place(claimed.value.request, {
        willRetry: true,
        effectId: claimed.value.id,
      });
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "test-worker" });
    }
    return { service, effects, outbox, sql, attempt };
  });

const projectionWithRuns = (
  control: ReturnType<typeof makeControl>,
  threadId: ThreadId,
  status: "running" | "completed",
) => {
  const current = control.threadProjection(threadId);
  assert.isDefined(current);
  return {
    ...current!,
    runs: current!.runs.map((run) => ({ ...run, status })),
  } as unknown as OrchestrationV2ThreadProjection;
};

const expectFailure = (exit: Exit.Exit<unknown, DispatchError>): DispatchError => {
  assert.isTrue(Exit.isFailure(exit));
  if (!Exit.isFailure(exit)) throw new Error("expected failure");
  const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  assert.isDefined(failure);
  return failure as DispatchError;
};

const acceptInput = (
  attempt: { readonly lease: { readonly dispatchId: DispatchAttemptId } },
  extra: {
    readonly commandId?: CommandId;
    readonly proofs?: ReadonlyArray<{
      readonly ref: string;
      readonly result: "pass" | "fail" | "skipped";
      readonly digest?: string;
    }>;
    readonly evidence?: ReadonlyArray<string>;
  } = {},
) => ({
  ...(extra.commandId === undefined ? {} : { commandId: extra.commandId }),
  roomId: ROOM,
  bindingId: BINDING,
  task: TASK,
  dispatchId: attempt.lease.dispatchId,
  epoch: 1,
  evidence: extra.evidence ?? ["tests"],
  proofs: extra.proofs ?? [{ ref: "tests", result: "pass" as const }],
});

describe("W3-04 accept fencing and HEAD stability", () => {
  it.effect("rejects an active run before reading HEAD", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, attempt } = yield* launchAndPlace();
      const threadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      const before = control.resolveCommitCalls.length;
      const error = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.accept(acceptInput(attempt, { commandId: CommandId.make("cmd-active") })),
          ),
        ),
      );
      assert.equal(error.code, "worker_not_at_rest");
      assert.equal(control.resolveCommitCalls.length, before);
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "review_pending");
    }).pipe(Effect.provide(layer));
  });

  it.effect("accepts when two HEAD reads agree and replays idempotently", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, sql, attempt } = yield* launchAndPlace();
      const threadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      const rest = projectionWithRuns(control, threadId, "completed");
      control.threadProjection = (id) => (id === threadId ? rest : undefined);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      const ready = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(ready.bindings[0]!.binding.version, 4);
      control.gitHeads.push(H1, H1);
      const commandId = CommandId.make("cmd-accept-equal");
      const accepted = yield* provideTestCaller(
        service.accept(acceptInput(attempt, { commandId })),
      );
      assert.equal(accepted.bindings[0]!.binding.tasks[0]!.phase, "accepted");
      assert.equal(accepted.bindings[0]!.binding.version, 5);
      const factsBefore = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM room_dispatch_facts
      `;
      const replayed = yield* provideTestCaller(
        service.accept(acceptInput(attempt, { commandId })),
      );
      assert.deepEqual(replayed, accepted);
      const factsAfter = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM room_dispatch_facts
      `;
      assert.equal(factsAfter[0]!.count, factsBefore[0]!.count);
    }).pipe(Effect.provide(layer));
  });

  it.effect("conflicts when HEAD changes between the two reads and rolls back", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, sql, attempt } = yield* launchAndPlace();
      const threadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      const rest = projectionWithRuns(control, threadId, "completed");
      control.threadProjection = (id) => (id === threadId ? rest : undefined);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      control.gitHeads.push(H1, H2);
      const commandId = CommandId.make("cmd-conflict");
      const error = expectFailure(
        yield* Effect.exit(provideTestCaller(service.accept(acceptInput(attempt, { commandId })))),
      );
      assert.equal(error.code, "conflict");
      assert.equal(error.details?.reason, "head_changed");
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "review_pending");
      assert.equal(shown.bindings[0]!.binding.version, 4);
      const receipts = yield* sql`
        SELECT 1 FROM room_command_receipts WHERE command_id = ${commandId}
      `;
      assert.equal(receipts.length, 0);
      const facts = yield* sql<{ readonly status: string }>`
        SELECT status FROM room_dispatch_facts ORDER BY sequence
      `;
      assert.deepEqual(
        facts.map((row) => row.status),
        ["succeeded"],
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("conflicts when an active run appears between the two reads and rolls back", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, sql, attempt } = yield* launchAndPlace();
      const threadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      const active = projectionWithRuns(control, threadId, "running");
      const rest = projectionWithRuns(control, threadId, "completed");
      control.threadProjection = (id) => (id === threadId ? rest : undefined);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      const reportCalls = control.resolveCommitCalls.length;
      control.onResolveCommit = (call) => {
        if (call === reportCalls + 1) {
          control.threadProjection = (id) => (id === threadId ? active : undefined);
        }
      };
      control.gitHeads.push(H1, H1);
      const commandId = CommandId.make("cmd-active-during");
      const error = expectFailure(
        yield* Effect.exit(provideTestCaller(service.accept(acceptInput(attempt, { commandId })))),
      );
      assert.equal(error.code, "conflict");
      assert.equal(error.details?.reason, "active_run");
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "review_pending");
      assert.equal(shown.bindings[0]!.binding.version, 4);
      const receipts = yield* sql`
        SELECT 1 FROM room_command_receipts WHERE command_id = ${commandId}
      `;
      assert.equal(receipts.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("report success path refuses HEAD change between reads without persisting", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, sql, attempt } = yield* launchAndPlace();
      const threadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      control.gitHeads.push(H1, H2);
      const error = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
          ),
        ),
      );
      assert.equal(error.code, "conflict");
      assert.equal(error.details?.reason, "head_changed");
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "running");
      assert.equal(shown.bindings[0]!.binding.version, 3);
      const facts = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM room_dispatch_facts
      `;
      assert.equal(facts[0]!.count, 0);
      const evidence = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM room_dispatch_evidence
      `;
      assert.equal(evidence[0]!.count, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects unknown rule refs and mismatched evidence digests", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, attempt } = yield* launchAndPlace();
      const threadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      const rest = projectionWithRuns(control, threadId, "completed");
      control.threadProjection = (id) => (id === threadId ? rest : undefined);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );

      control.gitHeads.push(H1);
      const unknown = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.accept(
              acceptInput(attempt, {
                commandId: CommandId.make("cmd-unknown-ref"),
                evidence: ["unknown"],
                proofs: [{ ref: "unknown", result: "pass" }],
              }),
            ),
          ),
        ),
      );
      assert.equal(unknown.code, "invalid_evidence");

      control.gitHeads.push(H1);
      const digest = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.accept(
              acceptInput(attempt, {
                commandId: CommandId.make("cmd-wrong-digest"),
                proofs: [{ ref: "tests", result: "pass", digest: H2 }],
              }),
            ),
          ),
        ),
      );
      assert.equal(digest.code, "invalid_evidence");

      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "review_pending");
      assert.equal(shown.bindings[0]!.binding.version, 4);
    }).pipe(Effect.provide(layer));
  });
});

describe("R2 closure accept, merge and unlock", () => {
  const nodeWith = (task: string, overrides: Partial<DispatchNodePlan> = {}): DispatchNodePlan => ({
    ...node,
    task: DispatchTaskId.make(task),
    ...overrides,
  });

  const bindAndPlace = (nodes: ReadonlyArray<ReturnType<typeof nodeWith>>) =>
    Effect.gen(function* () {
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [...nodes], expectedVersion: 0 }),
      );
      const first = nodes[0]!;
      const launched = yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: first.task,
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
      return { service, attempt, launched };
    });

  const reportSucceeded = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const service = yield* DispatchService.DispatchService;
      return yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
    });

  it.effect("unlocks a dependent pending task when its dependency is accepted", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const nodes = [
        nodeWith("A"),
        nodeWith("B", {
          dependencies: [DispatchTaskId.make("A")],
          rules: [{ key: "tests", kind: "artifact" as const, issuer: "workspace" }],
        }),
      ];
      const { service, attempt } = yield* bindAndPlace(nodes);
      const shownBefore = yield* provideTestCaller(
        service.show({ roomId: ROOM, bindingId: BINDING }),
      );
      assert.equal(shownBefore.bindings[0]!.binding.tasks[1]!.phase, "pending");
      const workerThreadId = dispatchThreadId(attempt.lease.dispatchId);
      control.gitHeads.push(H1, H1);
      yield* reportSucceeded(workerThreadId);
      const rest = projectionWithRuns(control, workerThreadId, "completed");
      control.threadProjection = (id) => (id === workerThreadId ? rest : undefined);
      control.gitHeads.push(H1, H1);
      const accepted = yield* provideTestCaller(
        service.accept({
          roomId: ROOM,
          bindingId: BINDING,
          task: DispatchTaskId.make("A"),
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          evidence: ["tests"],
          proofs: [{ ref: "tests", result: "pass" }],
        }),
      );
      assert.equal(accepted.bindings[0]!.binding.tasks[0]!.phase, "accepted");
      assert.equal(accepted.bindings[0]!.binding.tasks[1]!.phase, "ready");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects self-asserted check rule proofs without a matching wait", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const rules = [{ key: "tests", kind: "check" as const, issuer: "ci" }];
      const { service, attempt } = yield* bindAndPlace([nodeWith("A", { rules })]);
      const workerThreadId = dispatchThreadId(attempt.lease.dispatchId);
      control.gitHeads.push(H1, H1);
      yield* reportSucceeded(workerThreadId);
      const rest = projectionWithRuns(control, workerThreadId, "completed");
      control.threadProjection = (id) => (id === workerThreadId ? rest : undefined);
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.equal(shown.bindings[0]!.binding.tasks[0]!.phase, "review_pending");
      control.gitHeads.push(H1, H1);
      const error = expectFailure(
        yield* Effect.exit(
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
        ),
      );
      assert.equal(error.code, "invalid_evidence");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects merge when project, target ref, or ancestry cannot be verified", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const H2 = "b".repeat(40);
      const mergeNode = nodeWith("A", {
        merge: { projectId: PROJECT, targetRef: "main" },
      });
      const { service, attempt, launched } = yield* bindAndPlace([mergeNode]);
      const workerThreadId = dispatchThreadId(attempt.lease.dispatchId);
      control.gitHeads.push(H1, H1);
      yield* reportSucceeded(workerThreadId);
      const rest = projectionWithRuns(control, workerThreadId, "completed");
      control.threadProjection = (id) => (id === workerThreadId ? rest : undefined);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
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
      assert.equal(launched.bindings[0]!.binding.tasks[0]!.phase, "placing");
      const merge = (commandId: string) =>
        provideTestCaller(
          service.merge({
            commandId: CommandId.make(commandId),
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            dispatchId: attempt.lease.dispatchId,
            epoch: 1,
            evidence: "merge-ev",
          }),
        );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE projection_projects SET deleted_at = '2026-09-02T00:00:00.000Z' WHERE project_id = ${PROJECT}`;
      const missingProject = expectFailure(yield* Effect.exit(merge("merge-missing-project")));
      assert.equal(missingProject.code, "unverified_merge");
      yield* sql`UPDATE projection_projects SET deleted_at = NULL WHERE project_id = ${PROJECT}`;

      control.gitHeads.push(H1);
      const missingTarget = expectFailure(yield* Effect.exit(merge("merge-missing-target")));
      assert.equal(missingTarget.code, "unverified_merge");

      control.gitHeads.push(H1, H2);
      control.gitAncestry = () => false;
      const notAncestor = expectFailure(yield* Effect.exit(merge("merge-not-ancestor")));
      assert.equal(notAncestor.code, "unverified_merge");

      control.gitHeads.push(H1, H2);
      control.gitAncestry = (ancestor, descendant) => ancestor === H1 && descendant === H2;
      const merged = yield* merge("merge-ok");
      const current = merged.bindings[0]!.binding.tasks[0]!.current!;
      assert.equal(current.merge?.commit, H1);
      assert.equal(current.merge?.evidence, "merge-ev");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects queued-only worker runs as not at rest before reading HEAD", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, attempt } = yield* launchAndPlace();
      const threadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      const projection = control.threadProjection(threadId)!;
      control.threadProjection = (id) =>
        id === threadId
          ? ({
              ...projection,
              runs: projection.runs.map((run) => ({ ...run, status: "queued" })),
            } as never)
          : undefined;
      const before = control.resolveCommitCalls.length;
      const error = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.accept(acceptInput(attempt, { commandId: CommandId.make("cmd-queued") })),
          ),
        ),
      );
      assert.equal(error.code, "worker_not_at_rest");
      assert.equal(control.resolveCommitCalls.length, before);
    }).pipe(Effect.provide(layer));
  });
});

describe("R4 closure accept recheck and principal", () => {
  it.effect("rejects accept with exit-observed death evidence when the thread resumes", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, attempt } = yield* launchAndPlace();
      const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
      const threadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      const rest = projectionWithRuns(control, threadId, "completed");
      control.threadProjection = (id) => (id === threadId ? rest : undefined);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      yield* recovery.reconcileActiveAttempts;
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      assert.isTrue(shown.bindings[0]!.binding.tasks[0]!.current!.exited);
      const active = projectionWithRuns(control, threadId, "running");
      control.threadProjection = (id) => (id === threadId ? active : undefined);
      const before = control.resolveCommitCalls.length;
      const error = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.accept(acceptInput(attempt, { commandId: CommandId.make("cmd-death-resume") })),
          ),
        ),
      );
      assert.equal(error.code, "worker_not_at_rest");
      assert.equal(control.resolveCommitCalls.length, before);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rechecks an active run after HEAD with death evidence present", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, attempt } = yield* launchAndPlace();
      const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
      const threadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      const rest = projectionWithRuns(control, threadId, "completed");
      const active = projectionWithRuns(control, threadId, "running");
      control.threadProjection = (id) => (id === threadId ? rest : undefined);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      yield* recovery.reconcileActiveAttempts;
      const reportCalls = control.resolveCommitCalls.length;
      control.onResolveCommit = (call) => {
        if (call === reportCalls + 1) {
          control.threadProjection = (id) => (id === threadId ? active : undefined);
        }
      };
      control.gitHeads.push(H1, H1);
      const error = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.accept(acceptInput(attempt, { commandId: CommandId.make("cmd-death-active") })),
          ),
        ),
      );
      assert.equal(error.code, "conflict");
      assert.equal(error.details?.reason, "active_run");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects accept without an authenticated ws session principal", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, attempt } = yield* launchAndPlace();
      const threadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      const rest = projectionWithRuns(control, threadId, "completed");
      control.threadProjection = (id) => (id === threadId ? rest : undefined);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({ threadId, outcome: "succeeded", artifact: "output" }),
      );
      const error = expectFailure(
        yield* Effect.exit(
          service.accept(acceptInput(attempt, { commandId: CommandId.make("cmd-no-session") })),
        ),
      );
      assert.equal(error.code, "session_required");
    }).pipe(Effect.provide(layer));
  });
});
