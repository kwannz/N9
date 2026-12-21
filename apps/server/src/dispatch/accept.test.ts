// 职责：W3-04 阻塞测试：accept/report 先 fence 后读 HEAD，同锁二次读 HEAD 相等才提交，冲突回滚。
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DispatchAttemptId,
  DispatchBindingId,
  DispatchError,
  DispatchTaskId,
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
import * as DispatchService from "./DispatchService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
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
  rules: [{ key: "tests", kind: "check" as const, issuer: "ci" }],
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
