// 职责：W3-03 阻塞测试：verified denial tombstone 推进 cursor，forged 不推进，旧 visible 压制，重复幂等。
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
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as DispatchEffects from "./DispatchEffects.ts";
import * as DispatchService from "./DispatchService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Store from "./DispatchStore.ts";
import {
  makeControl,
  makeDispatchTestLayer,
  provideTestCaller,
  seedDispatchRoom,
  TEST_NOW,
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

const drain = (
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
        yield* effects.publish(effect.request, {
          willRetry: true,
          effectId: effect.id,
        });
        published += 1;
      }
      yield* outbox.succeed({ effectId: effect.id, workerId: "test-worker" });
    }
  });

const startRunning = () =>
  Effect.gen(function* () {
    const service = yield* DispatchService.DispatchService;
    const effects = yield* DispatchEffects.DispatchEffects;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;

    yield* provideTestCaller(
      service.bind({
        commandId: CommandId.make("cmd-bind"),
        roomId: ROOM,
        bindingId: BINDING,
        nodes: [node],
        expectedVersion: 0,
      }),
    );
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
    const attempt = launched.bindings[0]!.binding.tasks[0]!.current!;
    const claimedPlace = yield* outbox.claimNext({ workerId: "test-worker" });
    assert.isTrue(Option.isSome(claimedPlace));
    if (Option.isSome(claimedPlace) && claimedPlace.value.request.type === "dispatch.place") {
      yield* effects.place(claimedPlace.value.request, {
        willRetry: true,
        effectId: claimedPlace.value.id,
      });
      yield* outbox.succeed({ effectId: claimedPlace.value.id, workerId: "test-worker" });
    }
    return { service, effects, outbox, sql, attempt };
  });

const setThreadRest = (control: ReturnType<typeof makeControl>, threadId: ThreadId) => {
  const projection = control.threadProjection(threadId) as OrchestrationV2ThreadProjection;
  const done = {
    ...projection,
    runs: projection.runs.map((run) => ({ ...run, status: "completed" as const })),
  } as unknown as OrchestrationV2ThreadProjection;
  control.threadProjection = (id) => (id === threadId ? done : control.threadProjection(id));
};

void setThreadRest;
void Store;
void makeControl;
void makeDispatchTestLayer;
void provideTestCaller;
void seedDispatchRoom;
void H2;
void TEST_NOW;

describe("W3-03 dispatch publish", () => {
  it.effect("verified denial writes a hidden tombstone and advances the cursor", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, effects, outbox, sql, attempt } = yield* startRunning();
      const workerThreadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);

      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({
          threadId: workerThreadId,
          outcome: "succeeded",
          artifact: "output",
        }),
      );
      yield* sql`UPDATE rooms SET archived_at = '2026-09-02T00:00:00.000Z' WHERE room_id = ${ROOM}`;
      const published = yield* drain(outbox, effects);
      assert.equal(published, 2);
      const rows = yield* sql<{
        readonly target: string;
        readonly sequence: number;
        readonly status: string;
        readonly visible: number;
        readonly denial_code: string | null;
      }>`
        SELECT target, sequence, status, visible, denial_code
        FROM room_dispatch_receipts WHERE room_id = ${ROOM}
        ORDER BY target ASC, sequence ASC
      `;
      assert.deepEqual(
        rows.map((row) => [row.target, row.sequence, row.status, row.visible, row.denial_code]),
        [
          ["hub", 1, "tombstone", 0, "storage_denied"],
          ["timeline", 1, "tombstone", 0, "route_unavailable"],
        ],
      );
      const beforeAccept = yield* provideTestCaller(service.receipts({ roomId: ROOM }));
      assert.equal(beforeAccept.receipts.length, 0);

      yield* sql`UPDATE rooms SET archived_at = NULL WHERE room_id = ${ROOM}`;
      setThreadRest(control, workerThreadId);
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
      const published2 = yield* drain(outbox, effects);
      assert.equal(published2, 2);
      const receipts2 = yield* provideTestCaller(service.receipts({ roomId: ROOM }));
      assert.equal(receipts2.receipts.length, 2);
      assert.isTrue(
        receipts2.receipts.every(
          (entry) =>
            entry.visible &&
            entry.status === "accepted" &&
            entry.sequence === 2 &&
            entry.routeGeneration === 1,
        ),
      );
    }).pipe(Effect.provide(layer));
  });
});

