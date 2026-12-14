// 职责：P73-1 单元：停滞看门狗与用量上限等待的全称行为，全部用 TestClock 驱动。
// 边界：只测策略层（stall.ts / usageLimit.ts / budget.ts / stagger.ts），不启动真实线程或 provider。
// 不变量：不做真实等待；第 6 次停滞报 exhausted；工具调用期间不计窗口；第三次用量上限判失败；
//          超过 24 小时的重置不等待。
import { assert, it } from "@effect/vitest";
import * as fc from "fast-check";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  budgetTotalForMessages,
  budgetTotalForUnsettledMessages,
  parseBudgetInstruction,
} from "./budget.ts";
import {
  MAX_STALL_RESTARTS,
  STALL_FAILURE_REASONS,
  resolveStallWindow,
  stallExhaustedDetail,
  stallFailureMessage,
  superviseStall,
  watchForStall,
  type StallProbe,
} from "./stall.ts";
import { StaggerGate, staggerKey, driverSupportsPromptCache } from "./stagger.ts";
import {
  MAX_USAGE_LIMIT_WAIT_MS,
  UsageLimitGate,
  planUsageLimitWait,
  releaseUsageLimitPause,
} from "./usageLimit.ts";

const idle: StallProbe = { activity: false, waitingOnTool: false };

it("does not resume a runtime the person paused when a usage-limit wait ends", () => {
  const calls: Array<string> = [];
  const runtime = { resume: () => calls.push("resume") };
  releaseUsageLimitPause({ userPaused: true, runtime });
  assert.deepStrictEqual(calls, []);
  releaseUsageLimitPause({ userPaused: false, runtime });
  assert.deepStrictEqual(calls, ["resume"]);
});

it.effect("stalls only after a full window without activity or a tool call", () =>
  Effect.gen(function* () {
    const probe = yield* Ref.make<StallProbe>({ activity: true, waitingOnTool: false });
    const fiber = yield* watchForStall({
      windowMs: 1_000,
      intervalMs: 100,
      probe: Ref.get(probe),
    }).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust(100);
    assert.isUndefined(fiber.pollUnsafe());

    yield* Ref.set(probe, idle);
    yield* TestClock.adjust(900);
    assert.isUndefined(fiber.pollUnsafe());
    yield* TestClock.adjust(100);
    assert.deepStrictEqual(yield* Fiber.join(fiber), "stalled");
  }),
);

it.effect("does not count time spent waiting on the agent's own tool call", () =>
  Effect.gen(function* () {
    const probe = yield* Ref.make<StallProbe>({ activity: false, waitingOnTool: true });
    const fiber = yield* watchForStall({
      windowMs: 1_000,
      intervalMs: 100,
      probe: Ref.get(probe),
    }).pipe(Effect.forkChild({ startImmediately: true }));
    // Ten windows of tool time must not trip the watchdog.
    yield* TestClock.adjust(10_000);
    assert.isUndefined(fiber.pollUnsafe());

    yield* Ref.set(probe, idle);
    yield* TestClock.adjust(1_000);
    assert.deepStrictEqual(yield* Fiber.join(fiber), "stalled");
  }),
);

it.effect("counts activity as a reset, not as a stall", () =>
  Effect.gen(function* () {
    const probe = yield* Ref.make<StallProbe>(idle);
    const fiber = yield* watchForStall({
      windowMs: 500,
      intervalMs: 100,
      probe: Ref.get(probe),
    }).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust(400);
    assert.isUndefined(fiber.pollUnsafe());
    yield* Ref.set(probe, { activity: true, waitingOnTool: false });
    yield* TestClock.adjust(100);
    assert.isUndefined(fiber.pollUnsafe());
    yield* Ref.set(probe, idle);
    yield* TestClock.adjust(500);
    assert.deepStrictEqual(yield* Fiber.join(fiber), "stalled");
  }),
);

it.effect("gives up after the sixth stalled attempt, not the fifth", () =>
  Effect.gen(function* () {
    const starts: number[] = [];
    const stalls: number[] = [];
    const result = yield* superviseStall({
      windowMs: 1_000,
      intervalMs: 100,
      startAttempt: (restarts) =>
        Effect.sync(() => {
          starts.push(restarts);
          return { run: Effect.never, probe: Effect.succeed(idle) };
        }),
      onStall: (event) =>
        Effect.sync(() => {
          stalls.push(event.attempt);
        }),
    }).pipe(Effect.forkChild({ startImmediately: true }));
    // Six stalled attempts: the first plus the five allowed restarts.
    yield* TestClock.adjust(6_000);
    const settled = yield* Fiber.join(result);
    assert.deepStrictEqual(settled, {
      kind: "exhausted",
      attempts: MAX_STALL_RESTARTS + 1,
    });
    assert.deepStrictEqual(starts, [0, 1, 2, 3, 4, 5]);
    assert.deepStrictEqual(stalls, [1, 2, 3, 4, 5]);
  }),
);

