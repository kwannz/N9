// 职责：覆盖重放的前缀不变量、分组内并发匹配与嵌套 workflow 的整段消费。
// 边界：只测 ReplayCursor，不执行脚本。
// 不变量：一次未命中后缓存永久关闭；失败与未完成条目一律重跑；命中集合始终是旧日志的前缀。
import { expect, it } from "vite-plus/test";
import type { JournalEntry, JournalKind, JournalStatus } from "./journal.ts";
import { isNestedGroupOf, nestedGroupFor, ReplayCursor } from "./replay.ts";

function entry(
  seq: number,
  group: number,
  kind: JournalKind,
  signature: string,
  status: JournalStatus = "completed",
  result?: string,
): JournalEntry {
  return {
    seq,
    group,
    kind,
    signature,
    status,
    ...(result === undefined ? {} : { result }),
  };
}

it("returns cached results for completed entries", () => {
  const cursor = new ReplayCursor([entry(0, 0, "agent", "a", "completed", "A")]);
  const claim = cursor.claim("agent", "a");
  expect(claim.hit).toBe(true);
  if (claim.hit) expect(claim.entry.result).toBe("A");
  expect(cursor.hits).toBe(1);
  expect(cursor.enabled).toBe(true);
});

it("disables caching on a prompt mismatch and never hits again", () => {
  const cursor = new ReplayCursor([
    entry(0, 0, "agent", "a"),
    entry(1, 1, "agent", "b"),
    entry(2, 2, "agent", "c"),
  ]);
  expect(cursor.claim("agent", "a").hit).toBe(true);
  expect(cursor.claim("agent", "edited").hit).toBe(false);
  expect(cursor.enabled).toBe(false);
  expect(cursor.claim("agent", "c").hit).toBe(false);
  expect(cursor.hits).toBe(1);
});

it("treats failed and unfinished entries as cache misses", () => {
  for (const status of ["failed", "started"] as const) {
    const cursor = new ReplayCursor([entry(0, 0, "agent", "a", status)]);
    expect(cursor.claim("agent", "a").hit).toBe(false);
    expect(cursor.enabled).toBe(false);
  }
});

it("matches within a concurrent group by signature regardless of arrival order", () => {
  const cursor = new ReplayCursor([
    entry(0, 0, "agent", "slow", "completed", "S"),
    entry(1, 0, "agent", "fast", "completed", "F"),
  ]);
  const fast = cursor.claim("agent", "fast");
  expect(fast.hit).toBe(true);
  if (fast.hit) expect(fast.entry.result).toBe("F");
  expect(cursor.claim("agent", "slow").hit).toBe(true);
  expect(cursor.hits).toBe(2);
});

it("never reuses a completed call that starts after a failed or unfinished one", () => {
  for (const status of ["failed", "started"] as const) {
    const cursor = new ReplayCursor([
      entry(0, 0, "agent", "a"),
      entry(1, 0, "agent", "broken", status),
      entry(2, 0, "agent", "later", "completed", "L"),
    ]);
    expect(cursor.claim("agent", "a").hit).toBe(true);
    expect(cursor.claim("agent", "later").hit).toBe(false);
    expect(cursor.enabled).toBe(false);
  }
});

it("does not skip across groups even when both entries completed", () => {
  const cursor = new ReplayCursor([entry(0, 0, "agent", "a"), entry(1, 1, "agent", "b")]);
  // b 属于更晚的组：越过未消费的 a 去命中 b 会把“删除/改写了一个调用”误当成并发乱序。
  expect(cursor.claim("agent", "b").hit).toBe(false);
  expect(cursor.enabled).toBe(false);
});

it("matches a later call whose group number shifted between runs", () => {
  const cursor = new ReplayCursor([
    entry(0, 0, "parallel", "sig"),
    entry(1, 0, "agent", "a"),
    entry(2, 0, "agent", "early"),
    entry(3, 1, "agent", "x"),
  ]);
  expect(cursor.claim("agent", "a").hit).toBe(true);
  expect(cursor.claim("agent", "early").hit).toBe(true);
  // 续跑时 x 可能落到 group 0（单元关闭时序变化），但日志前缀仍是它。
  expect(cursor.claim("agent", "x").hit).toBe(true);
});

it("consumes the whole nested group range when a workflow hit skips its child run", () => {
  const cursor = new ReplayCursor([
    entry(0, 0, "workflow", "w"),
    entry(1, nestedGroupFor(0, 0), "agent", "inner"),
    entry(2, nestedGroupFor(0, 1), "parallel", "inner-unit"),
    entry(3, 1, "agent", "after"),
  ]);
  const hit = cursor.claim("workflow", "w");
  expect(hit.hit).toBe(true);
  if (hit.hit) cursor.consumeNested(hit.entry.seq);
  expect(cursor.claim("agent", "after").hit).toBe(true);
  expect(cursor.hits).toBe(2);
});

it("does not consume sibling calls that share the workflow's outer group", () => {
  const cursor = new ReplayCursor([
    entry(0, 0, "workflow", "w"),
    entry(1, nestedGroupFor(0, 0), "agent", "inner"),
    entry(2, 0, "agent", "sibling"),
  ]);
  const hit = cursor.claim("workflow", "w");
  expect(hit.hit).toBe(true);
  if (hit.hit) cursor.consumeNested(hit.entry.seq);
  expect(cursor.claim("agent", "sibling").hit).toBe(true);
});

it("keeps nested group ranges disjoint per workflow sequence", () => {
  expect(isNestedGroupOf(nestedGroupFor(3, 0), 3)).toBe(true);
  expect(isNestedGroupOf(nestedGroupFor(3, 0), 4)).toBe(false);
  expect(isNestedGroupOf(nestedGroupFor(4, 0), 3)).toBe(false);
  expect(isNestedGroupOf(0, 3)).toBe(false);
});

it("does not reuse a consumed entry", () => {
  const cursor = new ReplayCursor([entry(0, 0, "agent", "a")]);
  expect(cursor.claim("agent", "a").hit).toBe(true);
  expect(cursor.claim("agent", "a").hit).toBe(false);
  expect(cursor.enabled).toBe(false);
});

it("requires the kind to match", () => {
  const cursor = new ReplayCursor([entry(0, 0, "parallel", "sig"), entry(1, 0, "agent", "sig")]);
  expect(cursor.claim("agent", "sig").hit).toBe(true);
});

it("misses when the journal is exhausted", () => {
  const cursor = new ReplayCursor([entry(0, 0, "agent", "a")]);
  expect(cursor.claim("agent", "a").hit).toBe(true);
  expect(cursor.claim("agent", "a").hit).toBe(false);
  expect(cursor.enabled).toBe(false);
});
