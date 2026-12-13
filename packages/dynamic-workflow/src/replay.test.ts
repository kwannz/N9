// 职责：覆盖重放的前缀不变量、并发批次内乱序匹配与嵌套 workflow 的整段消费。
// 边界：只测 ReplayCursor，不执行脚本。
// 不变量：一次未命中后缓存永久关闭；失败与未完成条目一律重跑；命中集合始终是旧日志的前缀；
//          同批次（包括本轮仍在进行的批次）内部可乱序，跨批次不可乱序。
import * as fc from "fast-check";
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

/** 并发批次形状：每波的大小随意，波内顺序由 fast-check 给的全排列决定。 */
const concurrentRun = fc
  .array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 4 })
  .chain((sizes) =>
    fc.tuple(
      ...sizes.map((size) =>
        fc.shuffledSubarray(
          Array.from({ length: size }, (_, index) => index),
          { minLength: size, maxLength: size },
        ),
      ),
    ),
  );

function waveJournal(orders: readonly (readonly number[])[]): JournalEntry[] {
  const journal: JournalEntry[] = [];
  orders.forEach((order, wave) => {
    for (const member of order) {
      journal.push(
        entry(
          journal.length,
          wave,
          "agent",
          `w${wave}m${member}`,
          "completed",
          `r${wave}-${member}`,
        ),
      );
    }
  });
  return journal;
}

it("claims every completed call in any within-batch order", () => {
  fc.assert(
    fc.property(concurrentRun, (orders) => {
      const journal = waveJournal(orders);
      const cursor = new ReplayCursor(journal);
      orders.forEach((order, wave) => {
        for (const member of order) {
          expect(cursor.claim("agent", `w${wave}m${member}`).hit).toBe(true);
        }
      });
      expect(cursor.enabled).toBe(true);
      expect(cursor.hits).toBe(journal.length);
    }),
  );
});

it("lets a replay in an unfinished batch claim later entries before its own members", () => {
  // 批次仍在进行时，顶层调用可以被先认领：这正是 agent 完成时序漂移造成的组号漂移。
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 4 }),
      fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 3 }),
      (members, trailing) => {
        const journal: JournalEntry[] = [entry(0, 0, "parallel", "sig")];
        for (let member = 0; member < members; member += 1) {
          journal.push(
            entry(journal.length, 0, "agent", `batch${member}`, "completed", `b${member}`),
          );
        }
        for (const index of trailing) {
          journal.push(
            entry(journal.length, 1, "agent", `after${index}`, "completed", `a${index}`),
          );
        }
        const cursor = new ReplayCursor(journal);
        const batchGroup = cursor.openUnit("parallel", "sig");
        expect(batchGroup).toBe(0);
        for (const index of trailing) {
          expect(cursor.claim("agent", `after${index}`).hit).toBe(true);
        }
        for (let member = 0; member < members; member += 1) {
          expect(cursor.claim("agent", `batch${member}`).hit).toBe(true);
        }
        cursor.closeUnit(batchGroup);
        expect(cursor.enabled).toBe(true);
      },
    ),
  );
});

it("never skips an unconsumed batch boundary, whatever the claim order", () => {
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 6 }), fc.integer({ min: 0, max: 5 }), (size, offset) => {
      const journal = Array.from({ length: size }, (_, index) =>
        entry(index, index, "agent", `call${index}`, "completed", `v${index}`),
      );
      const cursor = new ReplayCursor(journal);
      const skip = offset % (size - 1);
      for (let index = 0; index < skip; index += 1) {
        expect(cursor.claim("agent", `call${index}`).hit).toBe(true);
      }
      expect(cursor.claim("agent", `call${skip + 1}`).hit).toBe(false);
      expect(cursor.enabled).toBe(false);
      expect(cursor.claim("agent", "call0").hit).toBe(false);
    }),
  );
});

