// 职责：网页装饰选择器的文档级测试：富文本代码标记与代码块不产生高亮，正文里的独立词产生范围。
// 边界：只构造 ProseMirror 文档并调用纯扫描函数，不挂载编辑器。
// 不变量：范围使用文档位置且恰好覆盖 `ultracode:`；块边界按换行参与边界判定；代码里的同词返回空。

import { getSchema, Node } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { composerUltracodeKeywordRanges } from "./composerUltracodeKeyword.ts";

const mention = Node.create({
  name: "composer-mention",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes: () => ({ source: { default: "" } }),
});

const schema = getSchema([StarterKit, mention]);

const mentionThen = (source: string, following: string) =>
  schema.nodeFromJSON(
    paragraph({ type: "composer-mention", attrs: { source } }, { type: "text", text: following }),
  );

const paragraph = (...content: ReadonlyArray<Record<string, unknown>>) => ({
  type: "doc",
  content: [{ type: "paragraph", content }],
});

const twoParagraphs = (first: string, second: string) => {
  const text = (value: string) => (value.length === 0 ? [] : [{ type: "text", text: value }]);
  return schema.nodeFromJSON({
    type: "doc",
    content: [
      { type: "paragraph", content: text(first) },
      { type: "paragraph", content: text(second) },
    ],
  });
};

const textOf = (doc: ReturnType<typeof twoParagraphs>, index: number) =>
  doc.child(index).textContent;

