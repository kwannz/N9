// 职责：r2-seams 回归：历史 receipt 自带 routeGeneration，跨代可读，新 launch 捕获当前 generation，精确过滤按存储列。
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DispatchBindingId,
  DispatchTaskId,
  RoomId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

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
const H1 = "a".repeat(40);

const nodeFor = (task: string) => ({
  task: DispatchTaskId.make(task),
  parent: null,
  dependencies: [],
  inputs: [],
  rules: [{ key: "tests", kind: "artifact" as const, issuer: "workspace" }],
  reviewer: "owner" as const,
  merge: null,
});

const drain = (
  outbox: EffectOutbox.EffectOutboxV2Shape,
  effects: DispatchEffects.DispatchEffectsShape,
) =>
  Effect.gen(function* () {
    for (;;) {
      const claimed = yield* outbox.claimNext({ workerId: "test-worker" });
      if (Option.isNone(claimed)) return;
      const effect = claimed.value;
      if (effect.request.type === "dispatch.publish") {
        yield* effects.publish(effect.request, { willRetry: true, effectId: effect.id });
      }
      yield* outbox.succeed({ effectId: effect.id, workerId: "test-worker" });
    }
  });

const publishFlow = (
  service: DispatchService.DispatchService["Service"],
  effects: DispatchEffects.DispatchEffectsShape,
  outbox: EffectOutbox.EffectOutboxV2Shape,
  control: ReturnType<typeof makeControl>,
  bindingId: DispatchBindingId,
  task: string,
  dispatchId: string,
) =>
  Effect.gen(function* () {
    const taskId = DispatchTaskId.make(task);
    yield* provideTestCaller(
      service.bind({
        roomId: ROOM,
        bindingId,
        nodes: [nodeFor(task)],
        expectedVersion: 0,
      }),
    );
    const launched = yield* provideTestCaller(
      service.launch({
        roomId: ROOM,
        bindingId,
        task: taskId,
        mode: "initial",
        previous: null,
        expectedVersion: 1,
        projectId: PROJECT,
        baseRef: "main",
        dispatchId: dispatchId as never,
      }),
    );
    const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
    const place = yield* outbox.claimNext({ workerId: "test-worker" });
    assert.isTrue(Option.isSome(place));
    if (Option.isSome(place) && place.value.request.type === "dispatch.place") {
      yield* effects.place(place.value.request, { willRetry: true, effectId: place.value.id });
      yield* outbox.succeed({ effectId: place.value.id, workerId: "test-worker" });
    }
    const workerThreadId = ThreadId.make(dispatchThreadId(attempt.lease.dispatchId));
    const projection = control.threadProjection(workerThreadId) as OrchestrationV2ThreadProjection;
    const rest = {
      ...projection,
      runs: projection.runs.map((run) => ({ ...run, status: "completed" as const })),
    } as unknown as OrchestrationV2ThreadProjection;
    control.threadProjection = (id) => (id === workerThreadId ? rest : undefined);
    control.gitHeads.push(H1, H1);
    yield* provideTestCaller(
      service.workerReport({ threadId: workerThreadId, outcome: "succeeded", artifact: "out" }),
    );
    yield* drain(outbox, effects);
    const afterReport = yield* provideTestCaller(
      service.receipts({ roomId: ROOM, routeGeneration: launched.bindings[0]!.routeGeneration }),
    );
    assert.isTrue(afterReport.receipts.length >= 1);
    control.gitHeads.push(H1, H1);
    const accepted = yield* provideTestCaller(
      service.accept({
        commandId: CommandId.make(`cmd-accept-${bindingId}`),
        roomId: ROOM,
        bindingId,
        task: taskId,
        dispatchId: attempt.lease.dispatchId,
        epoch: 1,
        evidence: ["tests"],
        proofs: [{ ref: "tests", result: "pass" }],
      }),
    );
    yield* drain(outbox, effects);
    return { launched, accepted, attempt };
  });

