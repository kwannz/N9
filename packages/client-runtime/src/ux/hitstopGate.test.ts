// 职责：验证槽位切换防穿透冷却与确认微顿内核的边界、钳位与非单调时钟保护。
// 边界：使用注入时间戳的纯状态机，不依赖浏览器定时器或真实时钟。
// 不变量：非 allow 决策剩余时间大于零且到期即放行；时钟回退按高水位处理。
import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";

import {
  createHitstopGate,
  HITSTOP_COOLDOWN_DEFAULT_MS,
  HITSTOP_COOLDOWN_MAX_MS,
  HITSTOP_COOLDOWN_MIN_MS,
  HITSTOP_CONFIRM_HOLD_DEFAULT_MS,
  HITSTOP_CONFIRM_HOLD_MAX_MS,
  HITSTOP_CONFIRM_HOLD_MIN_MS,
  type HitstopGateDecision,
} from "./hitstopGate.ts";

describe("hitstopGate", () => {
  it("uses bounded defaults and clamps configured windows", () => {
    const defaults = createHitstopGate();
    expect(defaults.options.cooldownMs).toBe(HITSTOP_COOLDOWN_DEFAULT_MS);
    expect(defaults.options.confirmHoldMs).toBe(HITSTOP_CONFIRM_HOLD_DEFAULT_MS);
    expect(defaults.options.cooldownMs).toBeGreaterThanOrEqual(HITSTOP_COOLDOWN_MIN_MS);
    expect(defaults.options.cooldownMs).toBeLessThanOrEqual(HITSTOP_COOLDOWN_MAX_MS);
    expect(defaults.options.confirmHoldMs).toBeGreaterThanOrEqual(HITSTOP_CONFIRM_HOLD_MIN_MS);
    expect(defaults.options.confirmHoldMs).toBeLessThanOrEqual(HITSTOP_CONFIRM_HOLD_MAX_MS);
    expect(createHitstopGate({ cooldownMs: 1, confirmHoldMs: 1 }).options).toEqual({
      cooldownMs: HITSTOP_COOLDOWN_MIN_MS,
      confirmHoldMs: HITSTOP_CONFIRM_HOLD_MIN_MS,
    });
    expect(createHitstopGate({ cooldownMs: 10_000, confirmHoldMs: 10_000 }).options).toEqual({
      cooldownMs: HITSTOP_COOLDOWN_MAX_MS,
      confirmHoldMs: HITSTOP_CONFIRM_HOLD_MAX_MS,
    });
    expect(createHitstopGate({ cooldownMs: Number.NaN, confirmHoldMs: Infinity }).options).toEqual(
      defaults.options,
    );
  });

  it("holds a slot switch for the cooldown and releases exactly at expiry", () => {
    const gate = createHitstopGate({ cooldownMs: 400, confirmHoldMs: 100 });
    gate.noteSlotChange(1_000);
    expect(gate.evaluate(1_000)).toEqual({ code: "cooldown", remainingMs: 400 });
    expect(gate.evaluate(1_399)).toEqual({ code: "cooldown", remainingMs: 1 });
    expect(gate.evaluate(1_400)).toEqual({ code: "allow", remainingMs: 0 });
  });

  it("holds confirmation for the micro window and prefers the longer active window", () => {
    const gate = createHitstopGate({ cooldownMs: 400, confirmHoldMs: 100 });
    gate.noteConfirm(2_000);
    expect(gate.evaluate(2_000)).toEqual({ code: "confirm_hold", remainingMs: 100 });
    expect(gate.evaluate(2_099)).toEqual({ code: "confirm_hold", remainingMs: 1 });
    expect(gate.evaluate(2_100)).toEqual({ code: "allow", remainingMs: 0 });

    gate.noteSlotChange(3_000);
    gate.noteConfirm(3_050);
    expect(gate.evaluate(3_050)).toEqual({ code: "cooldown", remainingMs: 350 });
    gate.noteSlotChange(3_200);
    gate.noteConfirm(3_500);
    expect(gate.evaluate(3_500)).toEqual({ code: "confirm_hold", remainingMs: 100 });
  });

  it("treats backwards clock reads as the high-water mark", () => {
    const gate = createHitstopGate({ cooldownMs: 400, confirmHoldMs: 100 });
    gate.noteSlotChange(5_000);
    expect(gate.evaluate(4_000)).toEqual({ code: "cooldown", remainingMs: 400 });
    expect(gate.evaluate(5_400)).toEqual({ code: "allow", remainingMs: 0 });
    expect(gate.evaluate(4_999)).toEqual({ code: "allow", remainingMs: 0 });
    gate.reset();
    gate.noteSlotChange(4_000);
    expect(gate.evaluate(3_000)).toEqual({ code: "cooldown", remainingMs: 400 });
  });

  it("∀ options and event sequences: decisions are structured, bounded, and release at expiry", () => {
    const decisionCode = (decision: HitstopGateDecision) => decision.code;
    const eventArb = fc.oneof(
      fc.record({
        kind: fc.constant("slot" as const),
        nowMs: fc.integer({ min: 0, max: 100_000 }),
      }),
      fc.record({
        kind: fc.constant("confirm" as const),
        nowMs: fc.integer({ min: 0, max: 100_000 }),
      }),
      fc.record({
        kind: fc.constant("eval" as const),
        nowMs: fc.integer({ min: 0, max: 100_000 }),
      }),
    );
    fc.assert(
      fc.property(
        fc.integer({ min: -1000, max: 2000 }),
        fc.integer({ min: -1000, max: 2000 }),
        fc.array(eventArb, { maxLength: 30 }),
        (cooldownMs, confirmHoldMs, events) => {
          const gate = createHitstopGate({ cooldownMs, confirmHoldMs });
          expect(gate.options.cooldownMs).toBeGreaterThanOrEqual(HITSTOP_COOLDOWN_MIN_MS);
          expect(gate.options.cooldownMs).toBeLessThanOrEqual(HITSTOP_COOLDOWN_MAX_MS);
          expect(gate.options.confirmHoldMs).toBeGreaterThanOrEqual(HITSTOP_CONFIRM_HOLD_MIN_MS);
          expect(gate.options.confirmHoldMs).toBeLessThanOrEqual(HITSTOP_CONFIRM_HOLD_MAX_MS);
          let maxNow = 0;
          let minNow = 0;
          let clockHigh = 0;
          for (const event of events) {
            maxNow = Math.max(maxNow, event.nowMs);
            minNow = Math.min(minNow, event.nowMs);
            clockHigh = Math.max(clockHigh, event.nowMs);
            if (event.kind === "slot") gate.noteSlotChange(event.nowMs);
            else if (event.kind === "confirm") gate.noteConfirm(event.nowMs);
            else {
              const decision = gate.evaluate(event.nowMs);
              expect(["allow", "cooldown", "confirm_hold"]).toContain(decisionCode(decision));
              if (decision.code === "allow") expect(decision.remainingMs).toBe(0);
              else {
                expect(decision.remainingMs).toBeGreaterThan(0);
                expect(decision.remainingMs).toBeLessThanOrEqual(
                  Math.max(gate.options.cooldownMs, gate.options.confirmHoldMs),
                );
                const probe = clockHigh + decision.remainingMs;
                const released = gate.evaluate(probe);
                expect(released).toEqual({ code: "allow", remainingMs: 0 });
                clockHigh = Math.max(clockHigh, probe);
              }
            }
          }
          const highWater = gate.evaluate(clockHigh);
          // A backwards read never changes the high-water decision.
          expect(gate.evaluate(minNow)).toEqual(highWater);
          expect(
            gate.evaluate(
              clockHigh + Math.max(gate.options.cooldownMs, gate.options.confirmHoldMs) + 1,
            ),
          ).toEqual({ code: "allow", remainingMs: 0 });
        },
      ),
      { numRuns: 150 },
    );
  });

  it("∀ arrivals right after an answer: a click is held from when the next request shows", () => {
    fc.assert(
      fc.property(
        fc.nat(10_000),
        fc.integer({ min: 0, max: 3_000 }),
        fc.nat(HITSTOP_COOLDOWN_DEFAULT_MS - 1),
        (answeredAt, gap, clickDelay) => {
          const gate = createHitstopGate();
          gate.noteSlotChange(answeredAt);
          gate.noteSlotArrival(answeredAt + gap);
          const shownAt = answeredAt + gap;
          expect(gate.evaluate(shownAt + clickDelay).code).toBe("cooldown");
          expect(gate.evaluate(shownAt + HITSTOP_COOLDOWN_DEFAULT_MS).code).toBe("allow");
        },
      ),
    );
  });

  it("does not hold a click on a request that follows no recent answer", () => {
    const gate = createHitstopGate();
    gate.noteSlotArrival(1_000);
    expect(gate.evaluate(1_000).code).toBe("allow");
    gate.noteSlotChange(1_000);
    gate.noteSlotArrival(60_000);
    expect(gate.evaluate(60_000).code).toBe("allow");
  });
});