describe("W3-03 dispatch publish errors and gaps", () => {
  it.effect(
    "forged records do not write tombstones or cursors and do not block later facts",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const { service, effects, outbox, sql, attempt } = yield* startRunning();
        const workerThreadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);

        const forgedRecord = {
          source: "forged-src",
          event: "forged-e1",
          sequence: 1,
          root: { roomId: ROOM, bindingId: BINDING },
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          route: attempt.lease.route,
          kind: "execution" as const,
          status: "failed" as const,
        };
        yield* sql`
        INSERT INTO room_dispatch_facts (
          source, sequence, binding_id, room_id, route_generation, dispatch_id, task_id,
          event, kind, status, record_json, created_at
        ) VALUES (
          'forged-src', 1, ${BINDING}, ${ROOM}, 1, ${attempt.lease.dispatchId}, ${TASK},
          'forged-e1', 'execution', 'succeeded', ${JSON.stringify(forgedRecord)}, ${TEST_NOW}
        )
      `;
        yield* effects.publish(
          { type: "dispatch.publish", factEvent: "forged-e1", target: "timeline" },
          { willRetry: true, effectId: "forged" },
        );
        const forgedReceipts =
          yield* sql`SELECT 1 FROM room_dispatch_receipts WHERE source = 'forged-src'`;
        assert.equal(forgedReceipts.length, 0);
        const forgedCursors =
          yield* sql`SELECT 1 FROM room_dispatch_stream_cursors WHERE source = 'forged-src'`;
        assert.equal(forgedCursors.length, 0);

        control.gitHeads.push(H1, H1);
        yield* provideTestCaller(
          service.workerReport({
            threadId: workerThreadId,
            outcome: "succeeded",
            artifact: "output",
          }),
        );
        const published = yield* drain(outbox, effects);
        assert.equal(published, 2);
        const receipts = yield* provideTestCaller(service.receipts({ roomId: ROOM }));
        assert.equal(receipts.receipts.length, 2);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "forged high-sequence tombstone-class facts write nothing and do not poison the cursor",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const { service, effects, sql, attempt } = yield* startRunning();
        const workerThreadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
        control.gitHeads.push(H1, H1);
        yield* provideTestCaller(
          service.workerReport({
            threadId: workerThreadId,
            outcome: "succeeded",
            artifact: "output",
          }),
        );
        const facts = yield* sql<{
          readonly source: string;
          readonly event: string;
          readonly record_json: string;
        }>`
        SELECT source, event, record_json FROM room_dispatch_facts ORDER BY sequence
      `;
        const actual = facts.find((row) => row.event.startsWith("dispatch:fact:"))!;
        const forged = JSON.parse(actual.record_json) as Record<string, unknown>;
        forged.event = "forged-accepted-2";
        forged.sequence = 2;
        forged.status = "accepted";
        forged.kind = "execution";
        yield* sql`
        INSERT INTO room_dispatch_facts (
          source, sequence, binding_id, room_id, route_generation, dispatch_id, task_id,
          event, kind, status, record_json, created_at
        ) VALUES (${actual.source}, 2, ${BINDING}, ${ROOM}, 1, ${attempt.lease.dispatchId}, ${TASK},
          'forged-accepted-2', 'execution', 'accepted', ${JSON.stringify(forged)}, ${TEST_NOW})
      `;
        yield* effects.publish(
          { type: "dispatch.publish", factEvent: "forged-accepted-2", target: "timeline" },
          { willRetry: false, effectId: "probe-forged-accepted" },
        );
        const receiptsAfterForged = yield* sql`
        SELECT 1 FROM room_dispatch_receipts WHERE room_id = ${ROOM} AND target = 'timeline'
      `;
        const cursorsAfterForged = yield* sql`
        SELECT 1 FROM room_dispatch_stream_cursors
        WHERE room_id = ${ROOM} AND target = 'timeline'
      `;
        assert.equal(receiptsAfterForged.length, 0);
        assert.equal(cursorsAfterForged.length, 0);
        yield* effects.publish(
          { type: "dispatch.publish", factEvent: actual.event, target: "timeline" },
          { willRetry: false, effectId: "probe-real-seq1" },
        );
        const real = yield* sql<{ readonly sequence: number; readonly status: string }>`
        SELECT sequence, status FROM room_dispatch_receipts
        WHERE room_id = ${ROOM} AND target = 'timeline'
      `;
        assert.deepEqual(
          real.map((row) => [row.sequence, row.status]),
          [[1, "succeeded"]],
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("bounded retry writes gap tombstones and keeps old visible rows suppressed", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, effects, outbox, sql, attempt } = yield* startRunning();
      const workerThreadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);

      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({
          threadId: workerThreadId,
          outcome: "succeeded",
          artifact: "output",
        }),
      );
      const factRows = yield* sql<{
        readonly event: string;
        readonly source: string;
        readonly record_json: string;
      }>`
        SELECT event, source, record_json FROM room_dispatch_facts LIMIT 1
      `;
      const factRow = factRows[0]!;
      const parsed = JSON.parse(factRow.record_json) as { sequence: number };
      parsed.sequence = 2;
      yield* sql`
        UPDATE room_dispatch_facts
        SET sequence = 2, record_json = ${JSON.stringify(parsed)}
        WHERE event = ${factRow.event}
      `;
      for (let index = 0; index < 2; index += 1) {
        const claimed = yield* outbox.claimNext({ workerId: "test-worker" });
        assert.isTrue(Option.isSome(claimed));
        if (Option.isNone(claimed)) return;
        const request = claimed.value.request;
        assert.equal(request.type, "dispatch.publish");
        if (request.type !== "dispatch.publish") return;
        const failed = yield* Effect.exit(
          effects.publish(request, { willRetry: true, effectId: claimed.value.id }),
        );
        assert.isTrue(Exit.isFailure(failed));
        yield* effects.publish(request, { willRetry: false, effectId: claimed.value.id });
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "test-worker" });
      }
      const rows = yield* sql<{
        readonly target: string;
        readonly sequence: number;
        readonly status: string;
        readonly visible: number;
      }>`
        SELECT target, sequence, status, visible
        FROM room_dispatch_receipts WHERE room_id = ${ROOM}
        ORDER BY target ASC, sequence ASC
      `;
      assert.deepEqual(
        rows.map((row) => [row.target, row.sequence, row.status, row.visible]),
        [
          ["hub", 1, "tombstone", 0],
          ["hub", 2, "succeeded", 1],
          ["timeline", 1, "tombstone", 0],
          ["timeline", 2, "succeeded", 1],
        ],
      );
      setThreadRest(control, workerThreadId);
      control.gitHeads.push(H1, H1);
      const accepted2 = yield* provideTestCaller(
        service.accept({
          commandId: CommandId.make("cmd-accept-2"),
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          evidence: ["tests"],
          proofs: [{ ref: "tests", result: "pass" }],
        }),
      );
      assert.equal(accepted2.bindings[0]!.binding.tasks[0]!.phase, "accepted");
      const published3 = yield* drain(outbox, effects);
      assert.equal(published3, 2);
      const rowsFinal = yield* sql<{
        readonly target: string;
        readonly sequence: number;
        readonly status: string;
        readonly visible: number;
      }>`
        SELECT target, sequence, status, visible
        FROM room_dispatch_receipts WHERE room_id = ${ROOM}
        ORDER BY target ASC, sequence ASC
      `;
      assert.deepEqual(
        rowsFinal.map((row) => [row.target, row.sequence, row.status, row.visible]),
        [
          ["hub", 1, "tombstone", 0],
          ["hub", 2, "succeeded", 0],
          ["hub", 3, "accepted", 1],
          ["timeline", 1, "tombstone", 0],
          ["timeline", 2, "succeeded", 0],
          ["timeline", 3, "accepted", 1],
        ],
      );
      const acceptedFact = yield* sql<{ readonly event: string }>`
        SELECT event FROM room_dispatch_facts WHERE sequence = 3 LIMIT 1
      `;
      yield* effects.publish(
        { type: "dispatch.publish", factEvent: acceptedFact[0]!.event, target: "timeline" },
        { willRetry: true, effectId: "dup" },
      );
      const rowsAfterDup = yield* sql`SELECT 1 FROM room_dispatch_receipts WHERE room_id = ${ROOM}`;
      assert.equal(rowsAfterDup.length, 6);
      const cas = yield* Store.advanceCursorCAS(sql, {
        source: factRow.source,
        target: "timeline",
        destination: `room:${ROOM}`,
        roomId: ROOM,
        routeGeneration: 1,
        oldNext: 1,
        newNext: 9,
        nowIso: TEST_NOW,
      });
      assert.equal(cas.length, 0);
    }).pipe(Effect.provide(layer));
  });
});

