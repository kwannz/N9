// 职责：守住压缩阈值是窗口的纯函数：同输入同结果、比例有序、窗口增大时阈值不降低。
// 边界：纯算术测试，不读设置或 Pi 事件。
// 不变量：0 < 结果预算 ≤ 微压缩保留量 ≤ 裁剪目标 ≤ 底座上限 ≤ 可用窗口，摘要上限不超过裁剪目标。

import { describe, expect, it } from "vite-plus/test";

import { thresholdsForWindow } from "./thresholds.ts";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function expectOrdered(window: number, reserve: number): void {
  const thresholds = thresholdsForWindow(window, reserve);
  expect(thresholds.resultBudgetTokens).toBeGreaterThan(0);
  expect(thresholds.resultBudgetTokens).toBeLessThanOrEqual(thresholds.microcompactKeepTokens);
  expect(thresholds.microcompactKeepTokens).toBeLessThanOrEqual(thresholds.pruneTargetTokens);
  expect(thresholds.pruneTargetTokens).toBeLessThanOrEqual(thresholds.baseLimitTokens);
  expect(thresholds.baseLimitTokens).toBeLessThanOrEqual(thresholds.usableTokens);
  expect(thresholds.summaryMaxTokens).toBeGreaterThan(0);
  expect(thresholds.summaryMaxTokens).toBeLessThanOrEqual(thresholds.pruneTargetTokens);
  expect(thresholds.summaryInputTokens).toBeGreaterThanOrEqual(thresholds.summaryMaxTokens);
}

describe("thresholds are a pure function of the window", () => {
  it("keeps ratios ordered for arbitrary windows and reserves", () => {
    const random = seededRandom(0x22_2026);
    for (let sample = 0; sample < 500; sample += 1) {
      const window = Math.floor(200 + random() * 2_000_000);
      const reserve = Math.floor(random() * window);
      const first = thresholdsForWindow(window, reserve);
      const second = thresholdsForWindow(window, reserve);
      expect(second).toEqual(first);
      expectOrdered(window, reserve);
    }
  });

  it("never lowers a threshold when the window grows", () => {
    const random = seededRandom(0x22_7a11);
    for (let sample = 0; sample < 300; sample += 1) {
      const smaller = Math.floor(1_000 + random() * 100_000);
      const larger = smaller + Math.floor(1 + random() * 100_000);
      const reserveA = Math.floor(smaller * 0.2);
      const reserveB = Math.floor(larger * 0.2);
      const a = thresholdsForWindow(smaller, reserveA);
      const b = thresholdsForWindow(larger, reserveB);
      expect(b.resultBudgetTokens).toBeGreaterThanOrEqual(a.resultBudgetTokens);
      expect(b.microcompactKeepTokens).toBeGreaterThanOrEqual(a.microcompactKeepTokens);
      expect(b.pruneTargetTokens).toBeGreaterThanOrEqual(a.pruneTargetTokens);
      expect(b.baseLimitTokens).toBeGreaterThanOrEqual(a.baseLimitTokens);
      expect(b.summaryMaxTokens).toBeGreaterThanOrEqual(a.summaryMaxTokens);
    }
  });

  it("clamps negative and overflowing reserves", () => {
    expect(thresholdsForWindow(32_768, -5).reserveTokens).toBe(0);
    const overflowing = thresholdsForWindow(32_768, 1_000_000);
    expect(overflowing.reserveTokens).toBe(32_767);
    expect(overflowing.usableTokens).toBe(1);
    expectOrdered(32_768, 1_000_000);
  });
});
