// 职责：I39 的属性与单元测试：轮换只在回合边界发生，触发条件正确，轮换前后待投队列逐项不变。
// 边界：只测纯决策与计数函数；真实 provider 用量与压缩信号由 RoomService 集成测试覆盖。
// 不变量：turnActive 时永不轮换；用量阈值取在自动压缩阈值之前；计数只在不上报用量时生效。
import { assert, describe, it } from "@effect/vitest";
import { BotId, MessageId, RoomMemberId } from "@t4tools/contracts";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { applyBotDelivery, emptyRoomRouteState, type RoomRouteMember } from "./roomRouter.ts";
import {
  applyRotationToRouteState,
  emptySessionCounters,
  recordDelivery,
  recordRotation,
  rotationDecision,
  ROOM_ROTATION_MAX_DELIVERY_BYTES,
  ROOM_ROTATION_MAX_WAKES,
  type RoomMemberSessionCounters,
} from "./sessionRotation.ts";

const bot = (id: string): RoomRouteMember => ({
  memberId: RoomMemberId.make(`bot:${id}`),
  botId: BotId.make(`bot-id:${id}`),
  name: id,
  threadId: `thread:${id}` as RoomRouteMember["threadId"],
  kind: "bot",
  runtimeMode: "full-access",
});

const InputShape = Schema.Struct({
  turnActive: Schema.Boolean,
  usedTokens: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(1_000_000),
  ),
  threshold: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(1_000_000),
  ),
  reportsUsage: Schema.Boolean,
  observedCompaction: Schema.Boolean,
  wakes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(200)),
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1_000_000)),
});
const Inputs = Arbitrary.schema(InputShape);

describe("session rotation", () => {
  it.effect("I39: never rotates mid-turn and picks the usage trigger before compaction", () =>
    Effect.gen(function* () {
      const shapes = yield* Arbitrary.sampleEffect(Inputs, { count: 60, seed: "rotation" });
      for (const shape of shapes) {
        const counters: RoomMemberSessionCounters = {
          ...emptySessionCounters,
          wakesSinceRotation: shape.wakes,
          deliveredBytesSinceRotation: shape.bytes,
        };
        const decision = rotationDecision({
          turnActive: shape.turnActive,
          usage: shape.reportsUsage
            ? { usedTokens: shape.usedTokens, autoCompactThreshold: shape.threshold }
            : null,
          observedCompaction: shape.observedCompaction,
          counters,
        });
        if (shape.turnActive) {
          assert.deepStrictEqual(decision, { rotate: false });
          continue;
        }
        const overUsage =
          shape.reportsUsage && shape.usedTokens >= Math.floor(shape.threshold * 0.7);
        if (overUsage) {
          assert.deepStrictEqual(decision, { rotate: true, reason: "usage" });
        } else if (shape.observedCompaction) {
          assert.deepStrictEqual(decision, { rotate: true, reason: "compaction" });
        } else if (!shape.reportsUsage && shape.wakes >= ROOM_ROTATION_MAX_WAKES) {
          assert.deepStrictEqual(decision, { rotate: true, reason: "wake_count" });
        } else if (!shape.reportsUsage && shape.bytes >= ROOM_ROTATION_MAX_DELIVERY_BYTES) {
          assert.deepStrictEqual(decision, { rotate: true, reason: "delivery_bytes" });
        } else {
          assert.deepStrictEqual(decision, { rotate: false });
        }
      }
    }),
  );

  it.effect("count thresholds decide only while usage is unreported", () =>
    Effect.sync(() => {
      const counters = { ...emptySessionCounters, wakesSinceRotation: ROOM_ROTATION_MAX_WAKES };
      assert.deepStrictEqual(
        rotationDecision({
          turnActive: false,
          usage: null,
          observedCompaction: false,
          counters,
        }),
        { rotate: true, reason: "wake_count" },
      );
      assert.deepStrictEqual(
        rotationDecision({
          turnActive: false,
          usage: { usedTokens: 1, maxTokens: 100_000, autoCompactThreshold: 50_000 },
          observedCompaction: false,
          counters,
        }),
        { rotate: false },
      );
    }),
  );

  it.effect("a rotation leaves the pending queue unchanged", () =>
    Effect.sync(() => {
      const red = bot("red");
      const blue = bot("blue");
      const withPending = applyBotDelivery(emptyRoomRouteState("room:rotate", 10), {
        tool: "tell",
        sourceKey: "tell:1",
        sourceMessageId: MessageId.make("source:1"),
        target: blue,
        author: { kind: "bot", botId: red.botId!, name: red.name },
        authorMemberId: red.memberId,
        authorRuntimeMode: "full-access",
        text: "pending",
        envelopeText: "pending",
        createdAt: "2026-12-13T00:00:00.000Z",
        epoch: 0,
      }).state;
      assert.lengthOf(withPending.pending, 1);
      const rotated = applyRotationToRouteState(withPending);
      assert.deepStrictEqual(rotated.pending, withPending.pending);
      assert.strictEqual(rotated, withPending);
    }),
  );

  it.effect("recording a delivery increments both counters; rotation resets them", () =>
    Effect.sync(() => {
      const afterDelivery = recordDelivery(emptySessionCounters, 1_024);
      assert.strictEqual(afterDelivery.wakesSinceRotation, 1);
      assert.strictEqual(afterDelivery.deliveredBytesSinceRotation, 1_024);
      const afterRotation = recordRotation(afterDelivery, "2026-12-13T00:00:01.000Z");
      assert.deepStrictEqual(afterRotation, {
        wakesSinceRotation: 0,
        deliveredBytesSinceRotation: 0,
        rotationCount: 1,
        lastRotationAt: "2026-12-13T00:00:01.000Z",
      });
    }),
  );
});
