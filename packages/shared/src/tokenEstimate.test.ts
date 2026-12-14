// 职责：验证 token 估算的字节口径、非 ASCII 保守权重、品牌构造边界与单调性。
// 边界与依赖：纯函数测试，不依赖模型分词器；随机文本由构造式 fast-check Arbitrary 生成。
// 核心不变量：纯 ASCII 精确按 bytes/4 向上取整；任意文本满足字节下界与拼接单调性；非法数值被拒绝。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  estimateTokens,
  makeBytes,
  makeTokens,
  utf8ByteLength,
  type Bytes,
  type Tokens,
} from "./tokenEstimate.ts";

const join = (parts: ReadonlyArray<string>) => parts.join("");

const asciiTextArb = fc.string({ unit: "grapheme-ascii", maxLength: 40 });
const unicodeTextArb = fc.string({ unit: "binary", maxLength: 24 });
const cjkTextArb = fc
  .array(fc.constantFrom(..."中文测试漢字かなカナ한글，。！？".split("")), { maxLength: 20 })
  .map(join);
const emojiTextArb = fc.array(fc.constantFrom("😀", "🚀", "👨‍👩‍👧‍👦", "𠀀"), { maxLength: 12 }).map(join);
const loneSurrogateArb = fc
  .integer({ min: 0xd800, max: 0xdfff })
  .map((code) => String.fromCharCode(code));
const mixedTextArb = fc.oneof(
  { weight: 2, arbitrary: asciiTextArb },
  { weight: 2, arbitrary: cjkTextArb },
  { weight: 2, arbitrary: emojiTextArb },
  { weight: 2, arbitrary: unicodeTextArb },
  {
    weight: 1,
    arbitrary: fc.array(loneSurrogateArb, { minLength: 1, maxLength: 4 }).map(join),
  },
);

const nonAsciiCodePointCount = (text: string) =>
  Array.from(text).filter((character) => (character.codePointAt(0) ?? 0) > 0x7f).length;

describe("token estimate constructors", () => {
  it("brands non-negative safe integers and normalizes negative zero", () => {
    const tokens: Tokens = makeTokens(42);
    const bytes: Bytes = makeBytes(7);
    expect(tokens).toBe(42);
    expect(bytes).toBe(7);
    expect(Object.is(makeTokens(-0), 0)).toBe(true);
    expect(makeBytes(0)).toBe(0);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53])(
    "rejects invalid count %s",
    (value) => {
      expect(() => makeTokens(value)).toThrow(RangeError);
      expect(() => makeBytes(value)).toThrow(RangeError);
    },
  );
});

describe("token estimate", () => {
  it("keeps pure ASCII exact at ceil(utf8 bytes / 4)", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a")).toBe(1);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("x".repeat(100))).toBe(25);
    expect(utf8ByteLength("abcd")).toBe(4);
  });

  it.each([
    ["é", 2, 1],
    ["中", 3, 2],
    ["😀", 4, 2],
    ["\ud83d", 3, 2],
    ["中中", 6, 3],
    ["中文测试", 12, 6],
    ["hello中", 8, 3],
  ])("weights %j conservatively (%i bytes, %i tokens)", (text, bytes, tokens) => {
    expect(utf8ByteLength(text)).toBe(bytes);
    expect(estimateTokens(text)).toBe(tokens);
  });

  it("no longer underestimates Chinese text by 4-8x", () => {
    const text = "中".repeat(4);
    expect(estimateTokens(text)).toBeGreaterThanOrEqual(4);
    expect(utf8ByteLength(text)).toBe(12);
  });

  it("matches TextEncoder byte lengths across the full code point range", () => {
    const encoder = new TextEncoder();
    fc.assert(
      fc.property(mixedTextArb, unicodeTextArb, (mixed, unicode) => {
        for (const text of [mixed, unicode]) {
          expect(utf8ByteLength(text)).toBe(encoder.encode(text).byteLength);
        }
      }),
      { numRuns: 200 },
    );
  });

  it("is exact for pure ASCII and never falls below byte or character lower bounds", () => {
    fc.assert(
      fc.property(mixedTextArb, (text) => {
        const tokens = estimateTokens(text);
        expect(Number.isSafeInteger(tokens)).toBe(true);
        expect(tokens).toBeGreaterThanOrEqual(0);
        expect(tokens * 4).toBeGreaterThanOrEqual(utf8ByteLength(text));
        expect(tokens).toBeGreaterThanOrEqual(nonAsciiCodePointCount(text));
      }),
      { numRuns: 200 },
    );
    fc.assert(
      fc.property(asciiTextArb, (text) => {
        expect(utf8ByteLength(text)).toBe(text.length);
        expect(estimateTokens(text)).toBe(Math.ceil(text.length / 4));
      }),
      { numRuns: 200 },
    );
  });

  it("is monotonic under concatenation and splitting", () => {
    fc.assert(
      fc.property(mixedTextArb, mixedTextArb, (left, right) => {
        const leftTokens = estimateTokens(left);
        const rightTokens = estimateTokens(right);
        const combinedTokens = estimateTokens(left + right);
        expect(combinedTokens).toBeGreaterThanOrEqual(Math.max(leftTokens, rightTokens));
        expect(combinedTokens).toBeLessThanOrEqual(leftTokens + rightTokens);
      }),
      { numRuns: 200 },
    );
  });

  it("strictly increases when appending a non-ASCII code point", () => {
    const nonAscii = fc.constantFrom("é", "中", "😀", "\ud83d");
    fc.assert(
      fc.property(mixedTextArb, nonAscii, (text, character) => {
        expect(estimateTokens(text + character)).toBeGreaterThan(estimateTokens(text));
      }),
      { numRuns: 200 },
    );
  });

  it("never drops when an ASCII character is replaced by a higher-weight code point", () => {
    const nonAscii = fc.constantFrom("é", "中", "😀", "\ud83d");
    fc.assert(
      fc.property(mixedTextArb, mixedTextArb, nonAscii, (prefix, suffix, character) => {
        expect(estimateTokens(prefix + character + suffix)).toBeGreaterThanOrEqual(
          estimateTokens(prefix + "a" + suffix),
        );
      }),
      { numRuns: 200 },
    );
  });

  it("is deterministic and constructors are idempotent", () => {
    fc.assert(
      fc.property(mixedTextArb, (text) => {
        const first = estimateTokens(text);
        const bytes = utf8ByteLength(text);
        expect(estimateTokens(text)).toBe(first);
        expect(makeTokens(first)).toBe(first);
        expect(makeBytes(bytes)).toBe(bytes);
      }),
      { numRuns: 200 },
    );
  });
});
