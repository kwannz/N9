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

describe("CommonMark block containers", () => {
  // 每个容器把一段块级文本放进引用块或列表项：续行按 CommonMark 缩进，标记只在首行。
  const containers: ReadonlyArray<(lines: ReadonlyArray<string>) => string> = [
    (lines) => lines.join("\n"),
    (lines) => lines.map((line) => `> ${line}`).join("\n"),
    (lines) => lines.map((line) => `> > ${line}`).join("\n"),
    (lines) => lines.map((line) => `   > ${line}`).join("\n"),
    (lines) => lines.map((line, index) => (index === 0 ? `- ${line}` : `  ${line}`)).join("\n"),
    (lines) => lines.map((line, index) => (index === 0 ? `* ${line}` : `  ${line}`)).join("\n"),
    (lines) => lines.map((line, index) => (index === 0 ? `+ ${line}` : `  ${line}`)).join("\n"),
    (lines) => lines.map((line, index) => (index === 0 ? `1. ${line}` : `   ${line}`)).join("\n"),
    (lines) => lines.map((line, index) => (index === 0 ? `1) ${line}` : `   ${line}`)).join("\n"),
    (lines) => lines.map((line) => `> - ${line}`).join("\n"),
    (lines) => lines.map((line, index) => (index === 0 ? "> 1. " : ">    ") + line).join("\n"),
    (lines) => lines.map((line, index) => (index === 0 ? "- > " : "  > ") + line).join("\n"),
  ];
  // 标题行只含行内内容，装不下围栏或缩进代码块，所以只参与正文断言。
  const headingContainer = (lines: ReadonlyArray<string>) =>
    lines.map((line) => `## ${line}`).join("\n");

  it("∀ container: a fenced block nested in it still hides the keyword", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...containers),
        fc.constantFrom("```js", "~~~"),
        fc.constantFrom("ultracode:", "Ultracode:", "ULTracode:"),
        (container, fence, token) => {
          const close = fence.startsWith("`") ? "```" : "~~~";
          const text = container([fence, `${token} audit every route`, close]);
          expect(ultracodeKeywordRanges(text)).toEqual([]);
          expect(hasUltracodeKeyword(text)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("∀ container: indented code inside it hides the keyword, prose in it keeps the grant", () => {
    fc.assert(
      fc.property(fc.constantFrom(...containers), (container) => {
        const line = container(["note", "", "    ultracode: audit"]).split("\n");
        void line;
        // 缩进代码块里的关键词永不命中，即使它被引用块或列表包住。
        const code = container(["note", "", "    ultracode: audit"]);
        expect(ultracodeKeywordRanges(code)).toEqual([]);
        // 容器前缀本身不影响正文里的关键词：范围仍指向原始文本里的 token。
        const prose = container(["ultracode: audit every route"]);
        const ranges = ultracodeKeywordRanges(prose);
        expect(ranges).toHaveLength(1);
        expect(prose.slice(ranges[0]!.start, ranges[0]!.end).toLowerCase()).toBe("ultracode:");
      }),
      { numRuns: 100 },
    );
  });

  it("∀ heading: the marker is not code, but an inline span in it still is", () => {
    fc.assert(
      fc.property(fc.constantFrom("ultracode:", "Ultracode:"), (token) => {
        expect(ultracodeKeywordRanges(headingContainer([token, "", "audit"]))).toHaveLength(1);
        // 标题里的反引号仍是内联代码。
        expect(ultracodeKeywordRanges(`## \`${token}\` audit`)).toEqual([]);
        // 列表里的标题也一样：标记不改变命中。
        expect(ultracodeKeywordRanges(`- ## ${token} audit`)).toHaveLength(1);
      }),
      { numRuns: 20 },
    );
  });

  it("∀ container and prose: every reported range is a real token in the original text", () => {
    const body = fc
      .array(
        fc.constantFrom(
          "ultracode:",
          "Ultracode:",
          "audit",
          "`ultracode:`",
          "```",
          "~~~",
          "- ",
          "1. ",
          "> ",
          "## ",
          "\n",
          "\n\n",
          "    ",
        ),
        { maxLength: 18 },
      )
      .map((parts) => parts.join(" "));
    fc.assert(
      fc.property(fc.constantFrom(...containers), body, (container, prose) => {
        const text = container(prose.split("\n"));
        let previousEnd = 0;
        for (const range of ultracodeKeywordRanges(text)) {
          expect(range.start).toBeGreaterThanOrEqual(previousEnd);
          expect(text.slice(range.start, range.end).toLowerCase()).toBe("ultracode:");
          previousEnd = range.end;
        }
      }),
      { numRuns: 200 },
    );
  });

  it("masks a fence continued across a list item, and a quote inside a list item", () => {
    expect(ultracodeKeywordRanges("- ```\n  ultracode: audit\n  ```")).toEqual([]);
    expect(ultracodeKeywordRanges("- > ```\n  > ultracode: audit\n  > ```")).toEqual([]);
    expect(ultracodeKeywordRanges("1. ```js\n   ultracode: audit\n   ```")).toEqual([]);
    // 列表结束后回到顶层，围栏不再延伸。
    expect(ultracodeKeywordRanges("- ```\n  ultracode: a\n  ```\nultracode: real")).toEqual([
      { start: 27, end: 37 },
    ]);
  });
});
