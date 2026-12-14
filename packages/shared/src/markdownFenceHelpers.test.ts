// 职责：验证 Markdown 围栏开闭解析、信息串/语言提取、缩进边界与空白行判定。
// 边界与依赖：纯字符串测试；随机行由构造式 fast-check Arbitrary 生成，不依赖 Markdown 解析器。
// 核心不变量：3 空格内围栏可开闭；4 空格与行内反引号不开围栏；闭合只认同字符、不短于开启且余量空白的行。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  isBlankLine,
  isFenceClose,
  parseFenceClose,
  parseFenceOpen,
} from "./markdownFenceHelpers.ts";

const join = (parts: ReadonlyArray<string>) => parts.join("");

const fenceCharArb = fc.constantFrom<"`" | "~">("`", "~");
const markerLengthArb = fc.integer({ min: 3, max: 12 });
const indentArb = fc.integer({ min: 0, max: 3 });
const infoChars = ["a", "b", "1", " ", "\t", "é", "中", ".", "-"];
const infoArb = fc.array(fc.constantFrom(...infoChars), { maxLength: 12 }).map(join);
const infoWithBacktickArb = fc
  .array(fc.constantFrom(...infoChars, "`"), { maxLength: 12 })
  .map(join);

const buildMarker = (char: "`" | "~", length: number) => char.repeat(length);

const firstWord = (info: string) => {
  const trimmed = info.trim();
  return trimmed === "" ? "" : (trimmed.split(/\s+/u)[0] ?? "");
};

