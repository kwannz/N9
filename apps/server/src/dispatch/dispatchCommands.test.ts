// 职责：dispatch 命令面端到端回归（bind/launch/place/report/accept/close、重放、版本冲突）。
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DispatchBindingId,
  DispatchTaskId,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  RoomId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as DispatchEffects from "./DispatchEffects.ts";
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

const node = {
  task: TASK,
  parent: null,
  dependencies: [],
  inputs: [],
  rules: [{ key: "tests", kind: "check" as const, issuer: "ci" }],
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
