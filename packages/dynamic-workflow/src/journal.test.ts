// 职责：覆盖重放日志的记录形状、用量累加与运行生命周期状态机。
// 边界：不执行脚本；日志只接收可 JSON 序列化的值。
// 不变量：seq 单调、终态不可迁移、签名与键顺序无关、失败条目不丢已花用量。
import * as fc from "fast-check";
import { expect, it } from "vite-plus/test";
import {
  agentSignature,
  canonicalJson,
  JournalRecorder,
  mergeUsage,
  RunLifecycle,
  unitSignature,
  workflowSignature,
} from "./journal.ts";
import type { AgentUsage } from "./hooks.ts";

it("records calls in start order and updates status in place", () => {
  const journal = new JournalRecorder();
  const first = journal.begin({ group: 0, kind: "agent", signature: "a", prompt: "a" });
  const second = journal.begin({ group: 1, kind: "agent", signature: "b", prompt: "b" });
  journal.complete(first, { outcome: "ok", result: "A", usage: { totalTokens: 3 } });
  journal.fail(second, "boom");
  expect(journal.entries.map((entry) => [entry.seq, entry.group, entry.status])).toEqual([
    [0, 0, "completed"],
    [1, 1, "failed"],
  ]);
  expect(journal.entries[0]?.result).toBe("A");
  expect(journal.entries[1]?.error).toBe("boom");
  journal.complete(second, { outcome: "null" });
  expect(journal.entries[1]?.status).toBe("completed");
  expect(journal.entries[1]?.outcome).toBe("null");
});

it("returns a snapshot that does not alias the live log", () => {
  const journal = new JournalRecorder();
  const entry = journal.begin({ group: 0, kind: "agent", signature: "a" });
  const snapshot = journal.snapshot();
  journal.complete(entry, { outcome: "ok", result: "value" });
  expect(snapshot[0]?.status).toBe("started");
  expect(journal.entries[0]?.status).toBe("completed");
});

it("canonicalizes signatures independent of key order", () => {
  expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
    canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
  );
  expect(agentSignature("p", { label: "x", schema: { b: 1, a: 2 } })).toBe(
    agentSignature("p", { schema: { a: 2, b: 1 }, label: "x" }),
  );
  expect(agentSignature("p", { label: "x" })).not.toBe(agentSignature("p", { label: "y" }));
  expect(agentSignature("p", {})).not.toBe(agentSignature("q", {}));
  expect(workflowSignature("w", { a: 1 })).not.toBe(workflowSignature("w", { a: 2 }));
  expect(unitSignature("pipeline", 3, 2)).toContain('"stages":2');
  expect(() => canonicalJson({ fn: () => 1 })).toThrow(/not JSON serializable/);
});

it("keeps own __proto__ keys so different args cannot collide on one signature", () => {
  const withProto = JSON.parse('{"__proto__":{"payload":"A"},"keep":1}') as Record<string, unknown>;
  expect(canonicalJson(withProto)).toBe('{"__proto__":{"payload":"A"},"keep":1}');
  expect(workflowSignature("w", withProto as never)).not.toBe(workflowSignature("w", { keep: 1 }));
  expect(agentSignature("p", JSON.parse('{"__proto__":{"x":1}}'))).not.toBe(
    agentSignature("p", {}),
  );
});

it("keeps the usage a failed or retried call already spent", () => {
  const journal = new JournalRecorder();
  const entry = journal.begin({ group: 0, kind: "agent", signature: "a" });
  journal.fail(entry, "first attempt failed", { totalTokens: 4, inputTokens: 3 });
  journal.fail(entry, "retry failed too", { totalTokens: 6, outputTokens: 2 });
  expect(entry.status).toBe("failed");
  expect(entry.error).toBe("retry failed too");
  expect(entry.usage).toEqual({ totalTokens: 10, inputTokens: 3, outputTokens: 2 });
});

it("sums usage field by field for any pair of reports", () => {
  const field = fc.option(fc.nat({ max: 10_000 }), { nil: undefined });
  const usage = fc.record(
    { inputTokens: field, outputTokens: field, totalTokens: field },
    { requiredKeys: [] },
  );
  const expected = (left: number | undefined, right: number | undefined): number | undefined =>
    left === undefined ? right : right === undefined ? left : left + right;
  fc.assert(
    fc.property(
      fc.option(usage, { nil: undefined }),
      fc.option(usage, { nil: undefined }),
      (left, right) => {
        const merged = mergeUsage(left as AgentUsage | undefined, right as AgentUsage | undefined);
        if (left === undefined && right === undefined) {
          expect(merged).toBeUndefined();
          return;
        }
        expect(merged?.inputTokens).toBe(expected(left?.inputTokens, right?.inputTokens));
        expect(merged?.outputTokens).toBe(expected(left?.outputTokens, right?.outputTokens));
        expect(merged?.totalTokens).toBe(expected(left?.totalTokens, right?.totalTokens));
      },
    ),
  );
});