describe("dispatch route generation history", () => {
  it.effect(
    "keeps gen1 receipts readable after gen2 and isolates exact filters by stored column",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({ routeGeneration: 1 });
        const service = yield* DispatchService.DispatchService;
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;

        const gen1Binding = DispatchBindingId.make("b1");
        const first = yield* publishFlow(
          service,
          effects,
          outbox,
          control,
          gen1Binding,
          "A",
          "att-gen1",
        );
        assert.equal(first.attempt.lease.route?.routeGeneration, 1);
        assert.equal(first.launched.bindings[0]!.routeGeneration, 1);

        // Structural generation bump on the room; historical receipts are not filtered by current gen.
        yield* sql`UPDATE rooms SET route_generation = 2, metadata_version = metadata_version + 1 WHERE room_id = ${ROOM}`;

        const gen2Binding = DispatchBindingId.make("b2");
        const second = yield* publishFlow(
          service,
          effects,
          outbox,
          control,
          gen2Binding,
          "B",
          "att-gen2",
        );
        assert.equal(second.attempt.lease.route?.routeGeneration, 2);
        assert.equal(second.launched.bindings[0]!.routeGeneration, 2);

        const all = yield* provideTestCaller(service.receipts({ roomId: ROOM }));
        const gens = new Set(all.receipts.map((entry) => entry.routeGeneration));
        assert.isTrue(gens.has(1));
        assert.isTrue(gens.has(2));
        const genOneRows = all.receipts.filter((entry) => entry.routeGeneration === 1);
        const genTwoRows = all.receipts.filter((entry) => entry.routeGeneration === 2);
        assert.isTrue(genOneRows.length > 0);
        assert.isTrue(genTwoRows.length > 0);
        assert.isTrue(genOneRows.every((entry) => entry.bindingId === gen1Binding));
        assert.isTrue(genTwoRows.every((entry) => entry.bindingId === gen2Binding));
        assert.isTrue(genOneRows.some((entry) => entry.status === "accepted"));
        assert.isTrue(genTwoRows.some((entry) => entry.status === "accepted"));
        assert.isTrue(genOneRows.every((entry) => entry.status !== "succeeded"));
        assert.isTrue(genTwoRows.every((entry) => entry.status !== "succeeded"));
        const hiddenGen1 = yield* sql<{ readonly status: string; readonly visible: number }>`
          SELECT status, visible FROM room_dispatch_receipts
          WHERE room_id = ${ROOM} AND route_generation = 1 AND target = 'timeline'
          ORDER BY sequence
        `;
        assert.deepEqual(
          hiddenGen1.map((row) => [row.status, row.visible]),
          [
            ["succeeded", 0],
            ["accepted", 1],
          ],
        );

        const onlyGen1 = yield* provideTestCaller(
          service.receipts({ roomId: ROOM, routeGeneration: 1 }),
        );
        assert.isTrue(onlyGen1.receipts.length > 0);
        assert.isTrue(onlyGen1.receipts.every((entry) => entry.routeGeneration === 1));
        const onlyGen2 = yield* provideTestCaller(
          service.receipts({ roomId: ROOM, routeGeneration: 2 }),
        );
        assert.isTrue(onlyGen2.receipts.length > 0);
        assert.isTrue(onlyGen2.receipts.every((entry) => entry.routeGeneration === 2));
        const none = yield* provideTestCaller(
          service.receipts({ roomId: ROOM, routeGeneration: 3 }),
        );
        assert.equal(none.receipts.length, 0);

        const storedGenerations = yield* sql<{ readonly route_generation: number }>`
        SELECT DISTINCT route_generation FROM room_dispatch_receipts ORDER BY route_generation
      `;
        assert.deepEqual(
          storedGenerations.map((row) => row.route_generation),
          [1, 2],
        );
      }).pipe(Effect.provide(layer));
    },
  );
});
