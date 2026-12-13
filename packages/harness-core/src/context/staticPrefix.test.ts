// 职责：锁住静态前缀的字节级稳定、易变字段隔离与预算键，并用属性测试守住前缀冻结。
// 边界：纯逻辑测试；预算值从 apps/server 的 agentContextBudget.json 读取，不启动服务。
// 不变量：相同输入装配逐字节相同；易变字段与纯空白段不进入前缀；只有文本变化才改哈希。

import * as fc from "fast-check";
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

  it("freezes any section list into text, bytes and hash that agree", () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 6 }), (sections) => {
        const frozen = freezeStaticPrefix({ sections });
        const text = buildStaticPrefix({ sections });
        expect(frozen.text).toBe(text);
        expect(frozen.bytes).toBe(Buffer.byteLength(text, "utf8"));
        expect(frozen.bytes).toBe(utf8ByteLength(text));
        expect(frozen.hash).toBe(fnv1a64(text));
        expect(freezeStaticPrefix({ sections })).toEqual(frozen);
        expect(text.startsWith(T4_HARNESS_IDENTITY)).toBe(true);
        for (const section of sections) {
          const trimmed = section.trim();
          if (trimmed.length > 0) expect(text).toContain(trimmed);
        }
      }),
    );
  });

  it("keeps whitespace-only sections out of the frozen prefix", () => {
    fc.assert(
      fc.property(fc.array(fc.stringMatching(/^\s*$/u), { maxLength: 6 }), (sections) => {
        expect(freezeStaticPrefix({ sections })).toEqual(freezeStaticPrefix());
      }),
    );
  });

  it("ignores any volatile field a caller smuggles in", () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 4 }), (sections) => {
        const clean = buildStaticPrefix({ sections });
        const polluted = {
          sections,
          timestamp: "2026-12-13T00:00:00.000Z",
          gitStatus: " M packages/x.ts",
          todos: ["fix the parser"],
          turn: 42,
        } as unknown as Parameters<typeof buildStaticPrefix>[0];
        expect(buildStaticPrefix(polluted)).toBe(clean);
      }),
    );
  });

  it("changes the hash exactly when a stable section changes the text", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z0-9][a-z0-9 ]{0,11}$/u), { maxLength: 4 }),
        fc.stringMatching(/^[a-z0-9][a-z0-9 ]{0,11}$/u),
        (sections, extra) => {
          const base = freezeStaticPrefix({ sections });
          const extended = freezeStaticPrefix({ sections: [...sections, extra] });
          expect(extended.text).not.toBe(base.text);
          expect(extended.hash).not.toBe(base.hash);
          expect(extended.bytes).toBeGreaterThan(base.bytes);
        },
      ),
    );
  });

  it("reports the prefix as stable only while every turn keeps the same hash", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 10_000 }), { maxLength: 8 }),
        fc.boolean(),
        (reads, drift) => {
          const log = createCacheObservationLog();
          const prefix = freezeStaticPrefix();
          for (const [turn, cacheReadTokens] of reads.entries()) {
            log.record(drift && turn === reads.length - 1 ? "drifted" : prefix, {
              cacheReadTokens,
            });
          }
          expect(log.records.map((record) => record.turn)).toEqual(
            reads.map((_, index) => index + 1),
          );
          expect(log.totalCacheReadTokens).toBe(reads.reduce((total, value) => total + value, 0));
          const hashes = new Set(log.records.map((record) => record.prefixHash));
          expect(log.prefixStable).toBe(hashes.size === 1 && reads.length > 0);
        },
      ),
    );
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