it("gives every JSON value the same signature whatever the key order", () => {
  const jsonObject = fc.dictionary(
    fc.string({ minLength: 1, maxLength: 6 }),
    fc.jsonValue({ maxDepth: 2 }),
    { maxKeys: 4 },
  );
  fc.assert(
    fc.property(jsonObject, jsonObject, (left, right) => {
      const reordered = Object.fromEntries(Object.entries(left).reverse());
      expect(canonicalJson(reordered)).toBe(canonicalJson(left));
      const same = canonicalJson(left) === canonicalJson(right);
      expect(same).toBe(canonicalJson(reordered) === canonicalJson(right));
      if (same) expect(JSON.stringify(reordered)).toBe(JSON.stringify(right));
    }),
  );
});

it("drives the run lifecycle through allowed transitions only", () => {
  const lifecycle = new RunLifecycle();
  const transitions: string[] = [];
  lifecycle.onTransition((state, previous) => transitions.push(`${previous}->${state}`));
  expect(lifecycle.state).toBe("running");
  expect(lifecycle.pause()).toBe(true);
  expect(lifecycle.state).toBe("paused");
  expect(lifecycle.resume()).toBe(true);
  expect(lifecycle.state).toBe("running");
  expect(lifecycle.complete()).toBe(true);
  expect(lifecycle.state).toBe("completed");
  expect(lifecycle.terminal).toBe(true);
  expect(lifecycle.stop()).toBe(false);
  expect(lifecycle.fail()).toBe(false);
  expect(lifecycle.pause()).toBe(false);
  expect(transitions).toEqual(["running->paused", "paused->running", "running->completed"]);
});

it("allows stop and failure from paused, but never leaves a terminal state", () => {
  const stopped = new RunLifecycle();
  stopped.pause();
  expect(stopped.stop()).toBe(true);
  expect(stopped.state).toBe("stopped");
  expect(stopped.resume()).toBe(false);

  const failed = new RunLifecycle();
  failed.pause();
  expect(failed.fail()).toBe(true);
  expect(failed.state).toBe("failed");
  expect(failed.complete()).toBe(false);
});

it("stamps doneSeq in completion order, independently of the issue order", () => {
  const journal = new JournalRecorder();
  const first = journal.begin({ group: 0, kind: "agent", signature: "first" });
  const second = journal.begin({ group: 0, kind: "agent", signature: "second" });
  journal.complete(second, { outcome: "ok" });
  journal.complete(first, { outcome: "ok" });
  expect(second.seq).toBe(1);
  expect(first.seq).toBe(0);
  expect(second.doneSeq).toBe(0);
  expect(first.doneSeq).toBe(1);
  // 重放日志快照必须带上完成序，否则续跑只能按发起序猜。
  expect(journal.snapshot().map((entry) => entry.doneSeq)).toEqual([1, 0]);
});

it("assigns every completion a distinct monotonic doneSeq, whatever the order", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 8 }),
      fc.integer({ min: 0, max: 2_000 }),
      (count, seed) => {
        const journal = new JournalRecorder();
        const entries = Array.from({ length: count }, (_, index) =>
          journal.begin({ group: index, kind: "agent", signature: `call${index}` }),
        );
        const order = [...entries.keys()].sort(
          (left, right) => ((left * 7919 + seed) % 101) - ((right * 7919 + seed) % 101),
        );
        for (const index of order) {
          const entry = entries[index];
          if (entry === undefined) continue;
          if (index % 3 === 0) journal.fail(entry, "boom");
          else journal.complete(entry, { outcome: "ok" });
        }
        // 完成序编号恰好是 0..count-1，且和上面的完成顺序一一对应。
        expect(order.map((index) => entries[index]?.doneSeq)).toEqual(
          Array.from({ length: count }, (_, step) => step),
        );
        // 对同一条目重复结算不得改写已经发出的完成序。
        const revisited = entries[order[0] ?? 0];
        if (revisited !== undefined) {
          const stamped = revisited.doneSeq;
          journal.complete(revisited, { outcome: "ok" });
          expect(revisited.doneSeq).toBe(stamped);
        }
      },
    ),
  );
});
