// 职责：守住 appContext 文件名的单射、无损与可落盘性质，服务端与扩展必须得到同一名字。
// 边界：纯字符串测试，不读写文件、不启动 Pi。
// 不变量：任意线程 ID 映射到唯一名字；短名可逆解码；名字不含路径分隔符且长度有界。
import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";

import {
  appContextFileName,
  appContextFileStem,
  decodeAppContextThreadId,
} from "./appContextPath.ts";

const SAFE_NAME = /^[A-Za-z0-9_.-]+$/u;

describe("app context file names", () => {
  it("round-trips any valid Unicode thread id through the short form", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 40 }), (threadId) => {
        const stem = appContextFileStem(threadId);
        if (stem.startsWith("h") && !stem.includes(".")) return;
        expect(decodeAppContextThreadId(stem)).toBe(threadId);
        expect(decodeAppContextThreadId(appContextFileName(threadId))).toBe(threadId);
      }),
      { numRuns: 300 },
    );
  });

  it("never produces a path-shaped or oversized name", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (threadId) => {
        const name = appContextFileName(threadId);
        expect(name).toMatch(SAFE_NAME);
        expect(name).not.toContain("/");
        expect(name).not.toContain("\\");
        expect(name).not.toContain("%");
        expect(name.startsWith(".")).toBe(false);
        expect(Buffer.byteLength(name, "utf8")).toBeLessThanOrEqual(200);
      }),
      { numRuns: 500 },
    );
  });

  it("keeps distinct thread ids in distinct files, including case-only and separator cases", () => {
    const ids = [
      "thread/a",
      "thread_a",
      "Thread_a",
      "thread.a",
      "thread/a/b",
      "../other",
      "..",
      "a b",
      "üñî",
      "\u{1f600}",
      "A",
      "a",
      "",
      "x".repeat(400),
      `${"x".repeat(399)}y`,
    ];
    const names = ids.map(appContextFileName);
    expect(new Set(names).size).toBe(names.length);
  });

  it("keeps ids that differ only in a lone surrogate apart", () => {
    // UTF-8 会把孤立高代理项折成 U+FFFD，摘要必须仍能区分二者。
    expect(appContextFileName("\uD800")).not.toBe(appContextFileName("\uFFFD"));
  });

  it("falls back to a bounded digest name for long ids", () => {
    const stem = appContextFileStem("x".repeat(400));
    expect(stem).toMatch(/^h[0-9a-f]{24}$/u);
    expect(decodeAppContextThreadId(stem)).toBeUndefined();
    expect(appContextFileStem("x".repeat(400))).toBe(stem);
  });

  it("freezes the encoding for a thread id with a separator", () => {
    expect(appContextFileName("thread/a")).toBe("dGhyZWFkL2E.3f39224d.json");
  });
});
