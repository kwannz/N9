// 职责：I39 的属性与单元测试：轮换只在回合边界发生，触发条件正确，轮换前后待投队列逐项不变。
// 边界：只测纯决策与计数函数；待投队列逐项不变、真实用量与压缩信号由 RoomService 集成测试覆盖。
// 不变量：turnActive 时永不轮换；用量阈值取在自动压缩阈值之前；计数只在不上报用量时生效。
import { assert, describe, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";

import {
  emptySessionCounters,
  recordDelivery,
  recordRotation,
  rotationDecision,
  ROOM_ROTATION_FALLBACK_CONTEXT_TOKENS,
  ROOM_ROTATION_MAX_DELIVERY_BYTES,
  ROOM_ROTATION_MAX_WAKES,
  type RoomMemberSessionCounters,
  type RoomSessionUsage,
} from "./sessionRotation.ts";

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

  it.effect("property: missing usage ceilings still rotate via fallback or bounded counters", () =>
    Effect.sync(() => {
      const usageMode = fc.constantFrom(
        "none",
        "valid-auto",
        "valid-max",
        "missing-ceiling",
        "invalid-ceiling",
      );
      const reasons = new Set<string>();
      fc.assert(
        fc.property(
          usageMode,
          fc.integer({ max: 2_000_000 }),
          fc.integer({ min: 1, max: 1_000_000 }),
          fc.integer({ max: 200 }),
          fc.integer({ max: 1_000_000 }),
          fc.boolean(),
          fc.boolean(),
          (mode, usedTokens, ceiling, wakes, bytes, turnActive, compaction) => {
            let usage: RoomSessionUsage | null = null;
            let declaredCeiling: number | null = null;
            if (mode === "valid-auto") {
              usage = { usedTokens, autoCompactThreshold: ceiling };
              declaredCeiling = ceiling;
            } else if (mode === "valid-max") {
              usage = { usedTokens, maxTokens: ceiling };
              declaredCeiling = ceiling;
            } else if (mode === "missing-ceiling") {
              usage = { usedTokens };
            } else if (mode === "invalid-ceiling") {
              usage = { usedTokens, autoCompactThreshold: 0, maxTokens: -1 };
            }
            const decision = rotationDecision({
              turnActive,
              usage,
              observedCompaction: compaction,
              counters: {
                ...emptySessionCounters,
                wakesSinceRotation: wakes,
                deliveredBytesSinceRotation: bytes,
              },
            });
            reasons.add(decision.rotate ? decision.reason : turnActive ? "turnActive" : "none");
            if (turnActive) {
              assert.deepStrictEqual(decision, { rotate: false });
              return;
            }
            const effectiveCeiling = declaredCeiling ?? ROOM_ROTATION_FALLBACK_CONTEXT_TOKENS;
            const usageHit = usage !== null && usedTokens >= Math.floor(effectiveCeiling * 0.7);
            if (usageHit) {
              assert.deepStrictEqual(decision, { rotate: true, reason: "usage" });
            } else if (compaction) {
              assert.deepStrictEqual(decision, { rotate: true, reason: "compaction" });
            } else if (declaredCeiling === null && wakes >= ROOM_ROTATION_MAX_WAKES) {
              assert.deepStrictEqual(decision, { rotate: true, reason: "wake_count" });
            } else if (declaredCeiling === null && bytes >= ROOM_ROTATION_MAX_DELIVERY_BYTES) {
              assert.deepStrictEqual(decision, { rotate: true, reason: "delivery_bytes" });
            } else {
              assert.deepStrictEqual(decision, { rotate: false });
            }
          },
        ),
        { numRuns: 400, seed: 0x523c_1a2b },
      );
      for (const expected of [
        "turnActive",
        "none",
        "usage",
        "compaction",
        "wake_count",
        "delivery_bytes",
      ]) {
        assert.isTrue(
          reasons.has(expected),
          `missing branch ${expected}: ${[...reasons].join(",")}`,
        );
      }
    }),
  );

  it.effect("missing-ceiling usage reaches wake_count rotation within the bounded wake limit", () =>
    Effect.sync(() => {
      let counters = emptySessionCounters;
      let rotations = 0;
      for (let index = 0; index <= ROOM_ROTATION_MAX_WAKES; index += 1) {
        const decision = rotationDecision({
          turnActive: false,
          usage: { usedTokens: 1 },
          observedCompaction: false,
          counters,
        });
        if (decision.rotate) {
          assert.deepStrictEqual(decision, { rotate: true, reason: "wake_count" });
          rotations += 1;
          counters = recordRotation(
            counters,
            `2026-12-13T00:00:${String(index).padStart(2, "0")}.000Z`,
          );
        } else {
          counters = recordDelivery(counters, 1);
        }
      }
      assert.strictEqual(rotations, 1);
    }),
  );
});