it.effect("returns the first non-stalled attempt and stops watching", () =>
  Effect.gen(function* () {
    const result = yield* superviseStall({
      windowMs: 1_000,
      intervalMs: 100,
      startAttempt: () =>
        Effect.succeed({ run: Effect.succeed("done"), probe: Effect.succeed(idle) }),
      onStall: () => Effect.void,
    });
    assert.deepStrictEqual(result, { kind: "value", value: "done" });
  }),
);

it("maps the three terminal reasons and the default window explicitly", () => {
  assert.deepStrictEqual([...STALL_FAILURE_REASONS], ["stalled", "error", "usage_limit"]);
  assert.strictEqual(resolveStallWindow(undefined), 120_000);
  assert.strictEqual(resolveStallWindow(0), 0);
  assert.strictEqual(resolveStallWindow(-5), 0);
  assert.strictEqual(resolveStallWindow(2_500), 2_500);
  const message = stallFailureMessage("stalled", stallExhaustedDetail(6, 2_000));
  assert.match(message, /^stalled: .*6 attempts.*2000 ms/);
});

it.effect("waits through two usage limits and fails on the third", () =>
  Effect.gen(function* () {
    const gate = new UsageLimitGate();
    for (let wait = 1; wait <= 2; wait += 1) {
      const now = yield* Clock.currentTimeMillis;
      const resetAt = DateTime.formatIso(DateTime.makeUnsafe(now + 60_000));
      const fiber = yield* gate
        .enter({ resetAt })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(60_000);
      const decision = yield* Fiber.join(fiber);
      assert.deepStrictEqual(decision, { kind: "retry", waited: true, resetAtMs: now + 60_000 });
    }
    assert.strictEqual(gate.waitsUsed, 2);
    const third = yield* gate.enter({ resetAt: DateTime.formatIso(DateTime.makeUnsafe(0)) });
    assert.strictEqual(third.kind, "fail");
    if (third.kind === "fail") assert.match(third.reason, /already waited 2 times/);
    assert.strictEqual(gate.waitsUsed, 2);
  }),
);

it.effect("shares one wait between agents that hit the same reset", () =>
  Effect.gen(function* () {
    const gate = new UsageLimitGate();
    const now = yield* Clock.currentTimeMillis;
    const resetAt = DateTime.formatIso(DateTime.makeUnsafe(now + 30_000));
    const first = yield* gate.enter({ resetAt }).pipe(Effect.forkChild({ startImmediately: true }));
    const second = yield* gate
      .enter({ resetAt })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust(30_000);
    const decisions = [yield* Fiber.join(first), yield* Fiber.join(second)];
    assert.strictEqual(decisions[0]?.kind, "retry");
    assert.strictEqual(decisions[1]?.kind, "retry");
    assert.strictEqual(gate.waitsUsed, 1);
  }),
);

it.effect("does not wait for a missing or more-than-24h reset", () =>
  Effect.gen(function* () {
    const gate = new UsageLimitGate();
    const missing = yield* gate.enter({ resetAt: null });
    assert.strictEqual(missing.kind, "fail");
    const now = yield* Clock.currentTimeMillis;
    const far = DateTime.formatIso(DateTime.makeUnsafe(now + MAX_USAGE_LIMIT_WAIT_MS + 1));
    const tooFar = yield* gate.enter({ resetAt: far });
    assert.strictEqual(tooFar.kind, "fail");
    if (tooFar.kind === "fail") assert.match(tooFar.reason, /more than 24 hours/);
    assert.strictEqual(gate.waitsUsed, 0);
    const plan = planUsageLimitWait({ waitsSoFar: 0, resetAt: far, nowMs: now });
    assert.strictEqual(plan.kind, "fail");
  }),
);

it.effect("waits zero time when the reset already passed", () =>
  Effect.gen(function* () {
    const gate = new UsageLimitGate();
    const now = yield* Clock.currentTimeMillis;
    const past = DateTime.formatIso(DateTime.makeUnsafe(now - 1));
    const decision = yield* gate.enter({ resetAt: past });
    assert.strictEqual(decision.kind, "retry");
    assert.strictEqual(gate.waitsUsed, 1);
  }),
);