describe("markdown fence helpers", () => {
  it("recognizes blank lines with ASCII whitespace and optional CR", () => {
    for (const line of ["", " ", "\t", " \t ", "\r", " \t\r"]) {
      expect(isBlankLine(line)).toBe(true);
    }
    for (const line of ["x", " x", "\n", " \r \r", "\u00a0", "\f"]) {
      expect(isBlankLine(line)).toBe(false);
    }
  });

  it("parses open fences with 0-3 spaces, info strings, and languages", () => {
    expect(parseFenceOpen("```ts title")).toEqual({
      char: "`",
      marker: "```",
      length: 3,
      indent: 0,
      info: "ts title",
      language: "ts",
    });
    expect(parseFenceOpen("  ~~~~ json {a:1}")).toEqual({
      char: "~",
      marker: "~~~~",
      length: 4,
      indent: 2,
      info: " json {a:1}",
      language: "json",
    });
    // Tilde info strings may contain backticks; backtick ones may not.
    expect(parseFenceOpen("~~~js `inline`")).toMatchObject({
      char: "~",
      info: "js `inline`",
      language: "js",
    });
    expect(parseFenceOpen("```js `inline`")).toBeNull();
    expect(parseFenceOpen("```a```")).toBeNull();
    expect(parseFenceOpen("   ```md")).toMatchObject({ indent: 3, marker: "```" });
    expect(parseFenceOpen("    ```md")).toBeNull();
    expect(parseFenceOpen("\t```md")).toBeNull();
    expect(parseFenceOpen("``md")).toBeNull();
    expect(parseFenceOpen("~~md")).toBeNull();
    expect(parseFenceOpen("~~~")).toMatchObject({ char: "~", marker: "~~~", language: "" });
    expect(parseFenceOpen("```js\r")).toMatchObject({ info: "js", language: "js" });
  });

  it("closes only on the same character, at least as long, with a blank remainder", () => {
    const tick = parseFenceOpen("```")!;
    const tilde = parseFenceOpen("~~~~")!;
    expect(isFenceClose("```", tick)).toBe(true);
    expect(isFenceClose("````", tick)).toBe(true);
    expect(isFenceClose("  ``` \t", tick)).toBe(true);
    expect(isFenceClose("```\r", tick)).toBe(true);
    expect(isFenceClose("```js", tick)).toBe(false);
    expect(isFenceClose("``", tick)).toBe(false);
    expect(isFenceClose("~~~", tick)).toBe(false);
    expect(isFenceClose("~~~~~", tilde)).toBe(true);
    expect(isFenceClose("~~~", tilde)).toBe(false);
    expect(isFenceClose("~~~~ x", tilde)).toBe(false);
    expect(isFenceClose("    ```", tick)).toBe(false);
    expect(parseFenceClose("````", tick)).toMatchObject({ marker: "````", length: 4 });
  });

  it("keeps CRLF fence closing aligned with line-splitting behavior", () => {
    const opener = parseFenceOpen("```md\r");
    expect(opener?.info).toBe("md");
    expect(opener?.language).toBe("md");
    expect(isFenceClose("```\r", opener!)).toBe(true);
    expect(isFenceClose("```\r\r", opener!)).toBe(false);
  });

  it("matches the CommonMark opener predicate for arbitrary single-line text", () => {
    const referenceOpen = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/u;
    fc.assert(
      fc.property(
        fc
          .array(fc.constantFrom(" ", "\t", "`", "~", "a", "1", "é", "\r"), { maxLength: 12 })
          .map(join),
        (line) => {
          const marker = referenceOpen.exec(line)?.[1];
          const parsed = parseFenceOpen(line);
          expect(parsed !== null).toBe(marker !== undefined);
          if (marker !== undefined && parsed !== null) {
            expect(parsed.char).toBe(marker[0]);
            expect(parsed.length).toBe(marker.length);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("parses any constructed opener and preserves its marker metadata", () => {
    fc.assert(
      fc.property(
        fenceCharArb,
        markerLengthArb,
        indentArb,
        infoArb,
        (char, length, indent, info) => {
          const marker = buildMarker(char, length);
          const line = `${" ".repeat(indent)}${marker}${info}`;
          const parsed = parseFenceOpen(line);
          if (char === "`" && info.includes("`")) {
            expect(parsed).toBeNull();
            return;
          }
          expect(parsed).toEqual({
            char,
            marker,
            length,
            indent,
            info,
            language: firstWord(info),
          });
          expect(isBlankLine(line.slice(indent + marker.length))).toBe(info.trim() === "");
        },
      ),
      { numRuns: 300 },
    );
  });

  it("closes exactly when char matches, length is sufficient, and remainder is blank", () => {
    const tailArb = fc.constantFrom("", " ", "\t", " \t", "\r", " x", "js");
    fc.assert(
      fc.property(
        fenceCharArb,
        markerLengthArb,
        fenceCharArb,
        fc.integer({ min: 1, max: 16 }),
        indentArb,
        tailArb,
        (openChar, openLength, closeChar, closeLength, indent, tail) => {
          const opener = { char: openChar, length: openLength };
          const line = `${" ".repeat(indent)}${buildMarker(closeChar, closeLength)}${tail}`;
          const expected =
            closeLength >= 3 &&
            closeChar === openChar &&
            closeLength >= openLength &&
            /^[ \t]*\r?$/u.test(tail);
          expect(isFenceClose(line, opener)).toBe(expected);
          if (expected) expect(parseFenceClose(line, opener)).not.toBeNull();
          else expect(parseFenceClose(line, opener)).toBeNull();
        },
      ),
      { numRuns: 300 },
    );
  });

  it("is deterministic and parser idempotent", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("", " ", "  ", "   ", "    ", "\t"),
        fenceCharArb,
        markerLengthArb,
        infoWithBacktickArb,
        (indent, char, length, info) => {
          const line = `${indent}${buildMarker(char, length)}${info}`;
          const first = parseFenceOpen(line);
          expect(parseFenceOpen(line)).toEqual(first);
          expect(isFenceClose(line, { char, length })).toBe(
            first !== null && /^[ \t]*$/u.test(first.info),
          );
        },
      ),
      { numRuns: 200 },
    );
  });
});