it("keeps the cache disabled for every claim after the first miss", () => {
  fc.assert(
    fc.property(concurrentRun, concurrentRun, (orders, later) => {
      const journal = waveJournal(orders);
      const cursor = new ReplayCursor(journal);
      expect(cursor.claim("agent", "never-recorded").hit).toBe(false);
      expect(cursor.enabled).toBe(false);
      later.forEach((order, wave) => {
        for (const member of order) {
          expect(cursor.claim("agent", `w${wave}m${member}`).hit).toBe(false);
        }
      });
      expect(cursor.hits).toBe(0);
    }),
  );
});

it("never serves a call recorded as failed or unfinished, whatever follows it", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 4 }),
      fc.constantFrom<JournalStatus>("failed", "started"),
      fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 4 }),
      (prefix, status, suffix) => {
        const journal: JournalEntry[] = [];
        for (let index = 0; index < prefix; index += 1) {
          journal.push(
            entry(journal.length, index, "agent", `ok${index}`, "completed", `v${index}`),
          );
        }
        journal.push(entry(journal.length, prefix, "agent", "broken", status));
        for (const index of suffix) {
          journal.push(entry(journal.length, prefix + 1, "agent", `later${index}`, "completed"));
        }
        const cursor = new ReplayCursor(journal);
        for (let index = 0; index < prefix; index += 1) {
          expect(cursor.claim("agent", `ok${index}`).hit).toBe(true);
        }
        expect(cursor.claim("agent", "broken").hit).toBe(false);
        expect(cursor.enabled).toBe(false);
        for (const index of suffix) {
          expect(cursor.claim("agent", `later${index}`).hit).toBe(false);
        }
      },
    ),
  );
});

it("returns the nested entries it consumes so their usage can be replayed", () => {
  const cursor = new ReplayCursor([
    entry(0, 0, "workflow", "w"),
    entry(1, nestedGroupFor(0, 0), "agent", "inner"),
    entry(2, nestedGroupFor(0, 1), "agent", "inner-2"),
    entry(3, 0, "agent", "sibling"),
  ]);
  const hit = cursor.claim("workflow", "w");
  expect(hit.hit).toBe(true);
  if (!hit.hit) return;
  const nested = cursor.consumeNested(hit.entry.seq);
  expect(nested.map((candidate) => candidate.seq)).toEqual([1, 2]);
  // 同一段子日志只能被消费一次，否则用量会被记两遍。
  expect(cursor.consumeNested(hit.entry.seq)).toEqual([]);
  expect(cursor.claim("agent", "sibling").hit).toBe(true);
});

it("consumes exactly the unconsumed entries of one nested range", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 4 }),
      fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
      (workflowSeq, pattern) => {
        const journal: JournalEntry[] = [entry(workflowSeq, 0, "workflow", `wf${workflowSeq}`)];
        const nestedSeqs: number[] = [];
        pattern.forEach((nested, index) => {
          const seq = workflowSeq + index + 1;
          if (nested) nestedSeqs.push(seq);
          // 非嵌套条目留在父脚本自己的分组里：它们不能被当成本次子运行的条目。
          const group = nested ? nestedGroupFor(workflowSeq, index) : 0;
          journal.push(entry(seq, group, "agent", `n${index}`));
        });
        // 同一 seq 上再放一个其他 workflow 的子条目：区间必须互不干扰。
        journal.push(
          entry(
            workflowSeq + pattern.length + 1,
            nestedGroupFor(workflowSeq + 99, 0),
            "agent",
            "other",
          ),
        );
        const cursor = new ReplayCursor(journal);
        const hit = cursor.claim("workflow", `wf${workflowSeq}`);
        expect(hit.hit).toBe(true);
        if (!hit.hit) return;
        const consumed = cursor.consumeNested(hit.entry.seq).map((candidate) => candidate.seq);
        expect(consumed).toEqual(nestedSeqs);
        expect(cursor.consumeNested(hit.entry.seq)).toEqual([]);
      },
    ),
  );
});
