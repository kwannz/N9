// 验证四端共用的本地时段划分和边界调度。
// 使用虚拟时钟，不依赖网络、系统时区或真实等待。
// 任意分钟只有一个时段，退订后不再更新。
// oxlint-disable effecttsgo/global-date -- 虚拟时钟需按本地日历构造输入。
import { expect, it, vi } from "vite-plus/test";
import { brandSkyAt, watchBrandSky } from "./brandSky.ts";

it("covers every local minute without gaps", () => {
  for (let minute = 0; minute < 1440; minute++) {
    const date = new Date(2026, 5, 15, 0, minute);
    const expected =
      minute < 360 || minute >= 1200
        ? "night"
        : minute < 540
          ? "dawn"
          : minute < 1020
            ? "day"
            : "dusk";
    expect(brandSkyAt(date)).toBe(expected);
  }
});

it("switches at each boundary, including the following morning, and stops on cleanup", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(2026, 5, 15, 5, 59, 59, 999));
    const seen: string[] = [];
    const stop = watchBrandSky((sky) => seen.push(sky));
    expect(seen).toEqual(["night"]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(["night", "dawn"]);
    vi.advanceTimersByTime(86400000);
    expect(seen).toEqual(["night", "dawn", "day", "dusk", "night", "dawn"]);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