it("parses +500k style budget instructions from the latest human message only", () => {
  assert.strictEqual(parseBudgetInstruction("please keep it under +500k tokens"), 500_000);
  assert.strictEqual(parseBudgetInstruction("+1.5m"), 1_500_000);
  assert.strictEqual(parseBudgetInstruction("+200000"), 200_000);
  assert.strictEqual(parseBudgetInstruction("no budget here"), null);
  assert.strictEqual(parseBudgetInstruction("+0"), null);
  // 普通语气词不能被当成预算：无单位的小数字不算指令。
  assert.strictEqual(parseBudgetInstruction("+1 同意这个方案"), null);
  assert.strictEqual(parseBudgetInstruction("版本 +2 修好了"), null);
  assert.strictEqual(parseBudgetInstruction("+9999"), null);
  assert.strictEqual(parseBudgetInstruction("+10000"), 10_000);
  // 小额裸数字仅在正文点名 token/budget 时生效（测试与小预算场景）。
  assert.strictEqual(parseBudgetInstruction("+10 tokens"), 10);
  assert.strictEqual(parseBudgetInstruction("预算 +10"), 10);
  assert.strictEqual(
    budgetTotalForMessages([
      { role: "user", text: "+999k", createdBy: "user" },
      { role: "assistant", text: "+10m", createdBy: "agent" },
    ]),
    999_000,
  );
  assert.strictEqual(
    budgetTotalForMessages([{ role: "user", text: "+10m", createdBy: "agent" }]),
    null,
  );
});

it("staggers only same-prefix agents when the provider declares prompt-cache support", () => {
  assert.isTrue(driverSupportsPromptCache({ supportsPromptCache: true }));
  assert.isTrue(driverSupportsPromptCache({ config: { supportsPromptCache: true } }));
  assert.isFalse(driverSupportsPromptCache({ supportsPromptCache: false }));
  assert.isFalse(driverSupportsPromptCache({}));
  assert.isFalse(driverSupportsPromptCache(undefined));
  assert.isFalse(driverSupportsPromptCache("claudeAgent" as never));
  assert.isFalse(driverSupportsPromptCache("codex" as never));
  assert.strictEqual(staggerKey("same prefix"), "same prefix");
  const gate = new StaggerGate({ enabled: true, stepMs: 1_000, maxDelayMs: 5_000 });
  const delays = [0, 1, 2, 3, 4, 5, 6, 7].map(() => gate.schedule("same prefix", 1_000));
  assert.deepStrictEqual(delays, [0, 1_000, 2_000, 3_000, 4_000, 5_000, 5_000, 5_000]);
  assert.strictEqual(gate.schedule("other prefix", 1_000), 0);
  const disabled = new StaggerGate({ enabled: false });
  assert.strictEqual(disabled.schedule("same prefix", 0), 0);
});
it("∀ message/run sequences: budget scans only the latest unsettled group and stops at a settled boundary", () => {
  const human = fc.record({
    hasBudget: fc.boolean(),
    amount: fc.constantFrom("+10 tokens", "+500k tokens", "+2m", "+10000"),
  });
  fc.assert(
    fc.property(
      fc.array(human, { maxLength: 6 }),
      fc.array(human, { maxLength: 6 }),
      fc.array(
        fc.record({ state: fc.constantFrom("queued", "running", "waiting"), noise: fc.boolean() }),
        { maxLength: 4 },
      ),
      fc.boolean(),
      (settledPrefix, unsettledSuffix, activeNoise, runAware) => {
        const messages: Array<{
          role: "user";
          text: string;
          createdBy: "user" | "agent";
          runId?: string | null;
        }> = [];
        const runs: Array<{ id: string; status: string }> = [];
        let lastAnyBudget: number | null = null;
        settledPrefix.forEach((entry, index) => {
          const id = `run:settled:${index}`;
          runs.push({ id, status: index % 2 === 0 ? "completed" : "failed" });
          const text = entry.hasBudget ? entry.amount : "old request";
          if (entry.hasBudget) lastAnyBudget = parseBudgetInstruction(text);
          messages.push({
            role: "user",
            text,
            createdBy: "user",
            runId: id,
          });
        });
        let lastUnsettledBudget: number | null = null;
        unsettledSuffix.forEach((entry, index) => {
          const id = `run:active:${index}`;
          runs.push({ id, status: activeNoise[index]?.state ?? "running" });
          const text = entry.hasBudget ? entry.amount : "follow-up";
          if (entry.hasBudget) {
            lastUnsettledBudget = parseBudgetInstruction(text);
            lastAnyBudget = lastUnsettledBudget;
          }
          messages.push({ role: "user", text, createdBy: "user", runId: id });
        });
        if (activeNoise.length > 0) {
          messages.push({
            role: "user",
            text: "+9m tokens from an agent notification",
            createdBy: "agent",
            runId: "run:active:0",
          });
        }
        assert.strictEqual(
          budgetTotalForUnsettledMessages(messages, runAware ? runs : undefined),
          runAware ? lastUnsettledBudget : lastAnyBudget,
        );
      },
    ),
    { numRuns: 200 },
  );
});

