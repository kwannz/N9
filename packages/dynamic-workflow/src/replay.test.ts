// 职责：覆盖重放前缀不变量与分组内的签名匹配。
// 边界：只测 ReplayCursor，不执行脚本。
// 不变量：一次未命中后缓存永久关闭；失败与未完成条目一律重跑。
import { expect, it } from "vite-plus/test";
import type { JournalEntry, JournalKind, JournalStatus } from "./journal.ts";
import { ReplayCursor } from "./replay.ts";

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
  const claim = cursor.claim(0, "agent", "a");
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
  expect(cursor.claim(0, "agent", "a").hit).toBe(true);
  expect(cursor.claim(1, "agent", "edited").hit).toBe(false);
  expect(cursor.enabled).toBe(false);
  expect(cursor.claim(2, "agent", "c").hit).toBe(false);
  expect(cursor.hits).toBe(1);
});

it("treats failed and unfinished entries as cache misses", () => {
  for (const status of ["failed", "started"] as const) {
    const cursor = new ReplayCursor([entry(0, 0, "agent", "a", status)]);
    expect(cursor.claim(0, "agent", "a").hit).toBe(false);
    expect(cursor.enabled).toBe(false);
  }
});

it("matches within a concurrent group by signature regardless of arrival order", () => {
  const cursor = new ReplayCursor([
    entry(0, 0, "agent", "slow", "completed", "S"),
    entry(1, 0, "agent", "fast", "completed", "F"),
  ]);
  const fast = cursor.claim(0, "agent", "fast");
  expect(fast.hit).toBe(true);
  if (fast.hit) expect(fast.entry.result).toBe("F");
  expect(cursor.claim(0, "agent", "slow").hit).toBe(true);
  expect(cursor.hits).toBe(2);
});

it("does not reuse a consumed entry", () => {
  const cursor = new ReplayCursor([entry(0, 0, "agent", "a")]);
  expect(cursor.claim(0, "agent", "a").hit).toBe(true);
  expect(cursor.claim(0, "agent", "a").hit).toBe(false);
  expect(cursor.enabled).toBe(false);
});

it("requires the kind to match", () => {
  const cursor = new ReplayCursor([entry(0, 0, "parallel", "sig")]);
  expect(cursor.claim(0, "agent", "sig").hit).toBe(false);
});

it("misses for a group that does not exist in the old journal", () => {
  const cursor = new ReplayCursor([entry(0, 0, "agent", "a")]);
  expect(cursor.claim(7, "agent", "a").hit).toBe(false);
  expect(cursor.enabled).toBe(false);
});