describe("R2 closure publish cursor and gap safety", () => {
  it.effect("keeps projecting after pruned tombstones without wedging the cursor", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, effects, outbox, sql, attempt } = yield* startRunning();
      const workerThreadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({
          threadId: workerThreadId,
          outcome: "succeeded",
          artifact: "output",
        }),
      );
      yield* sql`UPDATE rooms SET archived_at = '2026-09-02T00:00:00.000Z' WHERE room_id = ${ROOM}`;
      yield* drain(outbox, effects);
      const denied = yield* sql<{ readonly status: string; readonly sequence: number }>`
        SELECT status, sequence FROM room_dispatch_receipts WHERE room_id = ${ROOM}
      `;
      assert.deepEqual(
        denied.map((row) => [row.status, row.sequence]),
        [
          ["tombstone", 1],
          ["tombstone", 1],
        ],
      );
      yield* sql`DELETE FROM room_dispatch_receipts WHERE room_id = ${ROOM} AND status = 'tombstone'`;
      yield* sql`UPDATE rooms SET archived_at = NULL WHERE room_id = ${ROOM}`;
      setThreadRest(control, workerThreadId);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.accept({
          commandId: CommandId.make("cmd-accept-after-prune"),
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          dispatchId: attempt.lease.dispatchId,
          epoch: 1,
          evidence: ["tests"],
          proofs: [{ ref: "tests", result: "pass" }],
        }),
      );
      const published = yield* drain(outbox, effects);
      assert.equal(published, 2);
      const rows = yield* sql<{
        readonly target: string;
        readonly sequence: number;
        readonly status: string;
        readonly visible: number;
      }>`
        SELECT target, sequence, status, visible FROM room_dispatch_receipts
        WHERE room_id = ${ROOM} ORDER BY target
      `;
      assert.deepEqual(
        rows.map((row) => [row.target, row.sequence, row.status, row.visible]),
        [
          ["hub", 2, "accepted", 1],
          ["timeline", 2, "accepted", 1],
        ],
      );
      const cursors = yield* sql<{ readonly next_sequence: number }>`
        SELECT next_sequence FROM room_dispatch_stream_cursors WHERE room_id = ${ROOM}
      `;
      assert.isTrue(cursors.every((row) => row.next_sequence === 3));
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not write gap tombstones when the high-sequence fact fails verification", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, effects, sql, attempt } = yield* startRunning();
      const workerThreadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({
          threadId: workerThreadId,
          outcome: "succeeded",
          artifact: "output",
        }),
      );
      const factRows = yield* sql<{
        readonly source: string;
        readonly event: string;
        readonly record_json: string;
      }>`SELECT source, event, record_json FROM room_dispatch_facts ORDER BY sequence`;
      const actual = factRows[0]!;
      const forged = JSON.parse(actual.record_json) as Record<string, unknown>;
      forged.event = "forged-e2";
      forged.sequence = 2;
      forged.kind = "acceptance";
      yield* sql`
        INSERT INTO room_dispatch_facts (
          source, sequence, binding_id, room_id, route_generation, dispatch_id, task_id,
          event, kind, status, record_json, created_at
        ) VALUES (
          ${actual.source}, 2, ${BINDING}, ${ROOM}, 1, ${attempt.lease.dispatchId}, ${TASK},
          'forged-e2', 'execution', 'succeeded', ${JSON.stringify(forged)}, ${TEST_NOW}
        )
      `;
      yield* effects.publish(
        { type: "dispatch.publish", factEvent: "forged-e2", target: "timeline" },
        { willRetry: false, effectId: "forged-gap" },
      );
      const forgedReceipts = yield* sql`
        SELECT 1 FROM room_dispatch_receipts WHERE room_id = ${ROOM} ORDER BY sequence
      `;
      assert.equal(forgedReceipts.length, 0);
      const cursor = yield* sql<{ readonly next_sequence: number }>`
        SELECT next_sequence FROM room_dispatch_stream_cursors
        WHERE room_id = ${ROOM} AND target = 'timeline'
      `;
      assert.equal(cursor.length, 0);
      yield* effects.publish(
        { type: "dispatch.publish", factEvent: actual.event, target: "timeline" },
        { willRetry: true, effectId: "real-seq-1" },
      );
      const real = yield* sql<{ readonly sequence: number; readonly status: string }>`
        SELECT sequence, status FROM room_dispatch_receipts
        WHERE room_id = ${ROOM} AND target = 'timeline'
      `;
      assert.deepEqual(
        real.map((row) => [row.sequence, row.status]),
        [[1, "succeeded"]],
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes a route_unavailable tombstone when the room is paused before publish", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const { service, effects, outbox, sql, attempt } = yield* startRunning();
      const workerThreadId = ThreadId.make(`dispatch-thread:${attempt.lease.dispatchId}`);
      control.gitHeads.push(H1, H1);
      yield* provideTestCaller(
        service.workerReport({
          threadId: workerThreadId,
          outcome: "succeeded",
          artifact: "output",
        }),
      );
      yield* sql`UPDATE rooms SET paused = 1 WHERE room_id = ${ROOM}`;
      yield* drain(outbox, effects);
      const timeline = yield* sql<{
        readonly status: string;
        readonly visible: number;
        readonly denial_code: string | null;
      }>`
        SELECT status, visible, denial_code FROM room_dispatch_receipts
        WHERE room_id = ${ROOM} AND target = 'timeline'
      `;
      assert.deepEqual(timeline, [
        { status: "tombstone", visible: 0, denial_code: "route_unavailable" },
      ]);
    }).pipe(Effect.provide(layer));
  });
});
