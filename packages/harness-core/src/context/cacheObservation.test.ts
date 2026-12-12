// 职责：验证逐轮缓存记录、累计量与“前缀改变即不再稳定”的判定。
// 边界：纯内存测试，不接触 provider 或网络。
// 不变量：轮次连续；负数用量被拒绝；不同前缀会让 prefixStable 变 false。

import { describe, expect, it } from "vite-plus/test";

import { createCacheObservationLog } from "./cacheObservation.ts";
import { freezeStaticPrefix } from "./staticPrefix.ts";

describe("cache observation log", () => {
  it("records cache reads, writes, and prefix hashes per turn", () => {
    const log = createCacheObservationLog();
    const prefix = freezeStaticPrefix();
    log.record(prefix, { cacheReadTokens: 10, cacheWriteTokens: 2 });
    log.record(prefix, { cacheReadTokens: 30 });
    expect(log.records).toEqual([
      {
        turn: 1,
        cacheReadTokens: 10,
        cacheWriteTokens: 2,
        prefixHash: prefix.hash,
        prefixBytes: prefix.bytes,
      },
      {
        turn: 2,
        cacheReadTokens: 30,
        cacheWriteTokens: 0,
        prefixHash: prefix.hash,
        prefixBytes: prefix.bytes,
      },
    ]);
    expect(log.prefixStable).toBe(true);
  });

  it("marks the prefix unstable when any turn changes it", () => {
    const log = createCacheObservationLog();
    log.record(freezeStaticPrefix());
    log.record(freezeStaticPrefix({ sections: ["changed"] }));
    expect(log.prefixStable).toBe(false);
  });

  it("rejects negative or non-finite usage", () => {
    const log = createCacheObservationLog();
    expect(() => log.record("prefix", { cacheReadTokens: -1 })).toThrow(RangeError);
    expect(() => log.record("prefix", { cacheWriteTokens: Number.NaN })).toThrow(RangeError);
  });

  it("has no stable prefix before the first turn", () => {
    expect(createCacheObservationLog().prefixStable).toBe(false);
  });
});
