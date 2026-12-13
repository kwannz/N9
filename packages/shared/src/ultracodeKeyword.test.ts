// 职责：守护关键词选择器：只认独立 token，代码里的同词永不命中，取消后不残留关键词。
// 边界：纯文本快照；不涉及编辑器 DOM、设置或发送链路。
// 不变量：范围有序且不重叠；每个范围都指向原始文本里的 `ultracode:`；移除后不再命中。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  hasUltracodeKeyword,
  isUltracodeKeywordBoundary,
  removeFirstUltracodeKeyword,
  removeUltracodeKeyword,
  ultracodeKeywordRanges,
  ultracodeKeywordRangesInRuns,
} from "./ultracodeKeyword.ts";

describe("ultracode keyword ranges", () => {
  it("finds standalone keywords in prose, ignoring case", () => {
    expect(ultracodeKeywordRanges("ultracode: audit every route")).toEqual([{ start: 0, end: 10 }]);
    expect(ultracodeKeywordRanges("please ULTRAcode: audit it")).toEqual([{ start: 7, end: 17 }]);
    expect(ultracodeKeywordRanges("a\nultracode: b\nultracode: c")).toEqual([
      { start: 2, end: 12 },
      { start: 15, end: 25 },
    ]);
  });

  it("rejects keywords inside words and without the colon", () => {
    expect(ultracodeKeywordRanges("xultracode: audit")).toEqual([]);
    expect(ultracodeKeywordRanges("ultracode_ audit")).toEqual([]);
    expect(ultracodeKeywordRanges("ultracode audit")).toEqual([]);
    expect(isUltracodeKeywordBoundary("éultracode:", 1)).toBe(false);
    expect(isUltracodeKeywordBoundary("_ultracode:", 1)).toBe(false);
  });

  it("skips inline code and fenced code", () => {
    expect(ultracodeKeywordRanges("`ultracode: audit`")).toEqual([]);
    expect(ultracodeKeywordRanges("``a `ultracode:` b``")).toEqual([]);
    expect(ultracodeKeywordRanges("```js\nultracode: audit\n```")).toEqual([]);
    expect(ultracodeKeywordRanges("~~~\nultracode: audit\n~~~")).toEqual([]);
    expect(ultracodeKeywordRanges("```\nultracode: x\n```\nultracode: real")).toEqual([
      { start: 21, end: 31 },
    ]);
  });

  it("skips code spans across lines and CommonMark indented code blocks", () => {
    // CommonMark renders these as one <code> span and a <pre><code> block respectively.
    expect(ultracodeKeywordRanges("see `ultracode:\naudit` now")).toEqual([]);
    expect(ultracodeKeywordRanges("text\n\n    ultracode: audit")).toEqual([]);
    // A 4-space-indented fence neither opens nor closes a fence in CommonMark.
    expect(ultracodeKeywordRanges("```\nultracode: x\n    ```\nultracode: real")).toEqual([]);
    // Four spaces directly under a paragraph line are paragraph continuation, not code.
    expect(ultracodeKeywordRanges("text\n    ultracode: audit")).toEqual([{ start: 9, end: 19 }]);
  });

  it("uses the same rule for pre-classified rich text runs", () => {
    expect(
      ultracodeKeywordRangesInRuns([
        { text: "`", code: false },
        { text: "ultracode:", code: true },
        { text: " audit`", code: false },
      ]),
    ).toEqual([]);
    expect(
      ultracodeKeywordRangesInRuns([
        { text: "run ", code: false },
        { text: "ultracode:", code: false },
        { text: " now", code: false },
      ]),
    ).toEqual([{ start: 4, end: 14 }]);
  });

  it("cancels a keyword without leaving doubled whitespace", () => {
    expect(removeFirstUltracodeKeyword("ultracode: audit")).toBe("audit");
    expect(removeFirstUltracodeKeyword("please ultracode: audit")).toBe("please audit");
    expect(removeFirstUltracodeKeyword("please ultracode:")).toBe("please");
    expect(removeFirstUltracodeKeyword("a\nultracode: b")).toBe("a\nb");
    expect(removeFirstUltracodeKeyword("no keyword here")).toBe("no keyword here");
    const [first] = ultracodeKeywordRanges("one ultracode: two ultracode: three");
    expect(first).toBeDefined();
    expect(removeUltracodeKeyword("one ultracode: two ultracode: three", first!)).toBe(
      "one two ultracode: three",
    );
  });

  it("∀ prose: every returned range is a standalone keyword in the original text", () => {
    const prose = fc
      .array(fc.constantFrom("ultracode:", "Ultracode:", "a", " ", "xultracode:", "é"), {
        maxLength: 12,
      })
      .map((parts) => parts.join(""));
    fc.assert(
      fc.property(prose, (text) => {
        const ranges = ultracodeKeywordRanges(text);
        let previousEnd = 0;
        for (const range of ranges) {
          expect(range.start).toBeGreaterThanOrEqual(previousEnd);
          expect(range.end).toBeGreaterThan(range.start);
          expect(text.slice(range.start, range.end).toLowerCase()).toBe("ultracode:");
          expect(isUltracodeKeywordBoundary(text, range.start)).toBe(true);
          previousEnd = range.end;
        }
        expect(hasUltracodeKeyword(text)).toBe(ranges.length > 0);
      }),
      { numRuns: 300 },
    );
  });

  it("∀ spelling: wrapping a keyword in backticks or a fence removes the grant", () => {
    const wrappers = [
      (token: string) => `\`${token}\``,
      (token: string) => `\`\`${token}\`\``,
      (token: string) => `\`\`\`js\n${token}\n\`\`\``,
      (token: string) => `~~~\n${token}\n~~~`,
      // A code span may span a newline, and an under-indented close does not end a fence.
      (token: string) => `see \`${token}\naudit\` now`,
      (token: string) => `text\n\n    ${token}\n`,
      (token: string) => `\`\`\`\n${token}\n    \`\`\``,
      (token: string) => `\`\`\`js\r\n${token}\r\n\`\`\`\r\n`,
    ];
    fc.assert(
      fc.property(
        fc.constantFrom("ultracode:", "Ultracode:", "ULTracode:"),
        fc.constantFrom(...wrappers),
        (token, wrap) => {
          expect(ultracodeKeywordRanges(wrap(token))).toEqual([]);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("∀ prose: removing every keyword leaves none behind", () => {
    const text = fc
      .array(fc.constantFrom("ultracode:", "Ultracode:", "audit", " ", "\n"), { maxLength: 10 })
      .map((parts) => parts.join(""));
    fc.assert(
      fc.property(text, (source) => {
        let result = source;
        for (let guard = 0; guard < 20; guard += 1) {
          const [first] = ultracodeKeywordRanges(result);
          if (first === undefined) break;
          result = removeUltracodeKeyword(result, first);
        }
        expect(ultracodeKeywordRanges(result)).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });
});
