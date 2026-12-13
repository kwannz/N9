// 职责：覆盖上限常量、有界工作队列与并发公式。
// 边界：只测宿主侧队列与计数器；沙箱内 parallel/pipeline 的并发由 runtime.test.ts 守护。
// 不变量：活跃任务数不超过 concurrency；第 1001 次调用与第 4097 项显式报错。
import { expect, it } from "vite-plus/test";
import {
  AgentCallCounter,
  assertBatchSize,
  assertWorkflowDepth,
  BoundedQueue,
  computeDefaultConcurrency,
  LimitError,
  MAX_AGENT_CALLS_PER_RUN,
  MAX_CONCURRENCY,
  MAX_ITEMS_PER_CALL,
  resolveConcurrency,
  shouldInterruptGuest,
} from "./limits.ts";

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

it("bounds the number of active tasks", async () => {
  const queue = new BoundedQueue(2);
  const releases: Array<() => void> = [];
  let active = 0;
  let maxActive = 0;
  const runs = Array.from({ length: 5 }, (_, index) =>
    queue.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      active -= 1;
      return index;
    }),
  );
  await flushMicrotasks();
  expect(releases.length).toBe(2);
  expect(queue.active).toBe(2);
  expect(queue.pending).toBe(3);
  for (let index = 0; index < 5; index += 1) {
    releases[index]?.();
    await flushMicrotasks();
  }
  await expect(Promise.all(runs)).resolves.toEqual([0, 1, 2, 3, 4]);
  expect(maxActive).toBe(2);
  expect(queue.size).toBe(0);
});

it("keeps the queue running after a task rejects", async () => {
  const queue = new BoundedQueue(1);
  const failed = queue.run(async () => {
    throw new Error("boom");
  });
  const after = queue.run(async () => "ok");
  await expect(failed).rejects.toThrow("boom");
  await expect(after).resolves.toBe("ok");
});

it("resolves the default concurrency from the CPU count and validates overrides", () => {
  const defaultConcurrency = computeDefaultConcurrency();
  expect(defaultConcurrency).toBeGreaterThanOrEqual(1);
  expect(defaultConcurrency).toBeLessThanOrEqual(16);
  expect(resolveConcurrency(1)).toBe(1);
  expect(resolveConcurrency(MAX_CONCURRENCY)).toBe(MAX_CONCURRENCY);
  expect(() => resolveConcurrency(0)).toThrow(LimitError);
  expect(() => resolveConcurrency(MAX_CONCURRENCY + 1)).toThrow(LimitError);
  expect(() => resolveConcurrency(1.5)).toThrow(LimitError);
});

it("rejects the 1001st agent call", () => {
  const counter = new AgentCallCounter();
  for (let index = 0; index < MAX_AGENT_CALLS_PER_RUN; index += 1) counter.take();
  expect(counter.count).toBe(MAX_AGENT_CALLS_PER_RUN);
  expect(() => counter.take()).toThrow(/#1001/);
  expect(counter.count).toBe(MAX_AGENT_CALLS_PER_RUN);
});

it("rejects 4097 items but accepts 4096", () => {
  expect(() => assertBatchSize("parallel", MAX_ITEMS_PER_CALL)).not.toThrow();
  expect(() => assertBatchSize("pipeline", MAX_ITEMS_PER_CALL)).not.toThrow();
  expect(() => assertBatchSize("parallel", MAX_ITEMS_PER_CALL + 1)).toThrow(/4097/);
  expect(() => assertBatchSize("pipeline", -1)).toThrow(LimitError);
});

it("allows one workflow nesting level and rejects the second", () => {
  expect(() => assertWorkflowDepth(0)).not.toThrow();
  expect(() => assertWorkflowDepth(1)).not.toThrow();
  expect(() => assertWorkflowDepth(2)).toThrow(/depth limit/);
});

it("interrupts the guest only after the idle budget since the last host settle", () => {
  const idleLimitMs = 100;
  expect(
    shouldInterruptGuest({ now: 1_050, lastHostSettleAt: 1_000, idleLimitMs, deadline: undefined }),
  ).toBe(false);
  expect(
    shouldInterruptGuest({ now: 1_101, lastHostSettleAt: 1_000, idleLimitMs, deadline: undefined }),
  ).toBe(true);
  // 宿主回调刚落地即重置预算：等待 agent 的墙钟时间不计入。
  expect(
    shouldInterruptGuest({ now: 5_000, lastHostSettleAt: 4_950, idleLimitMs, deadline: undefined }),
  ).toBe(false);
});

it("keeps the explicit wall-clock deadline independent of host settles", () => {
  expect(
    shouldInterruptGuest({
      now: 2_000,
      lastHostSettleAt: 1_999,
      idleLimitMs: 100,
      deadline: 2_000,
    }),
  ).toBe(true);
  expect(
    shouldInterruptGuest({
      now: 1_999,
      lastHostSettleAt: 1_990,
      idleLimitMs: 100,
      deadline: 2_000,
    }),
  ).toBe(false);
});
