// 职责：锁住静态前缀的字节级稳定、易变字段隔离与预算键，并验证连续 5 轮哈希不变。
// 边界：纯逻辑测试；预算值从 apps/server 的 agentContextBudget.json 读取，不启动服务。
// 不变量：相同输入两次装配逐字节相同；时间戳/git/待办字段不进入前缀；预算键停在 180 字节。

import { describe, expect, it } from "vite-plus/test";

import budget from "../../../../apps/server/src/provider/agentContextBudget.json" with { type: "json" };
import { createCacheObservationLog } from "./cacheObservation.ts";
import {
  T4_HARNESS_IDENTITY,
  T4_HARNESS_STATIC_PREFIX_BYTES,
  buildStaticPrefix,
  fnv1a64,
  freezeStaticPrefix,
  utf8ByteLength,
} from "./staticPrefix.ts";

describe("static prefix", () => {
  it("assembles the same input to the same bytes every time", () => {
    const parts = { sections: ["<rules>\nstable\n</rules>", "second section"] };
    const first = buildStaticPrefix(parts);
    const second = buildStaticPrefix(parts);
    expect(second).toBe(first);
    expect(freezeStaticPrefix(parts)).toEqual(freezeStaticPrefix(parts));
    expect(freezeStaticPrefix(parts).bytes).toBe(utf8ByteLength(first));
  });

  it("ignores volatile fields even when a caller smuggles them in", () => {
    const clean = buildStaticPrefix({ sections: ["section"] });
    const polluted = {
      sections: ["section"],
      timestamp: "2026-12-13T00:00:00.000Z",
      gitStatus: " M packages/x.ts",
      todos: ["fix the parser"],
    } as unknown as Parameters<typeof buildStaticPrefix>[0];
    expect(buildStaticPrefix(polluted)).toBe(clean);
  });

  it("changes the hash only when the stable text changes", () => {
    const base = freezeStaticPrefix();
    expect(freezeStaticPrefix().hash).toBe(base.hash);
    expect(freezeStaticPrefix({ sections: ["extra"] }).hash).not.toBe(base.hash);
    expect(fnv1a64(T4_HARNESS_IDENTITY)).toBe(base.hash);
  });

  it("keeps the committed budget key from growing", () => {
    expect(T4_HARNESS_STATIC_PREFIX_BYTES).toBe(180);
    expect(budget.t4HarnessStaticPrefixBytes).toBe(T4_HARNESS_STATIC_PREFIX_BYTES);
  });

  it("records the same prefix hash across five consecutive turns", () => {
    const log = createCacheObservationLog();
    const prefix = freezeStaticPrefix();
    for (let turn = 0; turn < 5; turn++) {
      log.record(prefix, { cacheReadTokens: 100 + turn, cacheWriteTokens: 0 });
    }
    expect(log.records.map((record) => record.turn)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(log.records.map((record) => record.prefixHash)).size).toBe(1);
    expect(log.prefixStable).toBe(true);
    expect(log.totalCacheReadTokens).toBe(510);
    expect(log.totalCacheWriteTokens).toBe(0);
  });
});