it("does not leak an old +N budget from a runId-less human message across a settled turn", () => {
  const runs = [{ id: "run:settled", status: "completed" }];
  assert.strictEqual(
    budgetTotalForUnsettledMessages(
      [
        { role: "user", text: "old +500k tokens", createdBy: "user" },
        { role: "assistant", text: "done", createdBy: "agent", runId: "run:settled" },
        { role: "user", text: "new task with no budget", createdBy: "user" },
      ],
      runs,
    ),
    null,
  );
  assert.strictEqual(
    budgetTotalForUnsettledMessages(
      [
        { role: "user", text: "old +500k tokens", createdBy: "user" },
        { role: "user", text: "new task with no budget", createdBy: "user" },
      ],
      runs,
    ),
    null,
  );
  assert.strictEqual(
    budgetTotalForUnsettledMessages(
      [
        { role: "user", text: "old +500k tokens", createdBy: "user", runId: "run:settled" },
        { role: "user", text: "current +10 tokens", createdBy: "user", runId: "run:active" },
      ],
      [...runs, { id: "run:active", status: "running" }],
    ),
    10,
  );
});

it("∀ mixed message/run histories: run-aware budget scanning never crosses settled assistant or runId-less boundaries", () => {
  const status = fc.constantFrom(
    "queued",
    "preparing",
    "starting",
    "running",
    "waiting",
    "completed",
    "failed",
    "stopped",
    "cancelled",
  );
  const runRef = fc.oneof(
    fc.constant(null),
    fc.constant("run:1"),
    fc.constant("run:2"),
    fc.constant("run:3"),
    fc.constant("run:missing"),
  );
  const message = fc.record({
    role: fc.constantFrom("user" as const, "assistant" as const, "system" as const),
    createdBy: fc.constantFrom("user" as const, "agent" as const),
    text: fc.oneof(
      fc.constant("plain progress"),
      fc.constant("+10 tokens"),
      fc.constant("+500k tokens"),
      fc.constant("+2m"),
    ),
    runId: runRef,
  });
  const runs = fc.uniqueArray(
    fc.record({ id: fc.constantFrom("run:1", "run:2", "run:3"), status }),
    { selector: (entry) => entry.id, maxLength: 3 },
  );
  fc.assert(
    fc.property(fc.array(message, { maxLength: 8 }), runs, (messages, loadedRuns) => {
      const statusById = new Map<string, string>(loadedRuns.map((run) => [run.id, run.status]));
      const unsettled = new Set(["queued", "preparing", "starting", "running", "waiting"]);
      let expected: number | null = null;
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const entry = messages[index];
        if (entry === undefined) continue;
        if (entry.role === "user") {
          if (entry.createdBy !== "user") continue;
          if (loadedRuns.length === 0) {
            const parsed = parseBudgetInstruction(entry.text);
            if (parsed !== null) {
              expected = parsed;
              break;
            }
            continue;
          }
          if (entry.runId === null) break;
          const state = statusById.get(entry.runId);
          if (state === undefined || !unsettled.has(state)) break;
          const parsed = parseBudgetInstruction(entry.text);
          if (parsed !== null) {
            expected = parsed;
            break;
          }
          continue;
        }
        if (loadedRuns.length === 0) break;
        if (entry.runId === null) break;
        const state = statusById.get(entry.runId);
        if (state === undefined || !unsettled.has(state)) break;
      }
      assert.strictEqual(
        budgetTotalForUnsettledMessages(messages, loadedRuns.length === 0 ? undefined : loadedRuns),
        expected,
      );
    }),
    { numRuns: 250 },
  );
});

it("∀ burst configurations: stagger clamps scheduledAt and expires old keys for late calls", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 2_000 }),
      fc.integer({ min: 0, max: 5_000 }),
      fc.integer({ min: 1, max: 12 }),
      (stepMs, maxDelayMs, burst) => {
        const gate = new StaggerGate({ enabled: true, stepMs, maxDelayMs });
        const startedAt = 1_000_000;
        const delays = Array.from({ length: burst }, () => gate.schedule("same prefix", startedAt));
        for (const delay of delays) {
          assert.isAtLeast(delay, 0);
          assert.isAtMost(delay, maxDelayMs);
          assert.isTrue(Number.isFinite(delay));
        }
        // The stored scheduled times must never exceed now + maxDelay; a call at the last
        // allowed slot therefore sees at most one more step, not an unbounded burst tail.
        const followUpNow = startedAt + maxDelayMs;
        if (stepMs > 0) {
          assert.isAtMost(gate.schedule("same prefix", followUpNow), Math.min(stepMs, maxDelayMs));
        }
        // Once maxDelay + step has elapsed after the last call, the old key expires and starts now.
        const lastCallNow = stepMs > 0 ? followUpNow : startedAt;
        assert.strictEqual(gate.schedule("same prefix", lastCallNow + maxDelayMs + stepMs + 1), 0);
      },
    ),
    { numRuns: 250 },
  );
});