describe("composer ultracode keyword decorations", () => {
  it("marks a standalone keyword with document positions", () => {
    const doc = schema.nodeFromJSON(paragraph({ type: "text", text: "ultracode: audit" }));
    expect(composerUltracodeKeywordRanges(doc)).toEqual([{ from: 1, to: 11 }]);
  });

  it("does not mark a keyword inside an inline code mark", () => {
    const doc = schema.nodeFromJSON(
      paragraph(
        { type: "text", text: "see " },
        { type: "text", text: "ultracode:", marks: [{ type: "code" }] },
        { type: "text", text: " now" },
      ),
    );
    expect(composerUltracodeKeywordRanges(doc)).toEqual([]);
  });

  it("does not mark a keyword inside a code block", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [{ type: "codeBlock", content: [{ type: "text", text: "ultracode: audit" }] }],
    });
    expect(composerUltracodeKeywordRanges(doc)).toEqual([]);
  });

  it("marks a keyword split across style boundaries", () => {
    const doc = schema.nodeFromJSON(
      paragraph(
        { type: "text", text: "run " },
        { type: "text", text: "ultra", marks: [{ type: "bold" }] },
        { type: "text", text: "code:", marks: [{ type: "italic" }] },
        { type: "text", text: " now" },
      ),
    );
    expect(composerUltracodeKeywordRanges(doc)).toEqual([{ from: 5, to: 15 }]);
  });

  it("ignores words that only contain the keyword", () => {
    const doc = schema.nodeFromJSON(paragraph({ type: "text", text: "xultracode: audit" }));
    expect(composerUltracodeKeywordRanges(doc)).toEqual([]);
  });

  it("marks a keyword that starts a new paragraph", () => {
    const doc = twoParagraphs("Please review this", "ultracode: audit");
    const from = doc.child(0).nodeSize + 1;
    expect(composerUltracodeKeywordRanges(doc)).toEqual([{ from, to: from + 10 }]);
  });

  it("does not include the paragraph break in the keyword range", () => {
    const doc = twoParagraphs("Check this.", "ultracode: audit all endpoints");
    const from = doc.child(0).nodeSize + 1;
    expect(composerUltracodeKeywordRanges(doc)).toEqual([{ from, to: from + 10 }]);
    const state = EditorState.create({ doc });
    const deleted = state.apply(state.tr.delete(from, from + 10)).doc;
    expect(deleted.childCount).toBe(2);
    expect(textOf(deleted as typeof doc, 0)).toBe("Check this.");
    expect(textOf(deleted as typeof doc, 1)).toBe(" audit all endpoints");
  });

  it("maps a keyword after a hard break without touching the break", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Before" },
            { type: "hardBreak" },
            { type: "text", text: "ultracode: audit" },
          ],
        },
      ],
    });
    const from = 1 + "Before".length + 1;
    expect(composerUltracodeKeywordRanges(doc)).toEqual([{ from, to: from + 10 }]);
  });

  it("does not mark raw inline code in a plain-text document", () => {
    fc.assert(
      fc.property(
        fc
          .string({ unit: "grapheme-ascii", maxLength: 20 })
          .filter((value) => !value.includes("`") && value.trim() === value),
        (prefix) => {
          const doc = schema.nodeFromJSON(
            paragraph({ type: "text", text: `${prefix} \`ultracode: audit\` tail` }),
          );
          expect(composerUltracodeKeywordRanges(doc, true)).toEqual([]);
        },
      ),
    );
  });

  it("does not mark a plain-text fenced block", () => {
    const doc = schema.nodeFromJSON(
      paragraph({ type: "text", text: "```\nultracode: audit\n```" }),
    );
    expect(composerUltracodeKeywordRanges(doc, true)).toEqual([]);
  });

  it("still marks a keyword beside raw inline code in plain text", () => {
    const doc = schema.nodeFromJSON(paragraph({ type: "text", text: "`code` ultracode: audit" }));
    expect(composerUltracodeKeywordRanges(doc, true)).toEqual([{ from: 8, to: 18 }]);
  });

  it("keeps a keyword glued to an atom chip out of the highlights", () => {
    const doc = mentionThen("@red", "ultracode: audit");
    expect(composerUltracodeKeywordRanges(doc)).toEqual([]);
  });

  it("does not include a chip in the range before a keyword it precedes", () => {
    const doc = mentionThen("@red", " ultracode: audit");
    const ranges = composerUltracodeKeywordRanges(doc);
    expect(ranges).toEqual([{ from: 3, to: 13 }]);
    const state = EditorState.create({ doc });
    const deleted = state.apply(state.tr.delete(ranges[0]!.from, ranges[0]!.to)).doc;
    expect(deleted.child(0).child(0).type.name).toBe("composer-mention");
    expect(deleted.child(0).child(0).attrs.source).toBe("@red");
    expect(deleted.child(0).textContent).toBe("  audit");
  });

  it("treats a chip's serialized source as the boundary before a keyword", () => {
    fc.assert(
      fc.property(
        fc
          .string({ unit: "grapheme-ascii", minLength: 1, maxLength: 12 })
          .filter((source) => !/[\s`]/u.test(source) && !/ultracode:/iu.test(source)),
        (source) => {
          const doc = mentionThen(source, "ultracode: audit");
          const glued = /[\p{L}\p{N}_]$/u.test(source);
          const ranges = composerUltracodeKeywordRanges(doc);
          expect(ranges).toEqual(glued ? [] : [{ from: 2, to: 12 }]);
          if (ranges.length === 0) return;
          const state = EditorState.create({ doc });
          const deleted = state.apply(state.tr.delete(ranges[0]!.from, ranges[0]!.to)).doc;
          expect(deleted.child(0).child(0).type.name).toBe("composer-mention");
        },
      ),
    );
  });

  it("covers exactly the keyword wherever its paragraph starts for any preceding text", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: "grapheme-ascii", maxLength: 30 }),
        fc.string({ unit: "grapheme-ascii", maxLength: 30 }),
        (firstRaw, prefixRaw) => {
          // One keyword under test; any accidental copy in the filler would add a second range.
          const withoutKeyword = (value: string) => value.replace(/ultracode:/giu, "code");
          const first = withoutKeyword(firstRaw);
          const secondPrefix = withoutKeyword(prefixRaw);
          const doc = twoParagraphs(first, `${secondPrefix}ultracode: audit`);
          const ranges = composerUltracodeKeywordRanges(doc);
          const glued = /[\p{L}\p{N}_]$/u.test(secondPrefix);
          if (glued) {
            expect(ranges).toEqual([]);
            return;
          }
          const from = doc.child(0).nodeSize + 1 + secondPrefix.length;
          expect(ranges).toEqual([{ from, to: from + 10 }]);
          const state = EditorState.create({ doc });
          const deleted = state.apply(state.tr.delete(from, from + 10)).doc;
          expect(deleted.childCount).toBe(2);
          expect(textOf(deleted as typeof doc, 1)).toBe(`${secondPrefix} audit`);
        },
      ),
      { numRuns: 100 },
    );
  });
});
